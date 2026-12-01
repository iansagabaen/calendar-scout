// Alerts to Ian — their own small budget, separate from the user-facing reply budget.
//
// Added 2026-11-30 before the friends launch (research/2026-11-30-pre-launch-safety-fixes.md).
// Before this, every alert email to Ian went through the same circuit breaker as user
// replies, so ~4 AI failures in 10 minutes (4 alerts to Ian's one address) tripped the
// same-recipient limit and paused Scout for EVERYONE. Now:
//
//   - Alerts never touch the user-facing breaker (they don't count toward, and can't
//     trip, any per-address or global reply limit).
//   - Repeats are coalesced per alert key: at most one email per key every
//     ALERT_COALESCE_MS. Repeats inside that window are counted, and the next alert of
//     that key says how many were held back and since when.
//   - A hard ceiling across ALL keys (ALERT_HOURLY_BUDGET per rolling hour) so even a
//     storm of DIFFERENT alert types can't flood Ian's inbox or burn the sending quota.
//     `critical` alerts (the global-cap trip) skip only this ceiling, never coalescing.
//
// State lives in KV (small JSON per key). Like the breaker, it is best-effort under
// KV's eventual consistency: two alerts in the same instant from different locations
// could both go out. That errs toward telling Ian, which is the right side to err on.

import { sendEmailBypassingBreaker } from './email-sender';
import { capConfigFromEnv, checkDailyAllowance } from './daily-send-cap';

const ALERT_STATE_PREFIX = 'ALERT_STATE:';
const ALERT_BUDGET_LOG_KEY = 'ALERT_BUDGET_LOG';

/** At most one alert email per key in this window. */
export const ALERT_COALESCE_MS = 30 * 60 * 1000; // 30 minutes
/** At most this many alert emails (all keys together) per rolling hour. */
export const ALERT_HOURLY_BUDGET = 10;
const ALERT_BUDGET_WINDOW_MS = 60 * 60 * 1000;

interface AlertState {
	lastSentAt: number;
	suppressed: number;
	firstSuppressedAt?: number;
}

export type AlertOutcome = 'sent' | 'coalesced' | 'over_budget' | 'daily_cap' | 'failed';

export interface AlertContent {
	subject: string;
	/** Plain text body (rendered in a <pre>, like the existing alert templates). */
	body: string;
}

export interface SendAlertOptions {
	/** Skip the cross-key hourly ceiling (still coalesced). For the global-cap trip. */
	critical?: boolean;
	/** Override the per-key coalescing window (e.g. a longer one for nightly checks). */
	coalesceMs?: number;
	/** Injectable clock for tests. */
	now?: number;
}

function heldBackNote(state: AlertState | null, coalesceMs: number): string {
	const minutes = Math.round(coalesceMs / 60000);
	const tail = `\n(Repeats of this alert are held back for ${minutes} minutes; the next one will say how many there were.)`;
	if (!state || state.suppressed <= 0) return tail;
	const since = state.firstSuppressedAt ? new Date(state.firstSuppressedAt).toISOString() : 'the last alert';
	return `\n➕ ${state.suppressed} more alert(s) of this kind were held back since ${since}.${tail}`;
}

/**
 * Sends an alert to Ian (env.MY_EMAIL) under the alert budget. `key` groups repeats
 * of the same kind of problem (e.g. "error:all_models_failed", "slow",
 * "sender_throttled"). Never throws: alerting must not break the email pipeline.
 */
export async function sendAlert(env: Env, key: string, content: AlertContent, options: SendAlertOptions = {}): Promise<AlertOutcome> {
	const kv = env.CALENDAR_SCOUT_KV;
	const now = options.now ?? Date.now();
	const coalesceMs = options.coalesceMs ?? ALERT_COALESCE_MS;
	const stateKey = ALERT_STATE_PREFIX + key;

	try {
		const rawState = await kv.get(stateKey);
		let state: AlertState | null = null;
		try {
			state = rawState ? (JSON.parse(rawState) as AlertState) : null;
		} catch {
			state = null;
		}
		const stateTtl = Math.ceil(Math.max(coalesceMs, ALERT_COALESCE_MS) / 1000) * 4;

		const holdBack = async (outcome: AlertOutcome): Promise<AlertOutcome> => {
			const next: AlertState = {
				lastSentAt: state?.lastSentAt ?? 0,
				suppressed: (state?.suppressed ?? 0) + 1,
				firstSuppressedAt: state?.firstSuppressedAt ?? now,
			};
			await kv.put(stateKey, JSON.stringify(next), { expirationTtl: stateTtl });
			console.log(JSON.stringify({ type: 'alert_held_back', key, outcome, suppressed: next.suppressed }));
			return outcome;
		};

		// Per-key coalescing.
		if (state && state.lastSentAt && now - state.lastSentAt < coalesceMs) {
			return await holdBack('coalesced');
		}

		// Cross-key hourly ceiling.
		const budgetRaw = await kv.get(ALERT_BUDGET_LOG_KEY);
		let budgetLog: number[] = [];
		try {
			budgetLog = budgetRaw ? (JSON.parse(budgetRaw) as number[]) : [];
		} catch {
			budgetLog = [];
		}
		budgetLog = budgetLog.filter((t) => typeof t === 'number' && t > now - ALERT_BUDGET_WINDOW_MS);
		if (!options.critical && budgetLog.length >= ALERT_HOURLY_BUDGET) {
			return await holdBack('over_budget');
		}

		// Daily send cap (daily-send-cap.ts): alerts may use the whole DAILY_SEND_LIMIT,
		// including the reserve replies can't touch, but not more. Held back (and
		// counted for the next alert) rather than sent into a Resend refusal.
		const dailyCap = capConfigFromEnv(env);
		if (!(await checkDailyAllowance(kv, dailyCap, 'alert', now)).allowed) {
			return await holdBack('daily_cap');
		}

		const body = content.body + heldBackNote(state, coalesceMs);
		const html = `<pre style="font-family: monospace; white-space: pre-wrap;">${body}</pre>`;

		// Record before sending, so a slow send racing a second alert still coalesces.
		budgetLog.push(now);
		await Promise.all([
			kv.put(stateKey, JSON.stringify({ lastSentAt: now, suppressed: 0 } satisfies AlertState), { expirationTtl: stateTtl }),
			kv.put(ALERT_BUDGET_LOG_KEY, JSON.stringify(budgetLog), { expirationTtl: 2 * 60 * 60 }),
		]);

		await sendEmailBypassingBreaker(env.RESEND_API_KEY, env.FROM_EMAIL, { to: env.MY_EMAIL, subject: content.subject, html }, { kv, cfg: dailyCap });
		return 'sent';
	} catch (e) {
		console.log(`Alert "${key}" failed to send: ${String(e)}`);
		return 'failed';
	}
}

/** Pulls the plain text out of a `<pre>`-wrapped alert template so it can go through sendAlert. */
export function preBodyFromHtml(html: string): string {
	const m = html.match(/<pre[^>]*>([\s\S]*)<\/pre>/);
	return m ? m[1] : html;
}

/** Coalescing key for a processing error/slow alert: one email per kind of problem per window. */
export function errorAlertKey(status: 'ERROR' | 'SLOW', errorMsg: string): string {
	if (status === 'SLOW') return 'slow';
	if (errorMsg.startsWith('all Gemini models failed')) return 'error:all_models_failed';
	if (errorMsg.includes('Resend send failed')) return 'error:send_failed';
	return 'error:other';
}
