// Model availability probe — warns BEFORE Google's model retirements break Scout.
//
// Added 2026-11-30 (research/2026-11-30-pre-launch-safety-fixes.md). Google has
// switched off Scout's backup model without warning twice (2026-09-02 and
// 2026-11-30). Both times the first sign was a real email failing. The nightly
// regression test didn't catch it because it runs the whole fallback chain: as long
// as the MAIN model answers, a dead backup is invisible until the day the main model
// hiccups too.
//
// This probes EVERY model in the chain individually with a tiny request, classifies
// the answer, and (nightly) alerts Ian only on hard, persistent signals:
//   - 'retired'       404 / "no longer available" / "not found" — a model is gone.
//                     Confirmed by a second probe the same night, then alerted.
//   - 'quota_or_auth' 401/403, a bad key, or a quota 429 that persists — alerted
//                     after the same-night confirmation probe.
//   - 'overloaded' / 'timeout' / 'unparseable' / 'error' — soft: a single night is
//                     ignored; alerted only after SOFT_FAILURE_NIGHTS in a row.
// It also runs one saved regression sample through the BACKUP model alone and alerts
// only on a hard failure (no usable answer at all), never on event counts: the backup
// is known to drop undated events, which is acceptable for a fallback.
//
// GET /admin/model-health exposes the same probe on demand (stores nothing).

import { MODELS, extractResponseText, extractJson, callGeminiVisionAI } from './gemini';
import { REGRESSION_CASES } from './regression-samples';
import { formatDateCleanly } from './calendar-utils';
import { sendAlert } from './alerts';

export type ModelHealthStatus = 'ok' | 'retired' | 'quota_or_auth' | 'overloaded' | 'timeout' | 'unparseable' | 'error';

export interface ModelHealth {
	model: string;
	role: 'main' | 'backup';
	status: ModelHealthStatus;
	latencyMs: number;
	httpStatus: number | null;
	detail: string;
	/** A replacement model id Google names in its error text, if any. */
	suggestedReplacement: string | null;
}

/** Probe ceiling. The prompt is a few tokens; a healthy model answers in seconds. */
export const PROBE_TIMEOUT_MS = 30_000;
/** Consecutive nights a soft failure must persist before it is alerted. */
export const SOFT_FAILURE_NIGHTS = 3;
const SOFT_FAIL_KEY_PREFIX = 'MODEL_HEALTH_SOFT_FAILS:';
/** Wait before the same-night confirmation probe of a hard failure. */
export const CONFIRM_DELAY_MS = 5_000;

const PROBE_PROMPT = 'Health check. Reply with exactly this JSON and nothing else: {"ok": true}';

export const HARD_STATUSES: ReadonlySet<ModelHealthStatus> = new Set(['retired', 'quota_or_auth']);

function brief(bodyText: string): string {
	let msg = bodyText;
	try {
		const parsed = JSON.parse(bodyText);
		msg = parsed?.error?.status ? `${parsed.error.status}: ${parsed.error.message ?? ''}` : (parsed?.error?.message ?? bodyText);
	} catch {
		// not JSON
	}
	return String(msg).replace(/\s+/g, ' ').trim().slice(0, 240);
}

/** First `gemini-...` model id in Google's error text that isn't the probed model. */
export function findSuggestedReplacement(text: string, probedModel: string): string | null {
	const ids = text.match(/gemini-[a-z0-9][a-z0-9.\-]*[a-z0-9]/gi) || [];
	const other = ids.map((s) => s.toLowerCase()).find((id) => id !== probedModel.toLowerCase());
	return other ?? null;
}

/** Pure classifier for a non-200 Gemini response. Exported for tests. */
export function classifyHttpError(status: number, bodyText: string): ModelHealthStatus {
	const lower = bodyText.toLowerCase();
	if (status === 404) return 'retired';
	if (/no longer available|has been deprecated|is deprecated|retired|is not found|not found for api version|not supported for generatecontent/.test(lower)) {
		return 'retired';
	}
	if (status === 401 || status === 403) return 'quota_or_auth';
	if (status === 400 && /api key|api_key_invalid|permission/.test(lower)) return 'quota_or_auth';
	if (status === 429) {
		// RESOURCE_EXHAUSTED with a quota message is a quota problem; a bare 429 is
		// treated as overload (transient).
		return /quota|billing|exceeded your current/.test(lower) ? 'quota_or_auth' : 'overloaded';
	}
	if (status >= 500) return 'overloaded';
	return 'error';
}

/** One tiny generateContent call to one model. Never throws. */
export async function probeModel(apiKey: string, model: string, role: 'main' | 'backup', timeoutMs: number = PROBE_TIMEOUT_MS): Promise<ModelHealth> {
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const base = { model, role, httpStatus: null as number | null, suggestedReplacement: null as string | null };
	try {
		const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				contents: [{ parts: [{ text: PROBE_PROMPT }] }],
				// Small cap, but not tiny: thinking models spend output tokens on
				// thoughts first, and a too-small cap would read as "no answer".
				generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 1024 },
			}),
			signal: controller.signal,
		});
		const latencyMs = Date.now() - started;
		if (res.status !== 200) {
			const bodyText = await res.text().catch(() => '');
			const detail = `HTTP ${res.status} ${brief(bodyText)}`.trim();
			return {
				...base,
				httpStatus: res.status,
				status: classifyHttpError(res.status, bodyText),
				latencyMs,
				detail,
				suggestedReplacement: findSuggestedReplacement(brief(bodyText), model),
			};
		}
		let data: any;
		try {
			data = await res.json();
		} catch {
			return { ...base, httpStatus: 200, status: 'unparseable', latencyMs: Date.now() - started, detail: '200 but body was not JSON' };
		}
		const text = extractResponseText(data);
		if (!text.trim()) {
			const finish = data?.candidates?.[0]?.finishReason ?? 'none';
			return { ...base, httpStatus: 200, status: 'unparseable', latencyMs, detail: `200 but no answer text (finishReason=${finish})` };
		}
		try {
			extractJson(text);
		} catch {
			return { ...base, httpStatus: 200, status: 'unparseable', latencyMs, detail: '200 but answer was not valid JSON' };
		}
		return { ...base, httpStatus: 200, status: 'ok', latencyMs, detail: 'ok' };
	} catch (e) {
		const latencyMs = Date.now() - started;
		if (controller.signal.aborted) {
			return { ...base, status: 'timeout', latencyMs, detail: `no reply within ${timeoutMs / 1000}s` };
		}
		return { ...base, status: 'error', latencyMs, detail: `request failed: ${String(e).slice(0, 120)}` };
	} finally {
		clearTimeout(timer);
	}
}

/** Probes every model in the chain (in parallel), single attempt each. Stores nothing. */
export async function probeAllModels(apiKey: string, models: string[] = MODELS): Promise<ModelHealth[]> {
	return Promise.all(models.map((m, i) => probeModel(apiKey, m, i === 0 ? 'main' : 'backup')));
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

interface NightlyOptions {
	/** Delay before the confirmation probe (tests pass 0). */
	confirmDelayMs?: number;
	/** Skip the backup-model regression sample (tests of the probe alone). */
	skipBackupSample?: boolean;
	now?: number;
}

export interface NightlyModelHealthResult {
	probes: ModelHealth[];
	alerted: string[]; // human-readable problems that were alerted
	backupSample: 'ok' | 'hard_failure' | 'soft_failure' | 'skipped';
}

/** True when a backup-sample failure list contains only "the model answered but
 * the answer was unusable" or permanent HTTP errors — not timeouts/overload. */
function isHardSampleFailure(failures: string[]): boolean {
	if (!failures.length) return false;
	return failures.every((f) => /not valid JSON|no answer text|body unreadable|HTTP 4(0[0-9]|1[0-9]|2[0-8]|[3-9][0-9])\b/.test(f));
}

/**
 * The nightly job (wired into scheduled() in index.ts, the 03:00 UTC cron).
 * Sends at most ONE model-health alert per night, through the alert budget.
 */
export async function runNightlyModelHealthCheck(env: Env, options: NightlyOptions = {}): Promise<NightlyModelHealthResult> {
	const kv = env.CALENDAR_SCOUT_KV;
	const first = await probeAllModels(env.GEMINI_API_KEY);

	// Confirm hard failures with a second probe a few seconds later, so a one-off
	// blip (e.g. a brief 403 during a Google incident) doesn't page Ian.
	let probes = first;
	if (first.some((p) => HARD_STATUSES.has(p.status))) {
		await sleep(options.confirmDelayMs ?? CONFIRM_DELAY_MS);
		probes = await Promise.all(first.map((p) => (HARD_STATUSES.has(p.status) ? probeModel(env.GEMINI_API_KEY, p.model, p.role) : Promise.resolve(p))));
	}

	const problems: string[] = [];
	for (const p of probes) {
		console.log(JSON.stringify({ type: 'model_health', source: 'nightly', model: p.model, role: p.role, status: p.status, latencyMs: p.latencyMs, detail: p.detail }));
		const softKey = SOFT_FAIL_KEY_PREFIX + p.model;
		if (p.status === 'ok' || HARD_STATUSES.has(p.status)) {
			await kv.delete(softKey);
		}
		if (p.status === 'retired') {
			const replacement = p.suggestedReplacement ? ` Google suggests ${p.suggestedReplacement}.` : '';
			problems.push(`Google retired ${p.model} (the ${p.role} model); Scout will fail over less reliably until it's updated.${replacement}\n   Google said: ${p.detail}`);
		} else if (p.status === 'quota_or_auth') {
			problems.push(`${p.model} (the ${p.role} model) is refusing Scout's key: quota or permission problem.\n   Google said: ${p.detail}`);
		} else if (p.status !== 'ok') {
			const nights = Number((await kv.get(softKey)) || '0') + 1;
			await kv.put(softKey, String(nights), { expirationTtl: 4 * 24 * 60 * 60 });
			if (nights >= SOFT_FAILURE_NIGHTS) {
				problems.push(`${p.model} (the ${p.role} model) has failed its health check ${nights} nights in a row (${p.status}).\n   Last result: ${p.detail}`);
			}
		}
	}

	// Backup model on a real saved sample. Only if the backup's probe looked alive
	// (a dead backup is already reported above).
	let backupSample: NightlyModelHealthResult['backupSample'] = 'skipped';
	const backup = probes.find((p) => p.role === 'backup');
	const sample = REGRESSION_CASES.find((c) => c.mediaParts.length === 0);
	if (!options.skipBackupSample && backup && backup.status === 'ok' && sample) {
		const res = await callGeminiVisionAI(env.GEMINI_API_KEY, sample.body || sample.subject, [], formatDateCleanly(new Date()), {
			forceModel: backup.model,
			source: 'nightly_model_health',
		});
		if (!res.error) {
			backupSample = 'ok';
		} else if (isHardSampleFailure(res.failures ?? [])) {
			backupSample = 'hard_failure';
			problems.push(`The backup model ${backup.model} answered the health ping but returned no usable result on the saved "${sample.label}" sample (twice).\n   Details: ${(res.failures ?? []).join('; ')}`);
		} else {
			backupSample = 'soft_failure';
			console.log(`nightly_model_health: backup sample soft failure (not alerting): ${(res.failures ?? []).join('; ')}`);
		}
	}

	const alerted: string[] = [];
	if (problems.length) {
		const allDown = probes.every((p) => p.status !== 'ok');
		const retired = probes.filter((p) => p.status === 'retired');
		const subject = allDown
			? `🚨 Calendar Scout: NO AI model is answering (Scout can't read emails)`
			: retired.length
				? `⚠️ Calendar Scout: Google retired ${retired.map((p) => p.model).join(' and ')}`
				: `⚠️ Calendar Scout: AI model health problem`;
		const statusLines = probes.map((p) => `  • ${p.model} (${p.role}): ${p.status}, ${p.latencyMs}ms`).join('\n');
		const body = `
Nightly model health check (this is not a user email).

${problems.map((p) => '❌ ' + p).join('\n\n')}

All models tonight:
${statusLines}

What to do:
1. Check https://ai.google.dev/gemini-api/docs/deprecations for the replacement.
2. Update MODELS in worker/src/gemini.ts, replay a real email via POST /admin/extract
   with "forceModel", then deploy.
3. GET /admin/model-health shows the live status of every model at any time.

Your Calendar Scout (nightly model health check)
`;
		const outcome = await sendAlert(env, 'model_health', { subject, body }, { now: options.now });
		if (outcome === 'sent' || outcome === 'coalesced' || outcome === 'over_budget') alerted.push(...problems);
	}

	return { probes, alerted, backupSample };
}
