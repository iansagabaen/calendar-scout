// Calendar Scout Worker — Cloudflare Email Routing handler.
//
// Replaces Code.js's startScoutProcess() + processSingleEmail(). Architecture change:
// Apps Script polled Gmail on a timer and pulled up to CONFIG.MAX_THREADS unread
// threads, processing one per run. Cloudflare Email Routing instead invokes this
// Worker's `email()` export once per inbound message, event-driven rather than
// polled — so the search/sort/loop/"one per run" logic collapses into simply
// handling the message we were handed. The MAX_THREADS/newest-first sort no longer
// applies (there's no batch to sort); the dedup check against PROCESSED_IDS is kept
// as a safety net against Cloudflare-side retries delivering the same message twice.

import PostalMime from 'postal-mime';
import type { MediaPart, ScoutEvent } from './types';
import { isAlreadyProcessed, markProcessed, getWelcomedList, addWelcomedUser, trackUsage } from './storage';
import { looksLikeEvent, callGeminiVisionAI } from './gemini';
import { formatDateCleanly, resolveEventTimes } from './calendar-utils';
import {
	buildReportEmail,
	buildFallbackEmail,
	buildErrorAlertEmail,
	buildCircuitBreakerAlertEmail,
	buildSenderThrottledAlertEmail,
	buildGmailPermissionDiagnosticEmail,
	type FallbackKind,
} from './email-templates';
import { sendEmail, CircuitBreakerTrippedError, ResendSendError, type SendEmailOptions } from './email-sender';
import { logExecution } from './debug-log';
import { capture, hashSenderEmail, isTestSender } from './analytics';
import { isPaused, isRecipientThrottled, isRecipientScoped } from './circuit-breaker';
import { sendAlert, preBodyFromHtml, errorAlertKey } from './alerts';
import { detectAutomatedMessage } from './loop-guard';
import { handleAdminRequest } from './admin';
import { runNightlyRegressionTest } from './regression-test';
import { runNightlyModelHealthCheck } from './model-health';
import {
	capConfigFromEnv,
	isCapEnabled,
	isReplyCapReached,
	replyBudget,
	warningThreshold,
	claimOncePerDay,
	getDailySendCount,
	buildDailyCapReachedAlert,
	buildDailyCapWarningAlert,
	DailySendCapError,
	DAILY_CAP_REJECT_REASON,
	type DailyCapConfig,
	type DailyCapTrigger,
} from './daily-send-cap';

// Alert thresholds, ported from Code.js processSingleEmail().
const SLOW_THRESHOLD_MS = 90_000; // 90 seconds
const SURVEY_AT_USE_COUNT = 5; // Trigger feedback survey at 5th use

function extractEmailAddress(fromStr: string): string {
	// Pulls jane@gmail.com out of "Jane Smith <jane@gmail.com>" or returns as-is.
	const match = fromStr.match(/<([^>]+)>/);
	return match ? match[1].trim() : fromStr.trim();
}

export default {
	async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
		const startTime = Date.now();

		// Circuit breaker: checked FIRST, before any other processing, per the
		// runaway-loop postmortem. If the system is paused (manually via /admin/pause,
		// or automatically by a tripped rate limit), bail out immediately — nothing
		// gets parsed, nothing gets sent, nothing gets marked processed.
		if (await isPaused(env.CALENDAR_SCOUT_KV)) {
			console.log('SYSTEM_PAUSED is set — skipping message, not processing.');
			return;
		}

		// Daily send cap (2026-12-01, daily-send-cap.ts): once today's reply budget is
		// used up, no reply could go out anyway (Resend Free allows 100 emails a day).
		// Rather than drop the message silently, reject it at the SMTP level so the
		// sender's own mail provider sends them a bounce notice with a friendly reason.
		// That bounce comes from their provider, not from Resend, so it uses none of
		// Scout's quota. Nothing is parsed and Gemini is never called. Automated mail
		// (auto-replies, bounces, lists) is dropped quietly instead, so a reject can
		// never feed a bounce loop.
		const dailyCap = capConfigFromEnv(env);
		if (await isReplyCapReached(env.CALENDAR_SCOUT_KV, dailyCap)) {
			const automated = detectAutomatedMessage(message.headers, message.from, env.FROM_EMAIL);
			if (automated) {
				console.log(JSON.stringify({ type: 'daily_cap_automated_dropped', reason: automated }));
				return;
			}
			message.setReject(DAILY_CAP_REJECT_REASON);
			console.log(JSON.stringify({ type: 'daily_cap_rejected' }));
			ctx.waitUntil(onDailyCapReached(env, dailyCap, 'inbound_blocked'));
			return;
		}

		// Cloudflare provides a unique per-message identifier via the `Message-ID`
		// header when present; fall back to a composite of from+subject+size if a
		// sender omits it (rare, but seen from some legacy mailers).
		const rawHeaderMessageId = message.headers.get('message-id');
		const messageId = rawHeaderMessageId || `${message.from}:${message.headers.get('subject')}:${message.rawSize}`;

		if (await isAlreadyProcessed(env.CALENDAR_SCOUT_KV, messageId)) {
			console.log(`Duplicate delivery of ${messageId}, skipping.`);
			return;
		}
		await markProcessed(env.CALENDAR_SCOUT_KV, messageId);

		// Do the real work inside waitUntil so PostHog capture calls (fire-and-forget
		// HTTP requests) aren't cut off when the handler's main logic resolves.
		ctx.waitUntil(processEmail(message, env, messageId, startTime));
	},

	// Small admin surface for the circuit breaker: POST /admin/pause and
	// /admin/resume, protected by a shared secret (ADMIN_SECRET, set via
	// `wrangler secret put ADMIN_SECRET`). See admin.ts for the implementation —
	// kept separate from the email-processing logic above.
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		return handleAdminRequest(request, env);
	},

	// Cloudflare Cron Trigger entry point — schedule is code-defined in
	// wrangler.jsonc's `triggers.crons` (deliberately NOT a UI-configured
	// trigger; see regression-test.ts for why). Runs the nightly parsing
	// regression test against two fixed saved samples.
	async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		// Two independent nightly checks: the end-to-end parsing regression test (whole
		// fallback chain) and, since 2026-11-30, a per-model availability probe that
		// warns when Google retires the main OR backup model (model-health.ts).
		ctx.waitUntil(runNightlyRegressionTest(env));
		ctx.waitUntil(
			runNightlyModelHealthCheck(env).then(
				() => undefined,
				(e) => console.log('nightly model health check crashed: ' + String(e))
			)
		);
	},
} satisfies ExportedHandler<Env>;

async function processEmail(message: ForwardableEmailMessage, env: Env, messageId: string, startTime: number): Promise<void> {
	const senderEmail = extractEmailAddress(message.from);

	// Privacy-conscious identity for PostHog (2026-09-14, see
	// research/2026-09-14-sender-identity-instrumentation.md): the raw
	// sender email must never reach PostHog. `isTestSenderFlag` is checked
	// against the real address BEFORE hashing so it can answer "was this
	// someone other than me" as a plain boolean; `senderHash` is a salted,
	// one-way stand-in for `senderEmail` as PostHog's distinct_id so
	// repeat-vs-new funnels still work without storing the address itself.
	const isTestSenderFlag = isTestSender(senderEmail, env.TEST_SENDER_EMAILS || env.MY_EMAIL);
	const senderHash = await hashSenderEmail(senderEmail, env.SENDER_HASH_SALT);

	// Primary reply-loop guard (2026-11-30): never answer an automated message
	// (auto-replies, bounces, bulk/list mail, Scout's own address). See loop-guard.ts.
	const automatedReason = detectAutomatedMessage(message.headers, message.from, env.FROM_EMAIL);
	if (automatedReason) {
		console.log(JSON.stringify({ type: 'auto_reply_skipped', reason: automatedReason, senderHash }));
		await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_auto_reply_skipped', { reason: automatedReason, is_test_sender: isTestSenderFlag });
		return;
	}

	// A sender in a per-address cooldown gets no reply anyway, so don't spend an AI
	// call on them. Only THIS address is affected; everyone else carries on.
	if (await isRecipientThrottled(env.CALENDAR_SCOUT_KV, senderEmail)) {
		console.log(JSON.stringify({ type: 'sender_throttled_skip', senderHash, is_test_sender: isTestSenderFlag }));
		return;
	}

	await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_email_received', { messageId, is_test_sender: isTestSenderFlag });

	// 1. Parse the raw MIME message (Cloudflare hands us a raw stream, unlike Gmail's
	// pre-parsed message object). postal-mime gives us plain text body + attachments,
	// which is the equivalent of message.getPlainBody() / message.getAttachments().
	const rawArrayBuffer = await streamToArrayBuffer(message.raw, message.rawSize);
	const parsed = await PostalMime.parse(rawArrayBuffer);

	const emailSubject = parsed.subject || 'Your flyer'; // blank-subject fix, preserved
	const emailBody = (parsed.text || '').trim();
	const receivedDate = formatDateCleanly(parsed.date ? new Date(parsed.date) : new Date());

	// DISABLED: Media extraction (images/PDFs) has 0% success rate in manual testing.
	// Process text-only until feature is revived.
	// const mediaParts: MediaPart[] = [];
	// for (const att of parsed.attachments || []) {
	// 	const type = att.mimeType || '';
	// 	if (type.includes('image/') || type.includes('pdf')) {
	// 		mediaParts.push({
	// 			inline_data: {
	// 				mime_type: type,
	// 				data: arrayBufferToBase64(att.content as ArrayBuffer),
	// 			},
	// 		});
	// 	}
	// }
	const mediaParts: MediaPart[] = [];

	// 2. Check FTUX context.
	const welcomedList = await getWelcomedList(env.CALENDAR_SCOUT_KV);
	const isFirstTime = !welcomedList.includes(senderEmail) || (env.DEBUG_FTUX_EMAIL && senderEmail === env.DEBUG_FTUX_EMAIL);

	// 3. Pre-filter: skip obvious non-events before burning an API call.
	if (!looksLikeEvent(emailBody, emailSubject, mediaParts)) {
		console.log('Pre-filter: no event signals found, skipping AI call.');
		const processingTime = Date.now() - startTime;
		logExecution(senderEmail, 'FILTERED_OUT', 0, 'Pre-filter: no event signals', processingTime);
		await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_filtered_out_pre_ai', { processingTimeMs: processingTime, is_test_sender: isTestSenderFlag });

		// Detect Gmail permission issue: empty body but attachments present
		const hasAttachments = mediaParts.length > 0;
		const hasNoBody = emailBody.length === 0;

		if (hasNoBody && hasAttachments) {
			console.log('Gmail permission issue detected: empty body with attachments.');
			await sendGmailDiagnosticGuarded(env, senderEmail, emailSubject);
		} else {
			await sendFallbackGuarded(env, senderEmail, "I couldn't find any events or dates in that email.", isFirstTime, emailSubject);
		}
		return;
	}

	// 4. Call AI. Re-check the daily cap first: if it filled up while this message
	// was being parsed, no reply can go out, so don't pay for a Gemini call.
	const dailyCap = capConfigFromEnv(env);
	if (await isReplyCapReached(env.CALENDAR_SCOUT_KV, dailyCap)) {
		console.log(JSON.stringify({ type: 'daily_cap_skip_before_ai', senderHash }));
		await onDailyCapReached(env, dailyCap, 'reply_blocked');
		return;
	}
	const aiResponse = await callGeminiVisionAI(env.GEMINI_API_KEY, emailBody || emailSubject, mediaParts, receivedDate, {
		source: 'production',
	});

	// 5. Route response.
	try {
		if (aiResponse.events && aiResponse.events.length > 0) {
			// AM/PM safety net: for any event Gemini left with a bare time (no am/pm),
			// try the deterministic keyword rules against the email context. Any suffix
			// added here (or by Gemini) is surfaced in the report as "(inferred from
			// context)" — never applied silently. Times that still can't be resolved
			// stay bare and hit the existing ⚠️ ambiguous-time error.
			resolveEventTimes(aiResponse.events, { subject: emailSubject, body: emailBody });

			const usageCount = await trackUsage(env.CALENDAR_SCOUT_KV, senderEmail);
			const shouldIncludeFeedback = usageCount === SURVEY_AT_USE_COUNT;

			await sendReport(env, senderEmail, aiResponse.events, emailSubject, receivedDate, isFirstTime, aiResponse.summary, shouldIncludeFeedback);

			if (shouldIncludeFeedback) {
				await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_survey_triggered', { is_test_sender: isTestSenderFlag });
			}

			const processingTime = Date.now() - startTime;
			logExecution(senderEmail, 'SUCCESS', aiResponse.events.length, '', processingTime);
			await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_event_extraction_succeeded', {
				eventCount: aiResponse.events.length,
				processingTimeMs: processingTime,
				isFirstTime,
				is_test_sender: isTestSenderFlag,
			});

			// Alert if processing was slow.
			if (processingTime > SLOW_THRESHOLD_MS) {
				await sendErrorAlert(env, senderEmail, 'SLOW', '', processingTime);
			}

			if (isFirstTime) {
				await addWelcomedUser(env.CALENDAR_SCOUT_KV, senderEmail, welcomedList);
				await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_ftux_welcome_sent', { is_test_sender: isTestSenderFlag });
			}
		} else if (aiResponse.error) {
			// Extraction HARD-failed (every Gemini model errored) — this is not a
			// clean "no events in this email". Log + alert as an error so a systemic
			// break (e.g. a model deprecation, like the 2026-09-02 Covington failure)
			// can't hide behind a user-facing "couldn't process". User still gets the
			// (now informative) fallback message.
			const processingTime = Date.now() - startTime;
			logExecution(senderEmail, 'ERROR', 0, aiResponse.error, processingTime);
			await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_processing_error', {
				processingTimeMs: processingTime,
				error: aiResponse.error,
				is_test_sender: isTestSenderFlag,
			});
			await sendErrorAlert(env, senderEmail, 'ERROR', aiResponse.error, processingTime);
			// 'ai_error' = honest "I had trouble reading that one" wording, never "no
			// events found". First-time senders are deliberately NOT added to the
			// welcomed list here (only the success path above does that), so their
			// first successful report still carries the real welcome.
			await sendFallbackGuarded(env, senderEmail, aiResponse.summary, isFirstTime, emailSubject, 'ai_error');
		} else {
			const processingTime = Date.now() - startTime;
			logExecution(senderEmail, 'NO_EVENTS', 0, aiResponse.summary || 'No events found', processingTime);
			await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_no_events_found', {
				processingTimeMs: processingTime,
				summary: aiResponse.summary,
				is_test_sender: isTestSenderFlag,
			});
			await sendFallbackGuarded(env, senderEmail, aiResponse.summary, isFirstTime, emailSubject);
		}
	} catch (e: any) {
		if (e instanceof CircuitBreakerTrippedError) {
			// Already handled (breaker paused the system + alert fired) inside the
			// sendReport call below — nothing further to do here.
			console.log('Circuit breaker tripped while sending report: ' + e.message);
			return;
		}
		if (await handleDailyCapSendError(env, e)) return;
		const processingTime = Date.now() - startTime;
		const errMsg = e?.toString?.() || String(e);
		logExecution(senderEmail, 'ERROR', 0, errMsg, processingTime);
		await capture(env.POSTHOG_API_KEY, senderHash, 'calendar_scout_processing_error', { processingTimeMs: processingTime, error: errMsg, is_test_sender: isTestSenderFlag });
		await sendErrorAlert(env, senderEmail, 'ERROR', errMsg, processingTime);
		console.log('Send failed for ' + senderEmail + ': ' + errMsg);
	}
}

/**
 * Reacts to a blocked user-facing send. Per-address blocks affect only that address:
 * log + analytics (hashed, no address) + one coalesced alert to Ian. A global-cap trip
 * gets a clear, critical alert saying whether Scout resumes on its own. Alerts go
 * through alerts.ts (own budget), never through the user-facing breaker.
 */
async function handleBreakerTrip(env: Env, e: CircuitBreakerTrippedError): Promise<void> {
	const reason = e.reason;
	const at = new Date().toISOString();

	if (reason && isRecipientScoped(reason)) {
		const recipient = 'recipient' in reason ? reason.recipient : '';
		const recipientHash = await hashSenderEmail(recipient, env.SENDER_HASH_SALT);
		const isTest = isTestSender(recipient, env.TEST_SENDER_EMAILS || env.MY_EMAIL);
		console.log(JSON.stringify({ type: 'sender_throttled', kind: reason.kind, senderHash: recipientHash, is_test_sender: isTest }));
		if (reason.kind === 'RECIPIENT_THROTTLED') return; // already alerted when it tripped
		await capture(env.POSTHOG_API_KEY, recipientHash, 'calendar_scout_sender_throttled', {
			kind: reason.kind,
			count: 'count' in reason ? reason.count : undefined,
			is_test_sender: isTest,
		});
		const { subject, html } = buildSenderThrottledAlertEmail(e.reasonText, at);
		await sendAlert(env, 'sender_throttled', { subject, body: preBodyFromHtml(html) });
		return;
	}

	console.log('Circuit breaker tripped: ' + e.message);
	const escalated = reason?.kind === 'GLOBAL_RATE' && reason.escalated;
	await capture(env.POSTHOG_API_KEY, 'calendar-scout-system', 'calendar_scout_global_cap_tripped', {
		count: reason?.kind === 'GLOBAL_RATE' ? reason.count : undefined,
		escalated,
	});
	const { subject, html } = buildCircuitBreakerAlertEmail(e.reasonText, at, escalated);
	await sendAlert(env, escalated ? 'global_cap_escalated' : 'global_cap', { subject, body: preBodyFromHtml(html) }, { critical: true });
}

async function sendFallbackGuarded(
	env: Env,
	recipient: string,
	summary: string,
	isFirstTime: boolean,
	originalSubject?: string,
	kind: FallbackKind = 'no_events'
): Promise<void> {
	try {
		await sendFallback(env, recipient, summary, isFirstTime, originalSubject, kind);
	} catch (e: any) {
		if (e instanceof CircuitBreakerTrippedError) {
			await handleBreakerTrip(env, e);
			return;
		}
		if (await handleDailyCapSendError(env, e)) return;
		throw e;
	}
}

async function sendGmailDiagnosticGuarded(env: Env, recipient: string, originalSubject: string): Promise<void> {
	try {
		await sendGmailDiagnostic(env, recipient, originalSubject);
	} catch (e: any) {
		if (e instanceof CircuitBreakerTrippedError) {
			await handleBreakerTrip(env, e);
			return;
		}
		if (await handleDailyCapSendError(env, e)) return;
		throw e;
	}
}

async function sendReport(
	env: Env,
	recipient: string,
	events: ScoutEvent[],
	subject: string,
	receivedDate: string,
	isFirstTime: boolean,
	aiSummary: string,
	includeFeedback: boolean = false
): Promise<void> {
	const { subject: emailSubject, html } = buildReportEmail(events, subject, receivedDate, isFirstTime, aiSummary, includeFeedback);
	try {
		await sendUserReply(env, { to: recipient, subject: emailSubject, html, fromName: env.DISPLAY_NAME });
	} catch (e: any) {
		if (e instanceof CircuitBreakerTrippedError) {
			await handleBreakerTrip(env, e);
			return;
		}
		if (await handleDailyCapSendError(env, e)) return;
		throw e;
	}
}

async function sendFallback(
	env: Env,
	recipient: string,
	summary: string,
	isFirstTime: boolean,
	originalSubject: string | undefined,
	kind: FallbackKind
): Promise<void> {
	const { subject, html } = buildFallbackEmail(summary, isFirstTime, originalSubject, kind);
	await sendUserReply(env, { to: recipient, subject, html, fromName: env.DISPLAY_NAME });
}

async function sendGmailDiagnostic(env: Env, recipient: string, originalSubject: string): Promise<void> {
	const { subject, html } = buildGmailPermissionDiagnosticEmail(originalSubject);
	await sendUserReply(env, { to: recipient, subject, html, fromName: env.DISPLAY_NAME });
}


/**
 * Every reply to a sender goes through here: the circuit breaker + daily cap
 * (sendEmail), then the daily-cap follow-ups — one early warning at ~75% of the
 * day's reply budget, and one "limit reached" alert when the budget is used up.
 */
async function sendUserReply(env: Env, opts: SendEmailOptions): Promise<void> {
	const dailyCap = capConfigFromEnv(env);
	const count = await sendEmail(env.CALENDAR_SCOUT_KV, env.RESEND_API_KEY, env.FROM_EMAIL, opts, dailyCap);
	await afterReplySent(env, dailyCap, count);
}

async function afterReplySent(env: Env, dailyCap: DailyCapConfig, count: number): Promise<void> {
	if (!isCapEnabled(dailyCap)) return;
	if (count >= replyBudget(dailyCap)) {
		await onDailyCapReached(env, dailyCap, 'reply_budget_used', count);
		return;
	}
	if (count >= warningThreshold(dailyCap) && (await claimOncePerDay(env.CALENDAR_SCOUT_KV, 'warning'))) {
		console.log(JSON.stringify({ type: 'daily_send_cap_warning', count, replyBudget: replyBudget(dailyCap) }));
		await sendAlert(env, 'daily_send_cap_warning', buildDailyCapWarningAlert(dailyCap, count));
	}
}

/**
 * The day's reply budget is used up (or Resend refused with its quota error). Fires
 * the PostHog event and the alert to Ian once per UTC day (the Resend-refusal case
 * has its own once-per-day latch). The alert is `critical` so it skips the hourly
 * alert ceiling, and it may use the DAILY_ALERT_RESERVE that replies can't touch. When
 * Resend itself is refusing, the alert can't be emailed at all; the log line, the
 * PostHog event and GET /admin/status still show it.
 */
async function onDailyCapReached(env: Env, dailyCap: DailyCapConfig, trigger: DailyCapTrigger, knownCount?: number): Promise<void> {
	try {
		const kv = env.CALENDAR_SCOUT_KV;
		if (!(await claimOncePerDay(kv, trigger === 'resend_quota' ? 'resend_quota' : 'cap_reached'))) return;
		const count = knownCount ?? (await getDailySendCount(kv));
		console.log(JSON.stringify({ type: 'daily_send_cap_tripped', trigger, count, limit: dailyCap.limit, replyBudget: replyBudget(dailyCap) }));
		await capture(env.POSTHOG_API_KEY, 'calendar-scout-system', 'calendar_scout_daily_send_cap_tripped', {
			trigger,
			count,
			limit: dailyCap.limit,
			reply_budget: replyBudget(dailyCap),
			alert_reserve: dailyCap.alertReserve,
		});
		await sendAlert(env, trigger === 'resend_quota' ? 'daily_send_cap_resend' : 'daily_send_cap', buildDailyCapReachedAlert(dailyCap, count, trigger), {
			critical: true,
		});
	} catch (e) {
		console.log('daily cap follow-up failed: ' + String(e));
	}
}

/**
 * Handles a send that the daily cap stopped (DailySendCapError) or that Resend
 * refused with its quota error. Returns true when handled (the caller stops quietly;
 * this was already logged + alerted), false for any other error.
 */
async function handleDailyCapSendError(env: Env, e: unknown): Promise<boolean> {
	const dailyCap = capConfigFromEnv(env);
	if (e instanceof DailySendCapError) {
		console.log(JSON.stringify({ type: 'daily_cap_reply_blocked', count: e.count, limit: e.limit }));
		await onDailyCapReached(env, dailyCap, 'reply_blocked');
		return true;
	}
	if (e instanceof ResendSendError && e.quotaExceeded) {
		// email-sender.ts has already set today's counter to the limit.
		console.log(JSON.stringify({ type: 'resend_quota_refused', status: e.status }));
		await onDailyCapReached(env, dailyCap, 'resend_quota');
		return true;
	}
	return false;
}

/**
 * Error/slow alert to Ian. Since 2026-11-30 this goes through the alert budget
 * (alerts.ts): it can no longer count toward, or trip, the user-facing breaker, and
 * repeats of the same kind are coalesced (the next one carries a held-back count).
 */
async function sendErrorAlert(env: Env, senderEmail: string, status: 'ERROR' | 'SLOW', errorMsg: string, processingTimeMs: number): Promise<void> {
	// Replaces the Google Sheet link with the Cloudflare dashboard's Worker Logs view.
	const debugDashboardLink = `https://dash.cloudflare.com/?to=/:account/workers/services/view/calendar-scout-worker/production/observability/logs`;
	const { subject, html } = buildErrorAlertEmail(status, senderEmail, errorMsg, processingTimeMs, debugDashboardLink);
	await sendAlert(env, errorAlertKey(status, errorMsg), { subject, body: preBodyFromHtml(html) });
}

async function streamToArrayBuffer(stream: ReadableStream<Uint8Array>, size: number): Promise<ArrayBuffer> {
	const reader = stream.getReader();
	const result = new Uint8Array(size);
	let offset = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		result.set(value, offset);
		offset += value.length;
	}
	return result.buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = '';
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return btoa(binary);
}
