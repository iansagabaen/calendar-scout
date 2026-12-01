// Daily outgoing-email cap (src/daily-send-cap.ts, added 2026-12-01; see
// research/2026-12-01-daily-send-cap.md). Resend Free allows 100 emails per UTC day
// counting replies AND alerts; Scout stops replies at 90 and keeps 10 for alerts.
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import { sendAlert } from '../src/alerts';
import {
	capConfigFromEnv,
	replyBudget,
	warningThreshold,
	dailySendKey,
	getDailySendCount,
	recordDailySend,
	isReplyCapReached,
	claimOncePerDay,
	isResendQuotaError,
	nextUtcMidnight,
	DAILY_CAP_REJECT_REASON,
	DEFAULT_DAILY_CAP_CONFIG,
} from '../src/daily-send-cap';
import { buildMessage, clearAllKv, geminiOk, setTestEnv } from './helpers';

const EVENT_RESULT = { events: [{ title: 'Team lunch', date: 'December 5, 2026', time: '12:00 PM', location: 'Cafe' }], summary: 'One event.' };

interface Captured {
	resend: any[];
	gemini: number;
	posthog: any[];
}

/**
 * Fetch mock: Gemini always finds one event; Resend answers 200 unless `resendStatus`
 * returns something else; PostHog bodies are recorded.
 */
function mockAll(resendResponse?: () => Response): Captured {
	const captured: Captured = { resend: [], gemini: 0, posthog: [] };
	global.fetch = vi.fn(async (url: any, init?: any) => {
		const u = String(url);
		if (u.includes('generativelanguage.googleapis.com')) {
			captured.gemini++;
			return geminiOk(EVENT_RESULT);
		}
		if (u.includes('api.resend.com')) {
			const body = JSON.parse(init.body);
			if (resendResponse) {
				const res = resendResponse();
				if (!res.ok) return res;
			}
			captured.resend.push(body);
			return new Response(JSON.stringify({ id: 'test-email-id' }), { status: 200 });
		}
		if (u.includes('posthog')) {
			captured.posthog.push(JSON.parse(init.body));
			return new Response('{}', { status: 200 });
		}
		throw new Error('Unexpected fetch to ' + u);
	}) as any;
	return captured;
}

let senderSeq = 0;
function friendMessage(headers?: Record<string, string>) {
	// A different address every time, so per-address throttles never get involved.
	senderSeq++;
	return buildMessage({ from: `friend${senderSeq}@example.com`, subject: 'Fwd: School newsletter', body: 'Team lunch Friday Dec 5 at 12pm at the Cafe.', headers });
}

async function deliver(msg: ForwardableEmailMessage) {
	const ctx = createExecutionContext();
	await worker.email(msg, env, ctx);
	await waitOnExecutionContext(ctx);
	return msg;
}

async function setCount(n: number) {
	await env.CALENDAR_SCOUT_KV.put(dailySendKey(), String(n));
}

const toIan = (c: Captured) => c.resend.filter((s) => s.to[0] === env.MY_EMAIL);
const toFriends = (c: Captured) => c.resend.filter((s) => s.to[0] !== env.MY_EMAIL);

describe('daily send cap: settings', () => {
	it('defaults to Resend Free: 100 a day, 10 kept for alerts, replies stop at 90, warning at 68', () => {
		const cfg = capConfigFromEnv(env);
		expect(cfg).toEqual({ limit: 100, alertReserve: 10 });
		expect(replyBudget(cfg)).toBe(90);
		expect(warningThreshold(cfg)).toBe(68);
	});

	it('falls back to the defaults on missing or bad values, and 0 turns the cap off', () => {
		expect(capConfigFromEnv({})).toEqual(DEFAULT_DAILY_CAP_CONFIG);
		expect(capConfigFromEnv({ DAILY_SEND_LIMIT: 'lots', DAILY_ALERT_RESERVE: '-3' })).toEqual(DEFAULT_DAILY_CAP_CONFIG);
		expect(capConfigFromEnv({ DAILY_SEND_LIMIT: '5000', DAILY_ALERT_RESERVE: '20' })).toEqual({ limit: 5000, alertReserve: 20 });
		expect(replyBudget({ limit: 0, alertReserve: 10 })).toBe(Infinity);
	});

	it("recognises Resend's quota refusal but not its per-second rate limit", () => {
		expect(isResendQuotaError(429, '{"statusCode":429,"name":"daily_quota_exceeded","message":"You have exceeded your daily email sending quota."}')).toBe(true);
		expect(isResendQuotaError(429, '{"statusCode":429,"name":"monthly_quota_exceeded","message":"You have exceeded your monthly email sending quota."}')).toBe(true);
		expect(isResendQuotaError(429, '{"statusCode":429,"name":"rate_limit_exceeded","message":"Too many requests."}')).toBe(false);
		expect(isResendQuotaError(500, 'quota')).toBe(false);
	});
});

describe('daily send cap: counting and the UTC day', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('counts per UTC day and starts again from zero at midnight UTC', async () => {
		const kv = env.CALENDAR_SCOUT_KV;
		const lateDec1 = Date.UTC(2026, 11, 1, 23, 59, 0);
		const earlyDec2 = Date.UTC(2026, 11, 2, 0, 0, 30);
		expect(dailySendKey(lateDec1)).toBe('DAILY_SENDS:2026-12-01');
		expect(nextUtcMidnight(lateDec1)).toBe('2026-12-02T00:00:00.000Z');

		for (let i = 0; i < 90; i++) await recordDailySend(kv, lateDec1);
		expect(await getDailySendCount(kv, lateDec1)).toBe(90);
		expect(await isReplyCapReached(kv, DEFAULT_DAILY_CAP_CONFIG, lateDec1)).toBe(true);

		// New UTC day: new key, nothing counted yet, replies allowed again.
		expect(await getDailySendCount(kv, earlyDec2)).toBe(0);
		expect(await isReplyCapReached(kv, DEFAULT_DAILY_CAP_CONFIG, earlyDec2)).toBe(false);

		// The once-a-day alert latch resets too.
		expect(await claimOncePerDay(kv, 'cap_reached', lateDec1)).toBe(true);
		expect(await claimOncePerDay(kv, 'cap_reached', lateDec1)).toBe(false);
		expect(await claimOncePerDay(kv, 'cap_reached', earlyDec2)).toBe(true);
	});

	it('counts every successful Resend send: replies and alerts alike', async () => {
		const c = mockAll();
		await deliver(friendMessage());
		expect(toFriends(c)).toHaveLength(1);
		expect(await getDailySendCount(env.CALENDAR_SCOUT_KV)).toBe(1);

		expect(await sendAlert(env, 'test-alert', { subject: 'x', body: 'y' })).toBe('sent');
		expect(await getDailySendCount(env.CALENDAR_SCOUT_KV)).toBe(2);
	});

	it('does not count a send Resend failed', async () => {
		mockAll(() => new Response('{"name":"application_error"}', { status: 500 }));
		await deliver(friendMessage());
		expect(await getDailySendCount(env.CALENDAR_SCOUT_KV)).toBe(0);
	});
});

describe('daily send cap: replies stop at 90, alerts may use the last 10', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('the 90th reply goes out, then Ian gets one "limit reached" alert, then senders get a friendly bounce and Gemini is never called', async () => {
		env.POSTHOG_API_KEY = 'test-posthog-key';
		const c = mockAll();
		await setCount(89);

		await deliver(friendMessage());
		expect(toFriends(c)).toHaveLength(1); // reply #90
		expect(toIan(c)).toHaveLength(1);
		expect(toIan(c)[0].subject).toBe('Calendar Scout: daily email limit reached (90 replies today)');
		expect(toIan(c)[0].html).toContain('midnight UTC (4pm Pacific in winter');
		expect(toIan(c)[0].html).toContain('Pro ($20/mo');
		expect(await getDailySendCount(env.CALENDAR_SCOUT_KV)).toBe(91); // 90 replies + 1 alert

		// PostHog: one system-level event, no sender identity.
		const trips = c.posthog.filter((p) => p.event === 'calendar_scout_daily_send_cap_tripped');
		expect(trips).toHaveLength(1);
		expect(trips[0].distinct_id).toBe('calendar-scout-system');
		expect(trips[0].properties).toMatchObject({ trigger: 'reply_budget_used', count: 90, limit: 100, reply_budget: 90 });
		expect(JSON.stringify(c.posthog)).not.toMatch(/friend\d+@example\.com/);

		const geminiBefore = c.gemini;
		const blocked = [await deliver(friendMessage()), await deliver(friendMessage()), await deliver(friendMessage())];
		for (const m of blocked) expect(m.setReject).toHaveBeenCalledWith(DAILY_CAP_REJECT_REASON);
		expect(c.gemini).toBe(geminiBefore);
		expect(toFriends(c)).toHaveLength(1); // nothing more to friends
		expect(toIan(c)).toHaveLength(1); // still just the one alert today
		expect(c.posthog.filter((p) => p.event === 'calendar_scout_daily_send_cap_tripped')).toHaveLength(1);
	});

	it('alerts can still go out up to 100 a day, then are held back', async () => {
		const c = mockAll();
		await setCount(98);
		expect(await sendAlert(env, 'a1', { subject: 'a1', body: 'x' })).toBe('sent');
		expect(await sendAlert(env, 'a2', { subject: 'a2', body: 'x' })).toBe('sent');
		expect(await sendAlert(env, 'a3', { subject: 'a3', body: 'x' })).toBe('daily_cap');
		expect(toIan(c).map((s) => s.subject)).toEqual(['a1', 'a2']);
		expect(await getDailySendCount(env.CALENDAR_SCOUT_KV)).toBe(100);
	});

	it('quietly drops (never bounces) automated mail while replies are paused, so a bounce can never start a loop', async () => {
		const c = mockAll();
		await setCount(95);
		const auto = await deliver(friendMessage({ 'Auto-Submitted': 'auto-replied' }));
		expect(auto.setReject).not.toHaveBeenCalled();
		expect(c.gemini).toBe(0);
		expect(c.resend).toHaveLength(0);
	});

	it('a cap of 0 means off: replies keep going past 100', async () => {
		const c = mockAll();
		(env as any).DAILY_SEND_LIMIT = '0';
		try {
			await setCount(150);
			const m = await deliver(friendMessage());
			expect(m.setReject).not.toHaveBeenCalled();
			expect(toFriends(c)).toHaveLength(1);
			expect(toIan(c)).toHaveLength(0);
		} finally {
			(env as any).DAILY_SEND_LIMIT = '100';
		}
	});
});

describe('daily send cap: 75% early warning', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('warns Ian once when replies reach 68 of 90, and not again that day', async () => {
		const c = mockAll();
		await setCount(66);
		await deliver(friendMessage()); // 67
		expect(toIan(c)).toHaveLength(0);

		await deliver(friendMessage()); // 68 -> warning (alert is send #69)
		expect(toIan(c)).toHaveLength(1);
		expect(toIan(c)[0].subject).toBe('Calendar Scout: 68 of 90 daily replies used');

		await deliver(friendMessage());
		await deliver(friendMessage());
		expect(toIan(c)).toHaveLength(1);
		expect(toFriends(c)).toHaveLength(4);
	});
});

describe("daily send cap: Resend's own quota refusal", () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('a 429 daily_quota_exceeded marks today full, so later mail is bounced without calling Gemini or Resend', async () => {
		env.POSTHOG_API_KEY = 'test-posthog-key';
		let resendCalls = 0;
		const c = mockAll(() => {
			resendCalls++;
			return new Response('{"statusCode":429,"name":"daily_quota_exceeded","message":"You have exceeded your daily email sending quota."}', { status: 429 });
		});
		await setCount(12); // Scout's own count is low; Resend disagrees (e.g. counted elsewhere)

		await deliver(friendMessage());
		expect(await getDailySendCount(env.CALENDAR_SCOUT_KV)).toBe(100);
		expect(await isReplyCapReached(env.CALENDAR_SCOUT_KV, DEFAULT_DAILY_CAP_CONFIG)).toBe(true);
		const trips = c.posthog.filter((p) => p.event === 'calendar_scout_daily_send_cap_tripped');
		expect(trips).toHaveLength(1);
		expect(trips[0].properties.trigger).toBe('resend_quota');

		const callsBefore = resendCalls;
		const geminiBefore = c.gemini;
		const next = await deliver(friendMessage());
		expect(next.setReject).toHaveBeenCalledWith(DAILY_CAP_REJECT_REASON);
		expect(c.gemini).toBe(geminiBefore);
		expect(resendCalls).toBe(callsBefore);
	});

	it('a 429 rate_limit_exceeded (too many per second) does NOT stop Scout for the day', async () => {
		mockAll(() => new Response('{"statusCode":429,"name":"rate_limit_exceeded","message":"Too many requests."}', { status: 429 }));
		await deliver(friendMessage());
		expect(await getDailySendCount(env.CALENDAR_SCOUT_KV)).toBe(0);
		expect(await isReplyCapReached(env.CALENDAR_SCOUT_KV, DEFAULT_DAILY_CAP_CONFIG)).toBe(false);
	});
});

describe('daily send cap: admin status', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});

	it('GET /admin/status shows today\'s count and limits (and needs the secret)', async () => {
		await setCount(42);
		const call = (headers: Record<string, string> = {}) =>
			worker.fetch(new Request('https://example.com/admin/status', { headers }), env, createExecutionContext());
		const unauth = await call();
		expect(unauth.status).toBe(401);
		const res = await call({ 'X-Admin-Secret': 'test-admin-secret' });
		expect(res.status).toBe(200);
		const json: any = await res.json();
		expect(json.dailySends).toMatchObject({ count: 42, limit: 100, alertReserve: 10, replyBudget: 90, warningAt: 68, repliesPaused: false, enabled: true });
	});
});
