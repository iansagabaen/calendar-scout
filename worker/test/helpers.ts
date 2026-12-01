// Shared helpers for the 2026-11-30 safety-fix specs (loop guard, alerts, AI-error
// fallback, model health). Older spec files keep their own copies.
import { env } from 'cloudflare:test';
import { vi } from 'vitest';

export function buildMessage(opts: {
	from: string;
	envelopeFrom?: string;
	subject?: string;
	body: string;
	headers?: Record<string, string>;
}): ForwardableEmailMessage {
	const subjectLine = opts.subject !== undefined ? `Subject: ${opts.subject}\r\n` : '';
	const extra = Object.entries(opts.headers || {})
		.map(([k, v]) => `${k}: ${v}\r\n`)
		.join('');
	const raw = `From: ${opts.from}\r\nTo: scout@sendtoschedule.com\r\n${subjectLine}${extra}Content-Type: text/plain; charset="utf-8"\r\n\r\n${opts.body}`;
	const bytes = new TextEncoder().encode(raw);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
	const headers = new Headers();
	headers.set('from', opts.from);
	if (opts.subject !== undefined) headers.set('subject', opts.subject);
	for (const [k, v] of Object.entries(opts.headers || {})) headers.set(k, v);
	headers.set('message-id', `<test-${Math.random().toString(36).slice(2)}@example.com>`);
	return {
		from: opts.envelopeFrom !== undefined ? opts.envelopeFrom : opts.from,
		to: 'scout@sendtoschedule.com',
		headers,
		raw: stream,
		rawSize: bytes.length,
		setReject: vi.fn(),
		forward: vi.fn(),
		reply: vi.fn(),
	} as unknown as ForwardableEmailMessage;
}

export async function clearAllKv(): Promise<void> {
	const list = await env.CALENDAR_SCOUT_KV.list();
	for (const key of list.keys) await env.CALENDAR_SCOUT_KV.delete(key.name);
}

export function geminiOk(result: unknown): Response {
	return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(result) }] } }] }), { status: 200 });
}

export const GEMINI_404 = '{"error":{"code":404,"message":"models/x is no longer available to new users.","status":"NOT_FOUND"}}';

/**
 * Installs a fetch mock. `gemini` decides each Gemini response; Resend sends are
 * captured in the returned array; PostHog (if enabled) is swallowed.
 */
export function mockFetch(gemini: (url: string, init: any) => Response | Promise<Response>): { sends: any[]; geminiUrls: string[] } {
	const sends: any[] = [];
	const geminiUrls: string[] = [];
	global.fetch = vi.fn(async (url: any, init?: any) => {
		const u = String(url);
		if (u.includes('generativelanguage.googleapis.com')) {
			geminiUrls.push(u);
			return gemini(u, init);
		}
		if (u.includes('api.resend.com')) {
			sends.push(JSON.parse(init.body));
			return new Response(JSON.stringify({ id: 'test-email-id' }), { status: 200 });
		}
		if (u.includes('posthog')) return new Response('{}', { status: 200 });
		throw new Error('Unexpected fetch to ' + u);
	}) as any;
	return { sends, geminiUrls };
}

export function setTestEnv(): void {
	env.GEMINI_API_KEY = 'test-gemini-key';
	env.RESEND_API_KEY = 'test-resend-key';
	env.POSTHOG_API_KEY = '';
	env.ADMIN_SECRET = 'test-admin-secret';
}
