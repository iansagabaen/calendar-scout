// Daily outgoing-email cap — added 2026-12-01 before the friends launch
// (research/2026-12-01-daily-send-cap.md).
//
// Why: Resend's Free plan allows 100 emails per UTC day (and 3,000 per month), and it
// counts EVERY email Scout sends: replies to people AND alerts to Ian. The circuit
// breaker's global cap (circuit-breaker.ts) is 100 replies per HOUR, so on a busy
// launch day Resend's daily limit would be hit first. After that Resend refuses every
// send, so friends would get no reply at all, silently, and Ian would get no alert
// either (alerts go through Resend too).
//
// What this does:
//   - Counts every successful Resend send per UTC day in KV (key DAILY_SENDS:<date>,
//     2-day TTL, so old days clean themselves up and midnight UTC starts a new key).
//     Counts SUCCESSFUL sends only: a failed send didn't use Resend quota.
//   - User replies may use the first (DAILY_SEND_LIMIT - DAILY_ALERT_RESERVE) sends of
//     the day (90 by default). Alerts to Ian may use the whole DAILY_SEND_LIMIT (100),
//     so the last 10 are always kept for telling Ian what's going on.
//   - If Resend itself answers 429 daily/monthly quota exceeded, the day's counter is
//     set to the limit so Scout stops trying until the next UTC day.
//
// Settings (wrangler.jsonc "vars"):
//   DAILY_SEND_LIMIT     default 100 (Resend Free). 0 = off (no daily cap at all),
//                        e.g. after upgrading to Resend Pro.
//   DAILY_ALERT_RESERVE  default 10. How many of the day's sends are kept for alerts.
//
// Like the rest of the KV-based safety code, the counter is best-effort under KV's
// eventual consistency: two sends in the same instant from different locations can
// both read the same count. The alert reserve and the Resend-429 backstop cover that.

const DAILY_SENDS_PREFIX = 'DAILY_SENDS:';
const DAILY_FLAG_PREFIX = 'DAILY_SEND_FLAG:';
/** Two days, so a key outlives its own UTC day and then disappears on its own. */
export const DAILY_KEY_TTL_SECONDS = 2 * 24 * 60 * 60;

export const DEFAULT_DAILY_SEND_LIMIT = 100;
export const DEFAULT_DAILY_ALERT_RESERVE = 10;
/** Early-warning alert at this share of the reply budget (75% of 90 = 68 replies). */
export const DAILY_WARNING_FRACTION = 0.75;

/** The plain, friendly reason a sender sees in the bounce notice while replies are paused. */
export const DAILY_CAP_REJECT_REASON = 'Calendar Scout has reached its limit for today. Please forward this again tomorrow.';

export type SendKind = 'reply' | 'alert';

export interface DailyCapConfig {
	/** Total Resend sends allowed per UTC day. 0 = cap turned off. */
	limit: number;
	/** How many of those are kept for alerts to Ian. */
	alertReserve: number;
}

export const DEFAULT_DAILY_CAP_CONFIG: DailyCapConfig = { limit: DEFAULT_DAILY_SEND_LIMIT, alertReserve: DEFAULT_DAILY_ALERT_RESERVE };

function parseNonNegativeInt(value: unknown, fallback: number): number {
	if (value === undefined || value === null || value === '') return fallback;
	const n = typeof value === 'number' ? value : parseInt(String(value), 10);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Reads DAILY_SEND_LIMIT / DAILY_ALERT_RESERVE from env, falling back to the Resend Free defaults. */
export function capConfigFromEnv(env: object): DailyCapConfig {
	const vars = env as { DAILY_SEND_LIMIT?: unknown; DAILY_ALERT_RESERVE?: unknown };
	return {
		limit: parseNonNegativeInt(vars.DAILY_SEND_LIMIT, DEFAULT_DAILY_SEND_LIMIT),
		alertReserve: parseNonNegativeInt(vars.DAILY_ALERT_RESERVE, DEFAULT_DAILY_ALERT_RESERVE),
	};
}

export function isCapEnabled(cfg: DailyCapConfig): boolean {
	return cfg.limit > 0;
}

/** How many user replies may go out per day (limit minus the alert reserve). Infinity when the cap is off. */
export function replyBudget(cfg: DailyCapConfig): number {
	if (!isCapEnabled(cfg)) return Infinity;
	return Math.max(0, cfg.limit - cfg.alertReserve);
}

/** The reply count at which the one early-warning alert goes out. */
export function warningThreshold(cfg: DailyCapConfig): number {
	const budget = replyBudget(cfg);
	return Number.isFinite(budget) ? Math.max(1, Math.ceil(budget * DAILY_WARNING_FRACTION)) : Infinity;
}

/** The ceiling for one kind of send: replies stop at the reply budget, alerts at the full limit. */
export function limitFor(kind: SendKind, cfg: DailyCapConfig): number {
	if (!isCapEnabled(cfg)) return Infinity;
	return kind === 'alert' ? cfg.limit : replyBudget(cfg);
}

/** "2026-12-01" for the UTC day containing `now`. */
export function utcDate(now: number = Date.now()): string {
	return new Date(now).toISOString().slice(0, 10);
}

export function dailySendKey(now: number = Date.now()): string {
	return DAILY_SENDS_PREFIX + utcDate(now);
}

/** When the current UTC day ends (= when the counter resets). */
export function nextUtcMidnight(now: number = Date.now()): string {
	const d = new Date(now);
	return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

export async function getDailySendCount(kv: KVNamespace, now: number = Date.now()): Promise<number> {
	const raw = await kv.get(dailySendKey(now));
	const n = raw ? parseInt(raw, 10) : 0;
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Adds one successful send to today's count and returns the new count. */
export async function recordDailySend(kv: KVNamespace, now: number = Date.now()): Promise<number> {
	const next = (await getDailySendCount(kv, now)) + 1;
	await kv.put(dailySendKey(now), String(next), { expirationTtl: DAILY_KEY_TTL_SECONDS });
	return next;
}

export interface DailyAllowance {
	allowed: boolean;
	count: number;
	/** The ceiling that applies to this kind of send (Infinity when the cap is off). */
	limit: number;
}

/** May a send of this kind go out right now? (One KV read; doesn't record anything.) */
export async function checkDailyAllowance(kv: KVNamespace, cfg: DailyCapConfig, kind: SendKind, now: number = Date.now()): Promise<DailyAllowance> {
	const limit = limitFor(kind, cfg);
	if (!Number.isFinite(limit)) return { allowed: true, count: await getDailySendCount(kv, now), limit };
	const count = await getDailySendCount(kv, now);
	return { allowed: count < limit, count, limit };
}

/** True when user replies are paused for the rest of this UTC day. */
export async function isReplyCapReached(kv: KVNamespace, cfg: DailyCapConfig, now: number = Date.now()): Promise<boolean> {
	return !(await checkDailyAllowance(kv, cfg, 'reply', now)).allowed;
}

/**
 * Resend said "daily (or monthly) quota exceeded": treat today as full, so Scout stops
 * calling Resend (and Gemini) until the next UTC day. Never lowers the count.
 */
export async function markProviderQuotaReached(kv: KVNamespace, cfg: DailyCapConfig, now: number = Date.now()): Promise<void> {
	const current = await getDailySendCount(kv, now);
	const target = Math.max(current, cfg.limit > 0 ? cfg.limit : DEFAULT_DAILY_SEND_LIMIT);
	await kv.put(dailySendKey(now), String(target), { expirationTtl: DAILY_KEY_TTL_SECONDS });
	console.log(JSON.stringify({ type: 'resend_quota_exceeded', date: utcDate(now), countSetTo: target }));
}

/**
 * Once-per-UTC-day latch (for "alert Ian once"). Returns true the first time it's
 * claimed on a given day, false after that. Best-effort under KV consistency, erring
 * toward a duplicate alert rather than a missing one.
 */
export async function claimOncePerDay(kv: KVNamespace, flag: string, now: number = Date.now()): Promise<boolean> {
	const key = `${DAILY_FLAG_PREFIX}${flag}:${utcDate(now)}`;
	if (await kv.get(key)) return false;
	await kv.put(key, String(now), { expirationTtl: DAILY_KEY_TTL_SECONDS });
	return true;
}

/**
 * Is this a Resend refusal because the daily or monthly quota is used up?
 * Resend answers HTTP 429 with an error named `daily_quota_exceeded` or
 * `monthly_quota_exceeded`. A plain 429 `rate_limit_exceeded` (too many requests per
 * second) is NOT a quota error and must not stop Scout for the day.
 */
export function isResendQuotaError(status: number, bodyText: string): boolean {
	if (status !== 429) return false;
	const text = (bodyText || '').toLowerCase();
	if (text.includes('rate_limit_exceeded')) return false;
	return text.includes('quota');
}

export interface DailySendStatus {
	date: string;
	count: number;
	limit: number | null;
	alertReserve: number;
	replyBudget: number | null;
	warningAt: number | null;
	repliesPaused: boolean;
	resetsAt: string;
	enabled: boolean;
}

/** Today's counter in a JSON-friendly shape for the admin endpoints. */
export async function getDailySendStatus(kv: KVNamespace, cfg: DailyCapConfig, now: number = Date.now()): Promise<DailySendStatus> {
	const count = await getDailySendCount(kv, now);
	const enabled = isCapEnabled(cfg);
	const budget = replyBudget(cfg);
	return {
		date: utcDate(now),
		count,
		limit: enabled ? cfg.limit : null,
		alertReserve: cfg.alertReserve,
		replyBudget: enabled ? budget : null,
		warningAt: enabled ? warningThreshold(cfg) : null,
		repliesPaused: enabled && count >= budget,
		resetsAt: nextUtcMidnight(now),
		enabled,
	};
}

/** Thrown instead of sending when today's cap for this kind of send is used up. */
export class DailySendCapError extends Error {
	constructor(
		public readonly kind: SendKind,
		public readonly count: number,
		public readonly limit: number
	) {
		super(`Daily send cap reached: ${count} of ${limit} ${kind === 'alert' ? 'sends (alerts included)' : 'replies'} used today (UTC).`);
		this.name = 'DailySendCapError';
	}
}

// --- Alert wording ---------------------------------------------------------------

export type DailyCapTrigger = 'reply_budget_used' | 'inbound_blocked' | 'reply_blocked' | 'resend_quota';

export function buildDailyCapReachedAlert(cfg: DailyCapConfig, count: number, trigger: DailyCapTrigger): { subject: string; body: string } {
	const budget = replyBudget(cfg);
	const replies = Math.min(count, budget);
	const subject =
		trigger === 'resend_quota'
			? `Calendar Scout: Resend refused to send (daily email limit reached)`
			: `Calendar Scout: daily email limit reached (${replies} replies today)`;
	const what =
		trigger === 'resend_quota'
			? `Resend refused to send an email because the account's daily (or monthly) sending
quota is used up. Scout treats today as full and stops trying until midnight UTC.`
			: `Scout has sent ${replies} replies today, which is its daily reply budget
(DAILY_SEND_LIMIT ${cfg.limit} minus DAILY_ALERT_RESERVE ${cfg.alertReserve} kept for alerts like this one).`;
	const body = `
${what}

What happens now:
- Scout has paused replies until midnight UTC (4pm Pacific in winter, 5pm in summer).
- Anyone who forwards an email before then gets a bounce notice from their own email
  provider that says: "${DAILY_CAP_REJECT_REASON}"
- Scout doesn't read those emails or call Gemini for them, so nothing is charged.
- At midnight UTC a new day starts and replies resume on their own. You don't need
  to do anything, and POST /admin/resume doesn't change this.

Why: Resend's Free plan allows ${DEFAULT_DAILY_SEND_LIMIT} emails per day, counting replies AND alerts.
Without this cap, Resend would start refusing sends and people would get nothing back.

To remove the limit: upgrade Resend to Pro ($20/mo, no daily limit), then raise
DAILY_SEND_LIMIT in wrangler.jsonc (or set it to 0 to turn the cap off) and deploy.

Check today's count any time: GET /admin/status (with the admin secret).
`;
	return { subject, body };
}

export function buildDailyCapWarningAlert(cfg: DailyCapConfig, count: number): { subject: string; body: string } {
	const budget = replyBudget(cfg);
	const subject = `Calendar Scout: ${count} of ${budget} daily replies used`;
	const body = `
Heads-up: Scout has sent ${count} of its ${budget} replies for today (UTC day).

If it reaches ${budget}, Scout pauses replies until midnight UTC (4pm Pacific in winter,
5pm in summer), and people who forward an email get a bounce notice asking them to try
again tomorrow. Alerts to you still have ${cfg.alertReserve} sends kept in reserve.

Nothing to do unless you expect a lot more traffic today. If you do, upgrading Resend
to Pro ($20/mo) and raising DAILY_SEND_LIMIT removes the daily limit.

You'll get this warning at most once per day.
`;
	return { subject, body };
}
