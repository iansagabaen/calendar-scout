// Small authenticated admin HTTP surface for the circuit breaker (see
// circuit-breaker.ts). Exposes endpoints on this Worker's own `fetch` handler:
//
//   POST /admin/pause       — sets SYSTEM_PAUSED=true, sends a "manually paused" alert
//   POST /admin/resume      — clears SYSTEM_PAUSED, any global auto-pause, and every
//                             per-address throttle
//   GET  /admin/smoke-test  — cheap end-to-end plumbing check (see below)
//   POST /admin/extract     — run the production extraction on posted text and
//                             return diagnostics only (see below)
//   GET  /admin/model-health — probe every model in the fallback chain with a tiny
//                             request; per-model status + latency (stores nothing)
//   GET  /admin/status      — today's outgoing-email count vs the daily cap
//                             (daily-send-cap.ts); also included in smoke-test and
//                             model-health output as `dailySends`
//
// Auth: a shared secret (ADMIN_SECRET, set via `wrangler secret put ADMIN_SECRET` —
// never hardcoded) checked against either an `X-Admin-Secret` header or a `?secret=`
// query param, so it's easy to hit from curl or a browser address bar in a pinch.
// This is intentionally lightweight (not full auth/session infra) — the goal is "Ian
// can flip this in 10 seconds from his phone without redeploying," not a general
// admin panel.

import { setPaused, clearRecipientThrottles } from './circuit-breaker';
import { sendEmailBypassingBreaker } from './email-sender';
import { buildManualPauseAlertEmail } from './email-templates';
import { callGeminiVisionAI, MODELS } from './gemini';
import { probeAllModels } from './model-health';
import { capConfigFromEnv, getDailySendStatus } from './daily-send-cap';

// Fixed tiny plain-text sample for /admin/smoke-test -- exists purely to prove
// "API key valid, network path works, JSON parsing works" during a launch or
// migration, without needing production-quality extraction (that's what the
// nightly regression test is for) and without the cost of a real user email
// or an image/PDF attachment. See the 2026-07-20 Cloudflare-launch spike
// (projects.md) this was added in response to: verifying each migration step
// by sending real emails through the full pipeline, on the default (priciest)
// model, added up across a whole day.
/** Upper bound on /admin/extract input (a long newsletter is ~10-40k chars). */
const MAX_EXTRACT_CHARS = 200_000;

const SMOKE_TEST_CONTENT = 'Team standup tomorrow at 10am in the main conference room.';

function checkSecret(request: Request, env: Env): boolean {
	if (!env.ADMIN_SECRET) {
		// No secret configured — fail closed. Without this, an unset secret would
		// mean `''  === ''` and anyone could hit the endpoint.
		return false;
	}
	const url = new URL(request.url);
	const headerSecret = request.headers.get('X-Admin-Secret');
	const querySecret = url.searchParams.get('secret');
	const provided = headerSecret || querySecret;
	return provided === env.ADMIN_SECRET;
}

export async function handleAdminRequest(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);

	if (url.pathname === '/admin/pause' && request.method === 'POST') {
		if (!checkSecret(request, env)) {
			return new Response('Unauthorized', { status: 401 });
		}
		await setPaused(env.CALENDAR_SCOUT_KV, true);
		try {
			const pausedAt = new Date().toISOString();
			const { subject, html } = buildManualPauseAlertEmail(pausedAt);
			await sendEmailBypassingBreaker(env.RESEND_API_KEY, env.FROM_EMAIL, { to: env.MY_EMAIL, subject, html }, { kv: env.CALENDAR_SCOUT_KV, cfg: capConfigFromEnv(env) });
		} catch (e) {
			console.log('Failed to send manual-pause alert: ' + String(e));
		}
		return new Response(JSON.stringify({ paused: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}

	if (url.pathname === '/admin/resume' && request.method === 'POST') {
		if (!checkSecret(request, env)) {
			return new Response('Unauthorized', { status: 401 });
		}
		await setPaused(env.CALENDAR_SCOUT_KV, false);
		const throttlesCleared = await clearRecipientThrottles(env.CALENDAR_SCOUT_KV);
		return new Response(JSON.stringify({ paused: false, throttlesCleared }), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}

	// Today's outgoing-email count against the daily cap (daily-send-cap.ts, added
	// 2026-12-01). Cheap: one KV read, no Gemini call, sends nothing. The same block
	// is included in /admin/smoke-test and /admin/model-health.
	if (url.pathname === '/admin/status' && request.method === 'GET') {
		if (!checkSecret(request, env)) {
			return new Response('Unauthorized', { status: 401 });
		}
		const dailySends = await getDailySendStatus(env.CALENDAR_SCOUT_KV, capConfigFromEnv(env));
		return new Response(JSON.stringify({ checkedAt: new Date().toISOString(), dailySends }), { status: 200, headers: { 'Content-Type': 'application/json' } });
	}

	// On-demand version of the nightly model-health probe (model-health.ts): one tiny
	// generateContent call per model in the fallback chain, classified as ok /
	// retired / quota_or_auth / overloaded / timeout / unparseable / error. Stores
	// nothing, sends nothing. Added 2026-11-30.
	if (url.pathname === '/admin/model-health' && request.method === 'GET') {
		if (!checkSecret(request, env)) {
			return new Response('Unauthorized', { status: 401 });
		}
		const start = Date.now();
		const models = await probeAllModels(env.GEMINI_API_KEY);
		return new Response(
			JSON.stringify({
				ok: models.every((m) => m.status === 'ok'),
				checkedAt: new Date().toISOString(),
				tookMs: Date.now() - start,
				models,
				dailySends: await getDailySendStatus(env.CALENDAR_SCOUT_KV, capConfigFromEnv(env)),
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	}

	if (url.pathname === '/admin/smoke-test' && request.method === 'GET') {
		if (!checkSecret(request, env)) {
			return new Response('Unauthorized', { status: 401 });
		}
		const start = Date.now();
		try {
			const result = await callGeminiVisionAI(env.GEMINI_API_KEY, SMOKE_TEST_CONTENT, [], new Date().toISOString(), {
				// Was hardcoded to 'gemini-2.0-flash-lite' -- found via this exact
				// endpoint on 2026-07-22 that Google had deprecated it (404). Using
				// MODELS[0] instead of a second hardcoded string means this can't
				// silently rot again the same way; it always matches whichever model
				// production actually currently relies on as primary.
				forceModel: MODELS[0],
				source: 'manual_smoke_test',
			});
			return new Response(
				JSON.stringify({
					ok: (result.events?.length ?? 0) > 0,
					eventCount: result.events?.length ?? 0,
					model: result.model ?? null,
					modelVersion: result.modelVersion ?? null,
					failures: result.failures ?? [],
					tookMs: Date.now() - start,
					dailySends: await getDailySendStatus(env.CALENDAR_SCOUT_KV, capConfigFromEnv(env)),
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		} catch (e: any) {
			return new Response(JSON.stringify({ ok: false, error: e?.toString?.() || String(e), tookMs: Date.now() - start }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		}
	}

	// Diagnostic replay of the PRODUCTION extraction path (same prompt, same
	// fallback chain, same retries) on posted text, so a failing real email can
	// be re-run against real Gemini without re-forwarding it (which would send
	// mail and count toward the circuit breaker). Added 2026-11-30 after the
	// "all Gemini models failed" alert; see
	// research/2026-11-30-gemini-all-models-failed-investigation.md.
	// Stores NOTHING and returns NO content: only counts, model names, per-attempt
	// failure reasons and timing. Body: {"text": "...", "emailDate"?: "...",
	// "forceModel"?: "gemini-..."} (forceModel tests one model alone).
	if (url.pathname === '/admin/extract' && request.method === 'POST') {
		if (!checkSecret(request, env)) {
			return new Response('Unauthorized', { status: 401 });
		}
		let body: any;
		try {
			body = await request.json();
		} catch {
			return new Response(JSON.stringify({ error: 'body must be JSON: {"text": "..."}' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}
		const text = typeof body?.text === 'string' ? body.text : '';
		if (!text.trim() || text.length > MAX_EXTRACT_CHARS) {
			return new Response(JSON.stringify({ error: `text is required and must be at most ${MAX_EXTRACT_CHARS} characters` }), {
				status: 400,
				headers: { 'Content-Type': 'application/json' },
			});
		}
		const forceModel = typeof body?.forceModel === 'string' && /^gemini-[a-z0-9.\-]+$/.test(body.forceModel) ? body.forceModel : undefined;
		const emailDate = typeof body?.emailDate === 'string' ? body.emailDate.slice(0, 40) : '';
		const start = Date.now();
		const result = await callGeminiVisionAI(env.GEMINI_API_KEY, text, [], emailDate, { source: 'admin_extract', forceModel });
		return new Response(
			JSON.stringify({
				ok: (result.events?.length ?? 0) > 0,
				eventCount: result.events?.length ?? 0,
				model: result.model ?? null,
				modelVersion: result.modelVersion ?? null,
				failures: result.failures ?? [],
				error: result.error ?? null,
				tookMs: Date.now() - start,
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	}

	return new Response('Not found', { status: 404 });
}
