// Replaces GmailApp.sendEmail(). Outbound-email architecture decision:
//
// MailChannels' free "Workers-only" relay (the historical default answer for this)
// required a domain-lockdown TXT record tied to a Cloudflare account relationship that
// MailChannels shut down to new senders in 2024 — it's not a live option for a domain
// being set up fresh in 2026. Rather than build against a dead-end, this uses Resend:
// a plain HTTPS API (fetch-friendly, no SMTP), a free tier (3,000 emails/mo, 100/day)
// that comfortably covers current Scout volume, and first-class "send from your own
// domain" support once sendtoschedule.com has SPF/DKIM records added (a DNS step,
// deliberately NOT done in this task per the no-DNS-changes boundary).
//
// Needs: RESEND_API_KEY secret (wrangler secret put RESEND_API_KEY) and a verified
// sending domain in the Resend dashboard — both are account-setup steps for Ian,
// listed in the final report's punch list.

import { checkAndRecordSend, describeTripReason, type TripReason } from './circuit-breaker';
import {
	checkDailyAllowance,
	recordDailySend,
	markProviderQuotaReached,
	isResendQuotaError,
	DailySendCapError,
	DEFAULT_DAILY_CAP_CONFIG,
	type DailyCapConfig,
	type SendKind,
} from './daily-send-cap';

export interface SendEmailOptions {
	to: string;
	subject: string;
	html: string;
	fromName?: string;
	replyTo?: string;
}

/**
 * Thrown when the circuit breaker blocks a send instead of letting it go out. Callers
 * that want to react to a trip (e.g. index.ts firing the alert email) can catch this
 * specifically rather than treating it as a generic send failure.
 */
export class CircuitBreakerTrippedError extends Error {
	constructor(
		public readonly reasonText: string,
		public readonly reason?: TripReason
	) {
		super(reasonText);
		this.name = 'CircuitBreakerTrippedError';
	}
}

async function postToResend(resendApiKey: string, fromEmail: string, opts: SendEmailOptions): Promise<void> {
	const fromHeader = opts.fromName ? `${opts.fromName} <${fromEmail}>` : fromEmail;

	const res = await fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${resendApiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			from: fromHeader,
			to: [opts.to],
			subject: opts.subject,
			html: opts.html,
			reply_to: opts.replyTo,
		}),
	});

	if (!res.ok) {
		const text = await res.text().catch(() => '');
		throw new ResendSendError(res.status, text);
	}
}

/**
 * A non-2xx answer from Resend. The message keeps the historical
 * "Resend send failed (<status>): <body>" wording (alerts.ts errorAlertKey matches on
 * it). `quotaExceeded` is true for Resend's 429 daily/monthly quota refusal.
 */
export class ResendSendError extends Error {
	public readonly quotaExceeded: boolean;
	constructor(
		public readonly status: number,
		public readonly bodyText: string
	) {
		super(`Resend send failed (${status}): ${bodyText}`);
		this.name = 'ResendSendError';
		this.quotaExceeded = isResendQuotaError(status, bodyText);
	}
}

/** Where the daily send counter lives and which limits apply (see daily-send-cap.ts). */
export interface DailyCapContext {
	kv: KVNamespace;
	cfg: DailyCapConfig;
}

/**
 * Sends through Resend under the daily cap: refuses (DailySendCapError) when today's
 * budget for this kind of send is used up, counts the send only when Resend accepts
 * it, and marks the day full if Resend answers with its quota error. Returns today's
 * count after this send.
 */
async function postCounted(cap: DailyCapContext, kind: SendKind, resendApiKey: string, fromEmail: string, opts: SendEmailOptions): Promise<number> {
	const allowance = await checkDailyAllowance(cap.kv, cap.cfg, kind);
	if (!allowance.allowed) throw new DailySendCapError(kind, allowance.count, allowance.limit);
	try {
		await postToResend(resendApiKey, fromEmail, opts);
	} catch (e) {
		if (e instanceof ResendSendError && e.quotaExceeded) {
			await markProviderQuotaReached(cap.kv, cap.cfg);
		}
		throw e;
	}
	return recordDailySend(cap.kv);
}

/**
 * User-facing send path — every reply to a sender (reports, fallbacks, the Gmail
 * diagnostic) goes through this, and therefore through the circuit breaker's
 * per-address and global rate checks. If a check trips, this throws
 * CircuitBreakerTrippedError (with the structured reason) instead of sending; the
 * breaker has already throttled that address or auto-paused as a side effect (see
 * circuit-breaker.ts).
 *
 * Also under the daily cap (daily-send-cap.ts, 2026-12-01): throws DailySendCapError
 * when today's reply budget is used up, and returns today's send count after a
 * successful send so the caller can fire the 75% warning / cap-reached alerts.
 *
 * Alerts to Ian do NOT use this (since 2026-11-30): they go through alerts.ts, which
 * has its own small budget and coalesces repeats, so a burst of failures can never
 * eat into, or pause, the user-facing reply budget.
 */
export async function sendEmail(
	kv: KVNamespace,
	resendApiKey: string,
	fromEmail: string,
	opts: SendEmailOptions,
	dailyCap: DailyCapConfig = DEFAULT_DAILY_CAP_CONFIG
): Promise<number> {
	// Daily cap first (2026-12-01): a reply that can't go out today shouldn't be
	// recorded in the breaker's rate logs either.
	const allowance = await checkDailyAllowance(kv, dailyCap, 'reply');
	if (!allowance.allowed) throw new DailySendCapError('reply', allowance.count, allowance.limit);
	const result = await checkAndRecordSend(kv, opts.to);
	if (result.blocked && result.reason) {
		throw new CircuitBreakerTrippedError(describeTripReason(result.reason), result.reason);
	}
	return postCounted({ kv, cfg: dailyCap }, 'reply', resendApiKey, fromEmail, opts);
}

/**
 * Send with no user-facing breaker check (daily cap still applies). Used only for mail to Ian: the alert
 * module (alerts.ts, which applies its own budget + coalescing) and the manual-pause
 * confirmation. Never call this for a reply to a sender.
 */
export async function sendEmailBypassingBreaker(resendApiKey: string, fromEmail: string, opts: SendEmailOptions, dailyCap: DailyCapContext): Promise<void> {
	// Still counted against (and limited by) the daily cap: alerts may use the whole
	// DAILY_SEND_LIMIT, including the DAILY_ALERT_RESERVE that replies can't touch.
	await postCounted(dailyCap, 'alert', resendApiKey, fromEmail, opts);
}
