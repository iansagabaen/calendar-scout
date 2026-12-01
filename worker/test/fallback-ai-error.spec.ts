// FIX 2 (2026-11-30): a first-time sender during an AI outage must get an honest
// "I had trouble reading that one" message, not "I didn't find any events in that
// first email", and must NOT be marked welcomed (so their first success still gets
// the real welcome).
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import { getWelcomedList } from '../src/storage';
import { buildMessage, clearAllKv, geminiOk, GEMINI_404, mockFetch, setTestEnv } from './helpers';

async function deliver(msg: ForwardableEmailMessage) {
	const ctx = createExecutionContext();
	await worker.email(msg, env, ctx);
	await waitOnExecutionContext(ctx);
}

const FIRST_TIME_AI_ERROR = 'I had trouble reading that one just now';
const FTUX_NO_EVENTS = "I didn't find any events in that first email";

describe('fallback wording: AI outage vs genuine no events', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('first-time sender + AI error: honest retry message, no "no events" text, NOT marked welcomed', async () => {
		const { sends } = mockFetch(() => new Response(GEMINI_404, { status: 404 }));
		await deliver(buildMessage({ from: 'new-friend@example.com', subject: 'Fwd: PTA Post', body: 'Book fair Dec 10 at 3pm.' }));

		const reply = sends.find((s) => s.to[0] === 'new-friend@example.com');
		expect(reply).toBeTruthy();
		expect(reply.subject).toBe(`Calendar Scout: Couldn't read "PTA Post" just now`);
		expect(reply.html).toContain(FIRST_TIME_AI_ERROR);
		expect(reply.html).toContain('Nothing went wrong on your side');
		expect(reply.html).toContain('try forwarding it again in a little while');
		expect(reply.html).not.toContain(FTUX_NO_EVENTS);
		expect(reply.html.toLowerCase()).not.toContain('no events');
		expect(await getWelcomedList(env.CALENDAR_SCOUT_KV)).not.toContain('new-friend@example.com');
	});

	it('repeat sender + AI error: honest retry message, never "no events found"', async () => {
		await env.CALENDAR_SCOUT_KV.put('WELCOMED_USERS', JSON.stringify(['regular@example.com']));
		const { sends } = mockFetch(() => new Response(GEMINI_404, { status: 404 }));
		await deliver(buildMessage({ from: 'regular@example.com', subject: 'Fwd: Week ahead', body: 'Game Saturday at 10am.' }));

		const reply = sends.find((s) => s.to[0] === 'regular@example.com');
		expect(reply.subject).toContain("Couldn't read");
		expect(reply.html).toContain("I couldn't read that one just now");
		expect(reply.html).toContain('Nothing went wrong on your side');
		expect(reply.html.toLowerCase()).not.toContain('no events');
		expect(reply.html).not.toContain('Thanks for trying');
	});

	it('first-time sender + genuine no events: keeps the "no events" welcome wording', async () => {
		const { sends } = mockFetch(() => geminiOk({ events: [], summary: 'No events found.' }));
		await deliver(buildMessage({ from: 'menu-person@example.com', subject: 'Fwd: Menu', body: 'Open Monday-Friday 11am-10pm.' }));

		const reply = sends.find((s) => s.to[0] === 'menu-person@example.com');
		expect(reply.subject).toBe(`Calendar Scout: Couldn't process "Menu"`);
		expect(reply.html).toContain(FTUX_NO_EVENTS);
		expect(reply.html).not.toContain(FIRST_TIME_AI_ERROR);
	});

	it('first-time sender who hit an outage still gets the real welcome on their first success, and is then welcomed', async () => {
		const failing = mockFetch(() => new Response(GEMINI_404, { status: 404 }));
		await deliver(buildMessage({ from: 'retry-friend@example.com', subject: 'Fwd: PTA Post', body: 'Book fair Dec 10 at 3pm.' }));
		expect(failing.sends.find((s) => s.to[0] === 'retry-friend@example.com').html).toContain(FIRST_TIME_AI_ERROR);

		const working = mockFetch(() => geminiOk({ events: [{ Title: 'Book Fair', Date: 'Dec 10, 2026', Time: '3:00pm', DateConfidence: 'high' }], summary: 'From the PTA Post.' }));
		await deliver(buildMessage({ from: 'retry-friend@example.com', subject: 'Fwd: PTA Post', body: 'Book fair Dec 10 at 3pm.' }));

		const report = working.sends.find((s) => s.to[0] === 'retry-friend@example.com');
		expect(report.subject).toMatch(/^Scout Report:/);
		expect(report.html).toContain('Welcome to Calendar Scout!');
		expect(await getWelcomedList(env.CALENDAR_SCOUT_KV)).toContain('retry-friend@example.com');
	});
});
