import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import { sendAlert, errorAlertKey, ALERT_COALESCE_MS, ALERT_HOURLY_BUDGET } from '../src/alerts';
import { isPaused, isRecipientThrottled } from '../src/circuit-breaker';
import { buildMessage, clearAllKv, geminiOk, GEMINI_404, mockFetch, setTestEnv } from './helpers';

async function deliver(msg: ForwardableEmailMessage) {
	const ctx = createExecutionContext();
	await worker.email(msg, env, ctx);
	await waitOnExecutionContext(ctx);
}

describe('sendAlert — own budget, coalescing', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('sends the first alert, holds back repeats of the same key, and reports the held-back count in the next one', async () => {
		const { sends } = mockFetch(() => new Response('', { status: 500 }));
		const t0 = Date.now();

		expect(await sendAlert(env, 'error:all_models_failed', { subject: 'A1', body: 'first' }, { now: t0 })).toBe('sent');
		for (let i = 1; i <= 9; i++) {
			expect(await sendAlert(env, 'error:all_models_failed', { subject: `A${i + 1}`, body: 'repeat' }, { now: t0 + i * 60_000 })).toBe('coalesced');
		}
		expect(sends).toHaveLength(1);
		expect(sends[0].to).toEqual([env.MY_EMAIL]);
		expect(sends[0].html).toContain('held back for 30 minutes');

		// After the window, the next alert goes out and says how many were held back.
		expect(await sendAlert(env, 'error:all_models_failed', { subject: 'A11', body: 'later' }, { now: t0 + ALERT_COALESCE_MS + 1000 })).toBe('sent');
		expect(sends).toHaveLength(2);
		expect(sends[1].html).toContain('9 more alert(s) of this kind were held back');
	});

	it('coalesces per key: a different kind of problem still gets its own alert', async () => {
		const { sends } = mockFetch(() => new Response('', { status: 500 }));
		await sendAlert(env, 'error:all_models_failed', { subject: 'ai', body: 'x' });
		await sendAlert(env, 'slow', { subject: 'slow', body: 'x' });
		expect(sends.map((s) => s.subject)).toEqual(['ai', 'slow']);
	});

	it('caps all alert keys together at the hourly budget, except critical ones', async () => {
		const { sends } = mockFetch(() => new Response('', { status: 500 }));
		for (let i = 0; i < ALERT_HOURLY_BUDGET + 3; i++) {
			await sendAlert(env, `kind-${i}`, { subject: `k${i}`, body: 'x' });
		}
		expect(sends).toHaveLength(ALERT_HOURLY_BUDGET);
		expect(await sendAlert(env, 'global_cap', { subject: 'critical', body: 'x' }, { critical: true })).toBe('sent');
		expect(sends).toHaveLength(ALERT_HOURLY_BUDGET + 1);
	});

	it('maps processing errors to coalescing keys', () => {
		expect(errorAlertKey('ERROR', 'all Gemini models failed: x')).toBe('error:all_models_failed');
		expect(errorAlertKey('SLOW', '')).toBe('slow');
		expect(errorAlertKey('ERROR', 'Error: Resend send failed (429): x')).toBe('error:send_failed');
		expect(errorAlertKey('ERROR', 'TypeError: boom')).toBe('error:other');
	});
});

describe('email() — friends-launch scenarios', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('a person forwarding 5 emails in 10 minutes gets 5 replies, is not throttled, and nothing pauses', async () => {
		const { sends } = mockFetch(() =>
			geminiOk({ events: [{ Title: 'Book Fair', Date: 'Dec 10, 2026', DateConfidence: 'high' }], summary: 'From the newsletter.' })
		);
		for (let i = 0; i < 5; i++) {
			await deliver(buildMessage({ from: 'keen-friend@example.com', subject: `Fwd: Newsletter ${i}`, body: 'Book Fair on Dec 10.' }));
		}
		const toFriend = sends.filter((s) => s.to[0] === 'keen-friend@example.com');
		expect(toFriend).toHaveLength(5);
		expect(toFriend.every((s) => s.subject.startsWith('Scout Report:'))).toBe(true);
		expect(sends.filter((s) => s.to[0] === env.MY_EMAIL)).toHaveLength(0);
		expect(await isRecipientThrottled(env.CALENDAR_SCOUT_KV, 'keen-friend@example.com')).toBe(false);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});

	it('10 AI failures in 10 minutes: every sender still gets a reply, Ian gets ONE alert, nothing pauses', async () => {
		const { sends } = mockFetch(() => new Response(GEMINI_404, { status: 404 }));
		for (let i = 0; i < 10; i++) {
			await deliver(buildMessage({ from: `friend-${i}@example.com`, subject: `Fwd: School news ${i}`, body: 'Picture day is Dec 10 at 9am.' }));
		}
		const userReplies = sends.filter((s) => s.to[0] !== env.MY_EMAIL);
		expect(userReplies).toHaveLength(10);
		expect(userReplies.every((s) => s.subject.includes("Couldn't read"))).toBe(true);

		const alerts = sends.filter((s) => s.to[0] === env.MY_EMAIL);
		expect(alerts).toHaveLength(1);
		expect(alerts[0].subject).toContain('Error processing email');
		expect(alerts[0].html).toContain('all Gemini models failed');

		const state = JSON.parse((await env.CALENDAR_SCOUT_KV.get('ALERT_STATE:error:all_models_failed'))!);
		expect(state.suppressed).toBe(9);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);

		// And Ian's own forwards still work afterwards (alerts didn't use his reply budget).
		mockFetch(() => geminiOk({ events: [{ Title: 'Concert', Date: 'Dec 12, 2026', DateConfidence: 'high' }], summary: 's' }));
		expect(await isRecipientThrottled(env.CALENDAR_SCOUT_KV, env.MY_EMAIL)).toBe(false);
	});

	it('one friend whose 6 forwards all hit an AI outage still gets all 6 replies (alerts to Ian are separate)', async () => {
		const { sends } = mockFetch(() => new Response(GEMINI_404, { status: 404 }));
		for (let i = 0; i < 6; i++) {
			await deliver(buildMessage({ from: 'unlucky@example.com', subject: `Fwd: ${i}`, body: 'Party Dec 4 at 5pm.' }));
		}
		expect(sends.filter((s) => s.to[0] === 'unlucky@example.com')).toHaveLength(6);
		expect(sends.filter((s) => s.to[0] === env.MY_EMAIL)).toHaveLength(1);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});
});
