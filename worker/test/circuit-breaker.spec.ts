import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import {
	checkAndRecordSend,
	isPaused,
	setPaused,
	isRecipientThrottled,
	SAME_RECIPIENT_THRESHOLD,
	SAME_RECIPIENT_WINDOW_MS,
	RECIPIENT_DAILY_THRESHOLD,
	GLOBAL_THRESHOLD,
	GLOBAL_WINDOW_MS,
	GLOBAL_PAUSE_SECONDS,
	THROTTLE_COOLDOWN_SECONDS,
} from '../src/circuit-breaker';

// --- Test helpers -----------------------------------------------------------

function buildForwardableEmailMessage(opts: { from: string; to?: string; subject?: string; body: string }): ForwardableEmailMessage {
	const subjectLine = opts.subject !== undefined ? `Subject: ${opts.subject}\r\n` : '';
	const raw = `From: ${opts.from}\r\nTo: ${opts.to || 'scout@sendtoschedule.com'}\r\n${subjectLine}Content-Type: text/plain; charset="utf-8"\r\n\r\n${opts.body}`;
	const encoder = new TextEncoder();
	const bytes = encoder.encode(raw);

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});

	const headers = new Headers();
	if (opts.subject !== undefined) headers.set('subject', opts.subject);
	headers.set('message-id', `<test-${Math.random().toString(36).slice(2)}@example.com>`);

	return {
		from: opts.from,
		to: opts.to || 'scout@sendtoschedule.com',
		headers,
		raw: stream,
		rawSize: bytes.length,
		setReject: vi.fn(),
		forward: vi.fn(),
		reply: vi.fn(),
	} as unknown as ForwardableEmailMessage;
}

async function clearBreakerState() {
	// Best-effort reset of every key (breaker logs, throttles, auto-pause, alert
	// state, welcomed list), since KV state can persist across tests within the same
	// isolated storage instance.
	const list = await env.CALENDAR_SCOUT_KV.list();
	for (const key of list.keys) {
		await env.CALENDAR_SCOUT_KV.delete(key.name);
	}
}

const noEventsGeminiPayload = {
	candidates: [{ content: { parts: [{ text: JSON.stringify({ events: [], summary: 'No events found.' }) }] } }],
};

function mockFetchForNoEvents(sendCalls: any[]) {
	global.fetch = vi.fn(async (url: any, init?: any) => {
		const urlStr = String(url);
		if (urlStr.includes('generativelanguage.googleapis.com')) {
			return new Response(JSON.stringify(noEventsGeminiPayload), { status: 200 });
		}
		if (urlStr.includes('api.resend.com')) {
			sendCalls.push(JSON.parse(init.body));
			return new Response(JSON.stringify({ id: 'test-email-id' }), { status: 200 });
		}
		throw new Error('Unexpected fetch to ' + urlStr);
	}) as any;
}

describe('circuit breaker — unit', () => {
	const originalFetch = global.fetch;

	beforeEach(async () => {
		await clearBreakerState();
	});

	afterEach(() => {
		global.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it('allows sends under the same-recipient threshold', async () => {
		for (let i = 0; i < SAME_RECIPIENT_THRESHOLD; i++) {
			const result = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'jane@example.com');
			expect(result.blocked).toBe(false);
		}
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});

	it('throttles ONLY that address (no system pause) when the per-address threshold is exceeded', async () => {
		for (let i = 0; i < SAME_RECIPIENT_THRESHOLD; i++) {
			const result = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'jane@example.com');
			expect(result.blocked).toBe(false);
		}
		// One more within the window should throttle jane — and only jane.
		const tripped = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'jane@example.com');
		expect(tripped.blocked).toBe(true);
		expect(tripped.reason?.kind).toBe('SAME_RECIPIENT');
		if (tripped.reason?.kind === 'SAME_RECIPIENT') {
			expect(tripped.reason.recipient).toBe('jane@example.com');
			expect(tripped.reason.count).toBe(SAME_RECIPIENT_THRESHOLD + 1);
		}
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
		expect(await isRecipientThrottled(env.CALENDAR_SCOUT_KV, 'Jane@Example.com')).toBe(true);

		// Still throttled on the next attempt (cooldown, not just the rolling window).
		const again = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'jane@example.com');
		expect(again.reason?.kind).toBe('RECIPIENT_THROTTLED');

		// Someone else is completely unaffected.
		const other = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'bob@example.com');
		expect(other.blocked).toBe(false);

		// The throttle lifts by itself: its KV key carries a ~1 hour expiry.
		const keys = await env.CALENDAR_SCOUT_KV.list({ prefix: 'THROTTLED_RECIPIENT:' });
		expect(keys.keys).toHaveLength(1);
		const expiresInS = (keys.keys[0].expiration ?? 0) - Date.now() / 1000;
		expect(expiresInS).toBeGreaterThan(THROTTLE_COOLDOWN_SECONDS - 60);
		expect(expiresInS).toBeLessThanOrEqual(THROTTLE_COOLDOWN_SECONDS + 1);
	});

	it('a send outside the 10-minute window does not count toward the short limit', async () => {
		const t0 = Date.now();
		for (let i = 0; i < SAME_RECIPIENT_THRESHOLD; i++) {
			expect((await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'slow@example.com', t0)).blocked).toBe(false);
		}
		const later = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'slow@example.com', t0 + SAME_RECIPIENT_WINDOW_MS + 1000);
		expect(later.blocked).toBe(false);
	});

	it('catches a SLOW loop with the 24-hour per-address limit', async () => {
		const t0 = Date.now() - 23 * 60 * 60 * 1000;
		// One reply every 5 minutes never fills the 10-minute window...
		for (let i = 0; i < RECIPIENT_DAILY_THRESHOLD; i++) {
			const r = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'slowloop@example.com', t0 + i * 5 * 60 * 1000);
			expect(r.blocked).toBe(false);
		}
		// ...but the daily limit stops it.
		const tripped = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'slowloop@example.com', t0 + RECIPIENT_DAILY_THRESHOLD * 5 * 60 * 1000);
		expect(tripped.blocked).toBe(true);
		expect(tripped.reason?.kind).toBe('RECIPIENT_DAILY');
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	}, 20_000);

	it('does not trip the same-recipient limit for different recipients', async () => {
		for (let i = 0; i < SAME_RECIPIENT_THRESHOLD + 2; i++) {
			const result = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, `recipient-${i}@example.com`);
			expect(result.blocked).toBe(false);
		}
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});

	it('global cap: trips, auto-pauses for one hour, auto-resets, and escalates to a manual pause on a second trip within 24h', async () => {
		const t0 = Date.now();
		for (let i = 0; i < GLOBAL_THRESHOLD; i++) {
			// Distinct recipients so only the global cap is exercised.
			const result = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, `person-${i}@example.com`, t0);
			expect(result.blocked).toBe(false);
		}
		const tripped = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'person-overflow@example.com', t0);
		expect(tripped.blocked).toBe(true);
		expect(tripped.reason?.kind).toBe('GLOBAL_RATE');
		if (tripped.reason?.kind === 'GLOBAL_RATE') {
			expect(tripped.reason.count).toBe(GLOBAL_THRESHOLD + 1);
			expect(tripped.reason.escalated).toBe(false);
			expect(tripped.reason.resumesAt).toBeTruthy();
		}
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(true);
		// Manual flag NOT set: this pause lifts by itself (KV expiry ~1 hour).
		expect(await env.CALENDAR_SCOUT_KV.get('SYSTEM_PAUSED')).toBeNull();
		const auto = await env.CALENDAR_SCOUT_KV.list({ prefix: 'AUTO_PAUSED_UNTIL' });
		expect(auto.keys).toHaveLength(1);
		const expiresInS = (auto.keys[0].expiration ?? 0) - Date.now() / 1000;
		expect(expiresInS).toBeGreaterThan(GLOBAL_PAUSE_SECONDS - 60);

		// Simulate the timer: the KV key expires, and an hour later the rolling log
		// is empty again, so sends flow with a fresh budget.
		await env.CALENDAR_SCOUT_KV.delete('AUTO_PAUSED_UNTIL');
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
		const t1 = t0 + GLOBAL_WINDOW_MS + 60_000;
		expect((await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'after-reset@example.com', t1)).blocked).toBe(false);

		// A second trip within 24 hours escalates to the manual pause.
		for (let i = 1; i < GLOBAL_THRESHOLD; i++) {
			await checkAndRecordSend(env.CALENDAR_SCOUT_KV, `second-wave-${i}@example.com`, t1);
		}
		const second = await checkAndRecordSend(env.CALENDAR_SCOUT_KV, 'second-overflow@example.com', t1);
		expect(second.blocked).toBe(true);
		if (second.reason?.kind === 'GLOBAL_RATE') expect(second.reason.escalated).toBe(true);
		expect(await env.CALENDAR_SCOUT_KV.get('SYSTEM_PAUSED')).toBe('true');
	}, 30_000);

	it('setPaused(true)/setPaused(false) round-trip via isPaused', async () => {
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
		await setPaused(env.CALENDAR_SCOUT_KV, true);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(true);
		await setPaused(env.CALENDAR_SCOUT_KV, false);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});
});

describe('circuit breaker — email() handler integration', () => {
	const originalFetch = global.fetch;

	beforeEach(async () => {
		await clearBreakerState();
		env.GEMINI_API_KEY = 'test-gemini-key';
		env.RESEND_API_KEY = 'test-resend-key';
		env.POSTHOG_API_KEY = '';
		env.ADMIN_SECRET = 'test-admin-secret';
	});

	afterEach(() => {
		global.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it('blocks processing entirely when SYSTEM_PAUSED is set, before any send happens', async () => {
		await setPaused(env.CALENDAR_SCOUT_KV, true);

		const sendCalls: any[] = [];
		mockFetchForNoEvents(sendCalls);

		const message = buildForwardableEmailMessage({
			from: 'someone@example.com',
			subject: 'Meeting reminder',
			body: 'Meeting Monday at 3pm.',
		});

		const ctx = createExecutionContext();
		await worker.email(message, env, ctx);
		await waitOnExecutionContext(ctx);

		// Nothing should have been sent, and Gemini should not have been called either
		// — the pause check happens before any processing.
		expect(sendCalls.length).toBe(0);
		expect(global.fetch).not.toHaveBeenCalled();
	});

	it('a no-header ping-pong with one address throttles only that address and alerts Ian once', async () => {
		const sendCalls: any[] = [];
		mockFetchForNoEvents(sendCalls);

		for (let i = 0; i < SAME_RECIPIENT_THRESHOLD + 4; i++) {
			const message = buildForwardableEmailMessage({
				from: 'loop-target@example.com',
				subject: `Re: Calendar Scout ${i}`,
				body: 'Meeting Monday at 3pm, no agenda otherwise.',
			});
			const ctx = createExecutionContext();
			await worker.email(message, env, ctx);
			await waitOnExecutionContext(ctx);
		}

		const toLoopTarget = sendCalls.filter((c) => c.to?.[0] === 'loop-target@example.com');
		expect(toLoopTarget.length).toBe(SAME_RECIPIENT_THRESHOLD);

		const throttleAlerts = sendCalls.filter((c) => c.to?.[0] === env.MY_EMAIL && c.subject.includes('throttled'));
		expect(throttleAlerts.length).toBe(1);
		expect(throttleAlerts[0].html).toContain('loop-target@example.com');

		// The system as a whole is NOT paused...
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);

		// ...so a different person still gets a reply.
		const other = buildForwardableEmailMessage({ from: 'friend@example.com', subject: 'Fwd: Newsletter', body: 'Meeting Monday at 3pm.' });
		const ctx = createExecutionContext();
		await worker.email(other, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(sendCalls.filter((c) => c.to?.[0] === 'friend@example.com').length).toBe(1);
	});
});

describe('admin pause/resume endpoints', () => {
	const originalFetch = global.fetch;

	beforeEach(async () => {
		await clearBreakerState();
		env.RESEND_API_KEY = 'test-resend-key';
		env.ADMIN_SECRET = 'test-admin-secret';
	});

	afterEach(() => {
		global.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it('rejects /admin/pause without the correct secret', async () => {
		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/pause', { method: 'POST' });
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(401);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});

	it('rejects /admin/pause with a wrong secret', async () => {
		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/pause?secret=wrong-secret', { method: 'POST' });
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(401);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});

	it('accepts /admin/pause with the correct secret via query param and sets SYSTEM_PAUSED', async () => {
		const sendCalls: any[] = [];
		global.fetch = vi.fn(async (url: any, init?: any) => {
			if (String(url).includes('api.resend.com')) {
				sendCalls.push(JSON.parse(init.body));
				return new Response(JSON.stringify({ id: 'test-email-id' }), { status: 200 });
			}
			throw new Error('Unexpected fetch to ' + String(url));
		}) as any;

		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/pause?secret=test-admin-secret', { method: 'POST' });
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toEqual({ paused: true });
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(true);

		// Manual pause should have fired its own alert email.
		expect(sendCalls.length).toBe(1);
		expect(sendCalls[0].subject).toContain('manually paused');
	});

	it('accepts /admin/pause with the correct secret via header', async () => {
		global.fetch = vi.fn(async (url: any) => {
			if (String(url).includes('api.resend.com')) {
				return new Response(JSON.stringify({ id: 'test-email-id' }), { status: 200 });
			}
			throw new Error('Unexpected fetch to ' + String(url));
		}) as any;

		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/pause', {
			method: 'POST',
			headers: { 'X-Admin-Secret': 'test-admin-secret' },
		});
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(true);
	});

	it('resumes via /admin/resume with the correct secret, clearing SYSTEM_PAUSED', async () => {
		await setPaused(env.CALENDAR_SCOUT_KV, true);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(true);

		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/resume?secret=test-admin-secret', { method: 'POST' });
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({ paused: false, throttlesCleared: 0 });
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});

	it('rejects /admin/resume without the correct secret and leaves paused state untouched', async () => {
		await setPaused(env.CALENDAR_SCOUT_KV, true);

		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/resume', { method: 'POST' });
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(401);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(true);
	});

	it('returns 404 for unknown admin paths', async () => {
		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/unknown?secret=test-admin-secret', { method: 'POST' });
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(404);
	});
});

describe('/admin/extract — diagnostic replay of the production extraction', () => {
	beforeEach(() => {
		env.ADMIN_SECRET = 'test-admin-secret';
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('rejects a request without the correct secret and never calls Gemini', async () => {
		global.fetch = vi.fn(async () => {
			throw new Error('should not fetch');
		}) as any;
		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/extract', { method: 'POST', body: JSON.stringify({ text: 'Party Dec 4 at 5pm' }) });
		const res = await worker.fetch!(req, env, ctx);
		expect(res.status).toBe(401);
		expect(global.fetch).not.toHaveBeenCalled();
	});

	it('returns counts, model and per-attempt failures only, never the extracted content, and sends no email', async () => {
		const urls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			const u = String(url);
			urls.push(u);
			if (u.includes('generativelanguage.googleapis.com')) {
				if (u.includes('gemini-3.6-flash:')) {
					return new Response('{"error":{"code":503,"status":"UNAVAILABLE","message":"overloaded"}}', { status: 503 });
				}
				return new Response(
					JSON.stringify({
						modelVersion: 'gemini-3.5-flash-lite',
						candidates: [{ content: { parts: [{ text: JSON.stringify({ events: [{ Title: 'Secret Party', Date: 'Dec 4, 2026' }], summary: 'private summary' }) }] } }],
					}),
					{ status: 200 }
				);
			}
			throw new Error('Unexpected fetch to ' + u);
		}) as any;

		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/extract', {
			method: 'POST',
			headers: { 'X-Admin-Secret': 'test-admin-secret' },
			body: JSON.stringify({ text: 'Secret Party Dec 4 at 5pm' }),
		});
		const res = await worker.fetch!(req, env, ctx);
		await waitOnExecutionContext(ctx);

		expect(res.status).toBe(200);
		const raw = await res.text();
		expect(raw).not.toContain('Secret Party');
		expect(raw).not.toContain('private summary');
		const body = JSON.parse(raw);
		expect(body.ok).toBe(true);
		expect(body.eventCount).toBe(1);
		expect(body.model).toBe('gemini-3.5-flash-lite');
		expect(body.modelVersion).toBe('gemini-3.5-flash-lite');
		expect(body.failures).toHaveLength(2);
		expect(body.failures[0]).toContain('HTTP 503');
		expect(urls.some((u) => u.includes('api.resend.com'))).toBe(false);
	});

	it('rejects an empty body with 400', async () => {
		const ctx = createExecutionContext();
		const req = new Request('https://worker.example/admin/extract', {
			method: 'POST',
			headers: { 'X-Admin-Secret': 'test-admin-secret' },
			body: JSON.stringify({ text: '   ' }),
		});
		const res = await worker.fetch!(req, env, ctx);
		expect(res.status).toBe(400);
	});
});

