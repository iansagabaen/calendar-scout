// Circuit breaker for outbound email — added after the Apps Script version's runaway
// reply-loop incident (2026-07-17/18): a bug caused it to scan the whole personal inbox
// instead of a scoped address, which triggered an auto-reply loop with an external
// auto-responder (Namecheap support) — near-identical "no events found" emails sent
// once a minute for 25+ minutes (~29 pairs) before being caught by Ian noticing his
// inbox. Nothing in that system detected the runaway pattern automatically.
//
// The Cloudflare Worker architecturally can't have that EXACT bug (Email Routing only
// delivers mail addressed to the Worker's own dedicated address — there's no
// personal-inbox scanning to go wrong). But nothing architectural stops some OTHER
// runaway: Scout ping-ponging with an auto-responder, or a burst of forged senders.
// This module is the rate-based, defense-in-depth layer for that. The PRIMARY loop
// guard (since 2026-11-30) is loop-guard.ts, which refuses to reply to auto-replies
// at all; this module catches whatever slips past it (a responder that sets none of
// the standard headers).
//
// Redesigned 2026-11-30 before the friends launch (see
// research/2026-11-30-pre-launch-safety-fixes.md). The old design paused the WHOLE
// system when any one address got more than 3 emails in 10 minutes, and alerts to Ian
// counted toward that limit — so one keen friend, or ~4 AI failures in 10 minutes,
// stopped Scout for everyone until Ian manually resumed it. Now:
//
//   1. Per-address limits throttle ONLY that address (for THROTTLE_COOLDOWN_MS).
//      Every other sender keeps getting replies.
//        - short window: more than SAME_RECIPIENT_THRESHOLD replies in 10 minutes
//          (catches a fast loop like July's, one reply a minute)
//        - long window: more than RECIPIENT_DAILY_THRESHOLD replies in 24 hours
//          (catches a slow loop that never trips the short window)
//   2. Global last-resort cap: more than GLOBAL_THRESHOLD user-facing replies in an
//      hour pauses everything for GLOBAL_PAUSE_SECONDS, then resumes on its own. A
//      second trip within 24 hours escalates to the manual pause (needs /admin/resume),
//      so a sustained runaway can't keep cycling.
//   3. The manual SYSTEM_PAUSED flag (POST /admin/pause) — hard stop, checked first in
//      email(), cleared only by POST /admin/resume.
//
// Alerts to Ian do NOT go through this module any more; they have their own budget
// and coalescing in alerts.ts.

const SAME_RECIPIENT_LOG_PREFIX = 'RATE_LIMIT_RECIPIENT:';
const RECIPIENT_THROTTLE_PREFIX = 'THROTTLED_RECIPIENT:';
const GLOBAL_SEND_LOG_KEY = 'RATE_LIMIT_GLOBAL_SENDS';
const SYSTEM_PAUSED_KEY = 'SYSTEM_PAUSED';
const AUTO_PAUSED_KEY = 'AUTO_PAUSED_UNTIL';
const GLOBAL_TRIP_LOG_KEY = 'GLOBAL_CAP_TRIPS';

// Short per-address window: the (N+1)th reply to one address inside 10 minutes is
// blocked and that address is throttled. 8 lets a real person forward 4-6 emails in
// a quick burst (plus headroom for a couple of retries) and still stops a July-style
// one-a-minute loop after 8 replies instead of 29.
export const SAME_RECIPIENT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const SAME_RECIPIENT_THRESHOLD = 8;

// Long per-address window: catches a slow loop (e.g. a responder that answers every
// 2-5 minutes) that never fills the short window. 30 replies to one address in a day
// is far beyond any real use of Scout (people forward a few newsletters a week).
export const RECIPIENT_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RECIPIENT_DAILY_THRESHOLD = 30;

// How long a throttled address stays throttled after tripping a per-address limit.
export const THROTTLE_COOLDOWN_SECONDS = 60 * 60; // 1 hour

// Global last-resort cap on user-facing replies.
export const GLOBAL_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const GLOBAL_THRESHOLD = 100;
// Equal to the window, so when the auto-pause lifts the rolling log is empty again
// (nothing is sent while paused) and the system resumes with a clean budget.
export const GLOBAL_PAUSE_SECONDS = 60 * 60;
// A second global trip within this window escalates to the manual pause.
export const GLOBAL_ESCALATION_WINDOW_MS = 24 * 60 * 60 * 1000;

// KV TTL for the rolling-window logs — a little longer than the longest window so a
// straggler read right at the boundary doesn't miss entries; entries older than the
// window are filtered out in-memory regardless.
const RECIPIENT_LOG_TTL_SECONDS = 25 * 60 * 60;
const GLOBAL_LOG_TTL_SECONDS = 2 * 60 * 60;

export type TripReason =
	| { kind: 'SAME_RECIPIENT'; recipient: string; count: number }
	| { kind: 'RECIPIENT_DAILY'; recipient: string; count: number }
	| { kind: 'RECIPIENT_THROTTLED'; recipient: string } // already in cooldown — no new trip
	| { kind: 'GLOBAL_RATE'; count: number; escalated: boolean; resumesAt?: string }
	| { kind: 'MANUAL' };

export interface BreakerCheckResult {
	blocked: boolean;
	reason?: TripReason;
}

/** True for the per-address reasons (only that address is affected). */
export function isRecipientScoped(reason: TripReason): boolean {
	return reason.kind === 'SAME_RECIPIENT' || reason.kind === 'RECIPIENT_DAILY' || reason.kind === 'RECIPIENT_THROTTLED';
}

/**
 * Is the system currently paused (manually, or automatically by the global cap)?
 * Checked first thing in email() — a true here means "exit immediately."
 */
export async function isPaused(kv: KVNamespace): Promise<boolean> {
	const [manual, auto] = await Promise.all([kv.get(SYSTEM_PAUSED_KEY), kv.get(AUTO_PAUSED_KEY)]);
	return manual === 'true' || !!auto;
}

/**
 * Manual pause / resume (the /admin endpoints). Resume clears the manual flag AND any
 * global auto-pause, so one call always gets Scout answering again.
 */
export async function setPaused(kv: KVNamespace, paused: boolean): Promise<void> {
	if (paused) {
		await kv.put(SYSTEM_PAUSED_KEY, 'true');
	} else {
		await Promise.all([kv.delete(SYSTEM_PAUSED_KEY), kv.delete(AUTO_PAUSED_KEY)]);
	}
}

function recipientKey(recipient: string): string {
	return recipient.trim().toLowerCase();
}

/** Is this address in a per-address cooldown right now? (Cheap: one KV read.) */
export async function isRecipientThrottled(kv: KVNamespace, recipient: string): Promise<boolean> {
	return !!(await kv.get(RECIPIENT_THROTTLE_PREFIX + recipientKey(recipient)));
}

/** Clears every per-address throttle (used by /admin/resume). Returns how many. */
export async function clearRecipientThrottles(kv: KVNamespace): Promise<number> {
	let cleared = 0;
	let cursor: string | undefined;
	do {
		const page: any = await kv.list({ prefix: RECIPIENT_THROTTLE_PREFIX, cursor });
		for (const key of page.keys) {
			await kv.delete(key.name);
			cleared++;
		}
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);
	return cleared;
}

function pruneToWindow(timestamps: number[], windowMs: number, now: number): number[] {
	const cutoff = now - windowMs;
	return timestamps.filter((t) => t > cutoff);
}

function parseLog(raw: string | null): number[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'number') : [];
	} catch {
		return [];
	}
}

/**
 * Call BEFORE sending a user-facing email. Checks (in order) an existing per-address
 * cooldown, the per-address short and daily limits, and the global cap. Records the
 * send only when it is allowed, so a blocked attempt doesn't itself count.
 *
 * A per-address trip throttles only that address (sets its cooldown key). A global
 * trip auto-pauses the whole system for GLOBAL_PAUSE_SECONDS (or escalates to the
 * manual pause on a second trip within 24 hours). Either way the caller gets
 * blocked: true + the reason and is expected to log/alert (index.ts).
 *
 * `now` is injectable for tests.
 */
export async function checkAndRecordSend(kv: KVNamespace, recipient: string, now: number = Date.now()): Promise<BreakerCheckResult> {
	const addr = recipientKey(recipient);

	if (await isRecipientThrottled(kv, addr)) {
		return { blocked: true, reason: { kind: 'RECIPIENT_THROTTLED', recipient } };
	}

	// Per-address checks. One log holds the last 24h of sends to this address; the
	// short window is just the tail of it.
	const logKey = SAME_RECIPIENT_LOG_PREFIX + addr;
	const recipientLog = pruneToWindow(parseLog(await kv.get(logKey)), RECIPIENT_DAILY_WINDOW_MS, now);
	const shortCount = pruneToWindow(recipientLog, SAME_RECIPIENT_WINDOW_MS, now).length;

	if (shortCount + 1 > SAME_RECIPIENT_THRESHOLD) {
		await kv.put(RECIPIENT_THROTTLE_PREFIX + addr, String(now), { expirationTtl: THROTTLE_COOLDOWN_SECONDS });
		return { blocked: true, reason: { kind: 'SAME_RECIPIENT', recipient, count: shortCount + 1 } };
	}
	if (recipientLog.length + 1 > RECIPIENT_DAILY_THRESHOLD) {
		await kv.put(RECIPIENT_THROTTLE_PREFIX + addr, String(now), { expirationTtl: THROTTLE_COOLDOWN_SECONDS });
		return { blocked: true, reason: { kind: 'RECIPIENT_DAILY', recipient, count: recipientLog.length + 1 } };
	}

	// Global check.
	const globalLog = pruneToWindow(parseLog(await kv.get(GLOBAL_SEND_LOG_KEY)), GLOBAL_WINDOW_MS, now);
	if (globalLog.length + 1 > GLOBAL_THRESHOLD) {
		const trips = pruneToWindow(parseLog(await kv.get(GLOBAL_TRIP_LOG_KEY)), GLOBAL_ESCALATION_WINDOW_MS, now);
		const escalated = trips.length > 0;
		trips.push(now);
		await kv.put(GLOBAL_TRIP_LOG_KEY, JSON.stringify(trips), { expirationTtl: GLOBAL_ESCALATION_WINDOW_MS / 1000 + 3600 });
		if (escalated) {
			await setPaused(kv, true);
			return { blocked: true, reason: { kind: 'GLOBAL_RATE', count: globalLog.length + 1, escalated: true } };
		}
		const resumesAt = new Date(now + GLOBAL_PAUSE_SECONDS * 1000).toISOString();
		await kv.put(AUTO_PAUSED_KEY, resumesAt, { expirationTtl: GLOBAL_PAUSE_SECONDS });
		return { blocked: true, reason: { kind: 'GLOBAL_RATE', count: globalLog.length + 1, escalated: false, resumesAt } };
	}

	// Not blocked — record this send in both logs.
	recipientLog.push(now);
	globalLog.push(now);
	await Promise.all([
		kv.put(logKey, JSON.stringify(recipientLog), { expirationTtl: RECIPIENT_LOG_TTL_SECONDS }),
		kv.put(GLOBAL_SEND_LOG_KEY, JSON.stringify(globalLog), { expirationTtl: GLOBAL_LOG_TTL_SECONDS }),
	]);

	return { blocked: false };
}

export function describeTripReason(reason: TripReason): string {
	switch (reason.kind) {
		case 'SAME_RECIPIENT':
			return `Throttled ONE address (${reason.recipient}) for ${THROTTLE_COOLDOWN_SECONDS / 60} minutes: it would have received ${reason.count} replies within ${
				SAME_RECIPIENT_WINDOW_MS / 60000
			} minutes (limit ${SAME_RECIPIENT_THRESHOLD}), possible reply loop. Everyone else is still getting replies.`;
		case 'RECIPIENT_DAILY':
			return `Throttled ONE address (${reason.recipient}) for ${THROTTLE_COOLDOWN_SECONDS / 60} minutes: it would have received ${reason.count} replies within 24 hours (limit ${RECIPIENT_DAILY_THRESHOLD}), possible slow reply loop. Everyone else is still getting replies.`;
		case 'RECIPIENT_THROTTLED':
			return `Skipped a reply to ${reason.recipient}: that address is still in its ${THROTTLE_COOLDOWN_SECONDS / 60}-minute throttle.`;
		case 'GLOBAL_RATE':
			return reason.escalated
				? `PAUSED until you resume it: ${reason.count} replies within ${GLOBAL_WINDOW_MS / 60000} minutes (limit ${GLOBAL_THRESHOLD}) for the SECOND time in 24 hours, possible runaway send loop. Resume with POST /admin/resume.`
				: `Paused everything for ${GLOBAL_PAUSE_SECONDS / 60} minutes (resumes on its own at ${reason.resumesAt}): ${reason.count} replies within ${
						GLOBAL_WINDOW_MS / 60000
					} minutes (limit ${GLOBAL_THRESHOLD}), possible runaway send loop. A second trip within 24 hours will need a manual resume.`;
		case 'MANUAL':
			return 'Paused manually via the /admin/pause endpoint.';
	}
}
