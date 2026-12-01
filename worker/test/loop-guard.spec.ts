import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import { detectAutomatedMessage } from '../src/loop-guard';
import { isPaused } from '../src/circuit-breaker';
import { buildMessage, clearAllKv, geminiOk, mockFetch, setTestEnv } from './helpers';

const OWN = 'scout@sendtoschedule.com';

function h(init: Record<string, string>): Headers {
	const headers = new Headers();
	for (const [k, v] of Object.entries(init)) headers.set(k, v);
	return headers;
}

describe('detectAutomatedMessage (primary loop guard)', () => {
	it('lets a normal person through (no automation headers)', () => {
		expect(detectAutomatedMessage(h({ from: 'Jane <jane@example.com>' }), 'jane@example.com', OWN)).toBeNull();
	});

	it('treats "Auto-Submitted: no" as a person', () => {
		expect(detectAutomatedMessage(h({ 'auto-submitted': 'no' }), 'jane@example.com', OWN)).toBeNull();
	});

	it.each([
		['auto-submitted', 'auto-replied', 'auto_submitted'],
		['auto-submitted', 'auto-generated; owner-email="x@y.com"', 'auto_submitted'],
		['x-autoreply', 'yes', 'x_autoreply'],
		['x-autorespond', 'Out of office', 'x_autorespond'],
		['precedence', 'bulk', 'precedence_bulk'],
		['precedence', 'junk', 'precedence_junk'],
		['precedence', 'List', 'precedence_list'],
		['precedence', 'auto_reply', 'precedence_auto_reply'],
		['x-auto-response-suppress', 'All', 'x_auto_response_suppress'],
	])('skips %s: %s', (name, value, reason) => {
		expect(detectAutomatedMessage(h({ [name]: value }), 'responder@vendor.com', OWN)).toBe(reason);
	});

	it('does not skip "Precedence: first-class" or "X-Auto-Response-Suppress: None"', () => {
		expect(detectAutomatedMessage(h({ precedence: 'first-class' }), 'a@b.com', OWN)).toBeNull();
		expect(detectAutomatedMessage(h({ 'x-auto-response-suppress': 'None' }), 'a@b.com', OWN)).toBeNull();
	});

	it("skips mail from Scout's own address (envelope or From header)", () => {
		expect(detectAutomatedMessage(h({}), OWN, OWN)).toBe('from_scout_itself');
		expect(detectAutomatedMessage(h({ from: `Calendar Scout <${OWN}>` }), 'relay@example.com', OWN)).toBe('from_scout_itself');
	});

	it('skips an empty envelope sender (RFC 3834 auto-responses and bounces) and mailer-daemon', () => {
		expect(detectAutomatedMessage(h({}), '', OWN)).toBe('empty_envelope_sender');
		expect(detectAutomatedMessage(h({}), '<>', OWN)).toBe('empty_envelope_sender');
		expect(detectAutomatedMessage(h({}), 'MAILER-DAEMON@mx.example.com', OWN)).toBe('bounce_sender');
	});
});

describe('July-style auto-responder loop through email()', () => {
	beforeEach(async () => {
		await clearAllKv();
		setTestEnv();
	});
	afterEach(() => vi.restoreAllMocks());

	it('never replies to an auto-responder that marks its mail, not even once, and never calls Gemini', async () => {
		const { sends, geminiUrls } = mockFetch(() => geminiOk({ events: [], summary: 'No events found.' }));

		// Namecheap-style auto-reply, arriving over and over like July's loop.
		for (let i = 0; i < 12; i++) {
			const msg = buildMessage({
				from: 'support@vendor-autoresponder.com',
				subject: `Re: Calendar Scout: Couldn't process "Order" [ticket ${i}]`,
				body: 'Thanks for contacting us. We will reply within 24 hours. Monday-Friday 9am-5pm.',
				headers: { 'Auto-Submitted': 'auto-replied', 'X-Autoreply': 'yes' },
			});
			const ctx = createExecutionContext();
			await worker.email(msg, env, ctx);
			await waitOnExecutionContext(ctx);
		}

		expect(sends).toHaveLength(0);
		expect(geminiUrls).toHaveLength(0);
		expect(await isPaused(env.CALENDAR_SCOUT_KV)).toBe(false);
	});

	it('skips a bulk/list message and an empty-envelope bounce, but still answers a person', async () => {
		const { sends } = mockFetch(() => geminiOk({ events: [], summary: 'No events found.' }));

		const bulk = buildMessage({ from: 'news@list.example.com', subject: 'Digest', body: 'Meeting Monday at 3pm', headers: { Precedence: 'bulk' } });
		const bounce = buildMessage({ from: 'Mail Delivery <postmaster@mx.example.com>', envelopeFrom: '', subject: 'Undeliverable', body: 'Meeting Monday at 3pm' });
		const person = buildMessage({ from: 'friend@example.com', subject: 'Fwd: Newsletter', body: 'Meeting Monday at 3pm' });
		for (const m of [bulk, bounce, person]) {
			const ctx = createExecutionContext();
			await worker.email(m, env, ctx);
			await waitOnExecutionContext(ctx);
		}

		expect(sends).toHaveLength(1);
		expect(sends[0].to).toEqual(['friend@example.com']);
	});
});
