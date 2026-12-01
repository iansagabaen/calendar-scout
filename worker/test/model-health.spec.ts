// FIX 3 (2026-11-30): per-model availability probe — nightly alert before a Google
// model retirement silently breaks the fallback chain, plus GET /admin/model-health.
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import { MODELS } from '../src/gemini';
import { probeModel, classifyHttpError, findSuggestedReplacement, runNightlyModelHealthCheck, SOFT_FAILURE_NIGHTS } from '../src/model-health';
import { clearAllKv, geminiOk, mockFetch, setTestEnv } from './helpers';

const [MAIN, BACKUP] = MODELS;
const RETIRED_BODY = `{"error":{"code":404,"message":"models/${BACKUP} is no longer available to new users. Please migrate to gemini-3.9-flash-lite.","status":"NOT_FOUND"}}`;

function isProbe(init: any): boolean {
	return String(init?.body).includes('Health check');
}

describe('probeModel — classification (mocked fetch)', () => {
	beforeEach(() => setTestEnv());
	afterEach(() => vi.restoreAllMocks());

	it('ok: 200 with a JSON answer', async () => {
		mockFetch(() => geminiOk({ ok: true }));
		const r = await probeModel('k', MAIN, 'main');
		expect(r.status).toBe('ok');
		expect(r.httpStatus).toBe(200);
		expect(r.latencyMs).toBeGreaterThanOrEqual(0);
	});

	it('retired: 404 "no longer available", with the replacement Google names', async () => {
		mockFetch(() => new Response(RETIRED_BODY, { status: 404 }));
		const r = await probeModel('k', BACKUP, 'backup');
		expect(r.status).toBe('retired');
		expect(r.suggestedReplacement).toBe('gemini-3.9-flash-lite');
		expect(r.detail).toContain('HTTP 404');
	});

	it('quota_or_auth: 403 and a quota 429', async () => {
		mockFetch(() => new Response('{"error":{"code":403,"message":"Permission denied","status":"PERMISSION_DENIED"}}', { status: 403 }));
		expect((await probeModel('k', MAIN, 'main')).status).toBe('quota_or_auth');
		mockFetch(() => new Response('{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}', { status: 429 }));
		expect((await probeModel('k', MAIN, 'main')).status).toBe('quota_or_auth');
	});

	it('overloaded: 503 (and a bare 429)', async () => {
		mockFetch(() => new Response('{"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}', { status: 503 }));
		expect((await probeModel('k', MAIN, 'main')).status).toBe('overloaded');
		expect(classifyHttpError(429, 'Too many requests')).toBe('overloaded');
	});

	it('timeout: no reply within the probe ceiling', async () => {
		global.fetch = vi.fn(
			(_url: any, init?: any) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				})
		) as any;
		const r = await probeModel('k', MAIN, 'main', 50);
		expect(r.status).toBe('timeout');
	});

	it('unparseable: 200 but the answer is not JSON', async () => {
		mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'sure! here you go' }] } }] }), { status: 200 }));
		expect((await probeModel('k', MAIN, 'main')).status).toBe('unparseable');
		mockFetch(() => new Response('<html>oops', { status: 200 }));
		expect((await probeModel('k', MAIN, 'main')).status).toBe('unparseable');
	});

	it("handles Google's real retirement wording (captured live 2026-12-01 via /admin/extract)", async () => {
		const real =
			'{"error":{"code":404,"message":"This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite for the latest features.","status":"NOT_FOUND"}}';
		mockFetch(() => new Response(real, { status: 404 }));
		const r = await probeModel('k', 'gemini-2.5-flash-lite', 'backup');
		expect(r.status).toBe('retired');
		expect(r.suggestedReplacement).toBe('gemini-3.5-flash-lite');
	});

	it('findSuggestedReplacement ignores the probed model itself', () => {
		expect(findSuggestedReplacement(`models/${BACKUP} is not found`, BACKUP)).toBeNull();
		expect(findSuggestedReplacement('use gemini-4.0-flash instead', BACKUP)).toBe('gemini-4.0-flash');
	});
});

describe('runNightlyModelHealthCheck — alert once, never on a transient', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('all healthy: no alert, backup model exercised on a saved sample', async () => {
		const { sends, geminiUrls } = mockFetch((_u, init) =>
			isProbe(init) ? geminiOk({ ok: true }) : geminiOk({ events: [{ Title: 'Book Fair', Date: 'Sep 14, 2026' }], summary: 's' })
		);
		const res = await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		expect(res.probes.map((p) => p.status)).toEqual(['ok', 'ok']);
		expect(res.backupSample).toBe('ok');
		expect(sends).toHaveLength(0);
		expect(geminiUrls.filter((u) => u.includes(BACKUP + ':'))).toHaveLength(2); // probe + sample
	});

	it('backup retired: ONE clear alert naming the model and the suggested replacement (confirmed by a second probe)', async () => {
		const { sends, geminiUrls } = mockFetch((u, init) => {
			if (u.includes(BACKUP + ':')) return new Response(RETIRED_BODY, { status: 404 });
			return isProbe(init) ? geminiOk({ ok: true }) : geminiOk({ events: [], summary: 's' });
		});
		const res = await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		expect(geminiUrls.filter((x) => x.includes(BACKUP + ':'))).toHaveLength(2); // initial + confirmation
		expect(sends).toHaveLength(1);
		expect(sends[0].to).toEqual([env.MY_EMAIL]);
		expect(sends[0].subject).toContain(`Google retired ${BACKUP}`);
		expect(sends[0].html).toContain(`Google retired ${BACKUP} (the backup model); Scout will fail over less reliably until it's updated.`);
		expect(sends[0].html).toContain('Google suggests gemini-3.9-flash-lite');
		expect(res.backupSample).toBe('skipped');
	});

	it('a hard failure that clears on the confirmation probe does not alert', async () => {
		let backupCalls = 0;
		const { sends } = mockFetch((u, init) => {
			if (u.includes(BACKUP + ':') && isProbe(init)) {
				backupCalls++;
				if (backupCalls === 1) return new Response('{"error":{"code":403,"message":"denied"}}', { status: 403 });
			}
			return isProbe(init) ? geminiOk({ ok: true }) : geminiOk({ events: [{ Title: 'x', Date: 'Sep 1, 2026' }], summary: 's' });
		});
		await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		expect(sends).toHaveLength(0);
	});

	it('overloaded or timed out for one night: no alert; only after SOFT_FAILURE_NIGHTS nights in a row', async () => {
		const { sends } = mockFetch((u, init) => {
			if (u.includes(MAIN + ':') && isProbe(init)) return new Response('{"error":{"code":503,"message":"overloaded"}}', { status: 503 });
			return isProbe(init) ? geminiOk({ ok: true }) : geminiOk({ events: [{ Title: 'x', Date: 'Sep 1, 2026' }], summary: 's' });
		});
		const day = 24 * 60 * 60 * 1000;
		const t0 = Date.now();
		for (let night = 1; night < SOFT_FAILURE_NIGHTS; night++) {
			await runNightlyModelHealthCheck(env, { confirmDelayMs: 0, now: t0 + night * day });
			expect(sends).toHaveLength(0);
		}
		await runNightlyModelHealthCheck(env, { confirmDelayMs: 0, now: t0 + SOFT_FAILURE_NIGHTS * day });
		expect(sends).toHaveLength(1);
		expect(sends[0].html).toContain(`${SOFT_FAILURE_NIGHTS} nights in a row (overloaded)`);
	});

	it('a healthy night resets the soft-failure streak', async () => {
		let healthy = false;
		const { sends } = mockFetch((u, init) => {
			if (!healthy && u.includes(MAIN + ':') && isProbe(init)) return new Response('{"error":{"code":503}}', { status: 503 });
			return isProbe(init) ? geminiOk({ ok: true }) : geminiOk({ events: [{ Title: 'x', Date: 'Sep 1, 2026' }], summary: 's' });
		});
		for (let i = 0; i < SOFT_FAILURE_NIGHTS - 1; i++) await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		healthy = true;
		await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		healthy = false;
		await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		expect(sends).toHaveLength(0);
	});

	it('backup answers the ping but returns unusable answers on the real sample: alerts (hard); a timeout there does not', async () => {
		const unusable = mockFetch((u, init) => {
			if (isProbe(init)) return geminiOk({ ok: true });
			return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'not json at all' }] } }] }), { status: 200 });
		});
		const res = await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		expect(res.backupSample).toBe('hard_failure');
		expect(unusable.sends).toHaveLength(1);
		expect(unusable.sends[0].html).toContain('returned no usable result');

		await clearAllKv();
		const slow = mockFetch((u, init) => {
			if (isProbe(init)) return geminiOk({ ok: true });
			return new Response('{"error":{"code":503,"message":"overloaded"}}', { status: 503 });
		});
		const res2 = await runNightlyModelHealthCheck(env, { confirmDelayMs: 0 });
		expect(res2.backupSample).toBe('soft_failure');
		expect(slow.sends).toHaveLength(0);
	}, 20_000);
});

describe('GET /admin/model-health', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('rejects without the admin secret and never calls Gemini', async () => {
		const { geminiUrls } = mockFetch(() => geminiOk({ ok: true }));
		const ctx = createExecutionContext();
		const res = await worker.fetch!(new Request('https://worker.example/admin/model-health'), env, ctx);
		expect(res.status).toBe(401);
		expect(geminiUrls).toHaveLength(0);
	});

	it('returns per-model status + latency, sends nothing and stores nothing', async () => {
		const { sends } = mockFetch((u) => (u.includes(BACKUP + ':') ? new Response(RETIRED_BODY, { status: 404 }) : geminiOk({ ok: true })));
		const ctx = createExecutionContext();
		const res = await worker.fetch!(
			new Request('https://worker.example/admin/model-health', { headers: { 'X-Admin-Secret': 'test-admin-secret' } }),
			env,
			ctx
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		const body: any = await res.json();
		expect(body.ok).toBe(false);
		expect(body.models).toHaveLength(MODELS.length);
		expect(body.models[0]).toMatchObject({ model: MAIN, role: 'main', status: 'ok' });
		expect(body.models[1]).toMatchObject({ model: BACKUP, role: 'backup', status: 'retired', suggestedReplacement: 'gemini-3.9-flash-lite' });
		expect(typeof body.models[0].latencyMs).toBe('number');
		expect(JSON.stringify(body)).not.toContain('test-gemini-key');
		expect(sends).toHaveLength(0);
		expect((await env.CALENDAR_SCOUT_KV.list()).keys).toHaveLength(0);
	});
});
