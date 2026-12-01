// Ported from Code.js — SIGNATURE, FOOTER_HTML, wrapEmail(), sendReport()'s HTML body,
// sendFallbackEmail()'s HTML body, and the survey email body. All copy and markup
// preserved exactly, including the current live fixes: the blank-subject "Your flyer"
// fallback (handled by the caller, see index.ts emailSubject logic) and the
// "photo of a flyer on a community bulletin board" bullet in the FTUX no-events email.

import type { ScoutEvent } from './types';
import { createCalendarUrl, eventDateIsPlaceholder, formatDateWithDay } from './calendar-utils';

export const SIGNATURE = '<p>your calendar scout</p>';

/**
 * Generates a short summary line of found events.
 * Format: "Found N events about [event1], [event2], [event3], and more"
 */
function generateEventSummaryLine(events: ScoutEvent[]): string {
	if (!events || events.length === 0) {
		return 'Found 0 events';
	}

	const eventCount = events.length;
	const eventNames = events
		.slice(0, 3)
		.map((e) => e.Title || 'Untitled')
		.join(', ');

	if (eventCount <= 3) {
		return `Found ${eventCount} event${eventCount === 1 ? '' : 's'} about ${eventNames}`;
	}

	return `Found ${eventCount} events about ${eventNames}, and more`;
}

export const FOOTER_HTML = `
  <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
  <div style="font-size: 13px; color: #888;">
    <p><strong>About the scout</strong><br>
    I am an experimental tool built to help you easily find and add events to your calendar. I am not always perfect, so please check my work.
    <a href="https://forms.gle/687QErQW5soF9mCu8">Report an Error</a> |
    <a href="https://buymeacoffee.com/lionsaga">Buy me a coffee</a></p>
    <p><strong>Privacy</strong><br>
    I process your text, find your dates, and don't store your data.
    <a href="https://sendtoschedule.com/">sendtoschedule.com</a></p>
  </div>
`;

export function wrapEmail(bodyText: string): string {
	return `<div style="font-family: Georgia, serif; color: #333; max-width: 600px; margin: auto; line-height: 1.6;">${bodyText}${SIGNATURE}${FOOTER_HTML}</div>`;
}

export const FEEDBACK_SECTION = `
  <div style="background-color: #F0F8F0; border-left: 4px solid #2E4A2E; padding: 16px; margin: 20px 0; border-radius: 4px; font-size: 14px; color: #333; line-height: 1.6;">
    <p style="margin: 0 0 8px 0;"><strong>Quick feedback?</strong></p>
    <p style="margin: 0 0 4px 0;">• Are you enjoying Scout?</p>
    <p style="margin: 0 0 4px 0;">• Have any dates been wrong?</p>
    <p style="margin: 0 0 0 0;">• Anything you'd like to see?</p>
    <p style="margin: 8px 0 0 0; font-size: 13px; color: #555;">Just reply to this email. I read every message. 🙏</p>
  </div>
`;

export function buildReportEmail(
	events: ScoutEvent[],
	subject: string,
	receivedDate: string,
	isFirstTime: boolean,
	aiSummary: string,
	includeFeedback: boolean = false
): { subject: string; html: string } {
	// Strip email prefixes (Fwd:, Re:, etc.)
	let cleanSubject = subject.replace(/^(Fwd:|Re:|FW:|RE:)\s*/i, '').trim();
	cleanSubject = cleanSubject.replace(/^(Fwd:|Re:|FW:|RE:)\s*/i, '').trim(); // Second pass for nested prefixes like "Fwd: Fwd:"

	const sortedEvents = [...events].sort((a, b) => {
		const da = new Date(String(a.Date).split(' - ')[0]).getTime();
		const db = new Date(String(b.Date).split(' - ')[0]).getTime();
		return (isNaN(da) ? Infinity : da) - (isNaN(db) ? Infinity : db);
	});

	// LEAD: Summary line at the very top
	const summaryLine = generateEventSummaryLine(sortedEvents);
	const summaryLineHtml = `<p style="font-size: 13px; color: #888; margin-bottom: 16px; line-height: 1.6;">${summaryLine}</p>`;

	// WELCOME BOX: Only if first time (moved after summary line)
	let welcomeBoxHtml = '';
	if (isFirstTime) {
		welcomeBoxHtml = `
    <div style="background-color: #F0F8F0; border-left: 4px solid #2E4A2E; padding: 16px; margin-bottom: 20px; border-radius: 4px; font-size: 14px; color: #333; line-height: 1.6;">
      <p style="margin: 0 0 12px 0;"><strong>Welcome to Calendar Scout! Here's how it works:</strong></p>
      <p style="margin: 0 0 8px 0;">✓ No account or sign-up needed. This is completely free.</p>
      <p style="margin: 0 0 8px 0;">✓ We read your email that you forwarded to us</p>
      <p style="margin: 0 0 8px 0;">✓ We found ${sortedEvents.length} events, one tap adds each to your calendar</p>
      <p style="margin: 0 0 16px 0;">✓ We immediately delete your email in our system</p>
      <p style="margin: 0 0 8px 0;"><strong>What we use:</strong> Event dates, times, locations</p>
      <p style="margin: 0 0 8px 0;"><strong>What we don't do:</strong> Store emails, train models, sell data</p>
      <p style="margin: 8px 0 0 0; font-size: 12px; color: #666;">Save us as a contact so you never have to type the address again: <a href="https://sendtoschedule.com/calendar-scout.vcf" style="color: #2E4A2E; text-decoration: underline;">add to contacts</a></p>
      <p style="margin: 4px 0 0 0; font-size: 12px; color: #666;">Learn more: <a href="https://sendtoschedule.com/" style="color: #2E4A2E; text-decoration: underline;">sendtoschedule.com</a></p>
    </div>`;
	}

	// EVENT DETAILS HEADER: "Your events from..."
	const eventDetailsHeader = `<h3 style="font-size: 16px; color: #2E4A2E; margin-bottom: 16px;">Your events from "${cleanSubject}":</h3>`;

	// EVENT CARDS
	let eventCards = '';

	sortedEvents.forEach((event) => {
		const calendarLinkOrError = createCalendarUrl(event, cleanSubject, receivedDate);
		const calendarLink = typeof calendarLinkOrError === 'string' ? calendarLinkOrError : null;
		const calendarError = typeof calendarLinkOrError === 'string' ? null : calendarLinkOrError.error;
		const formattedDate = formatDateWithDay(event.Date);
		// An am/pm suffix the sender did NOT write is always labelled, so it is never
		// silent. TimeInferred covers both paths (deterministic domain rules and
		// Gemini). The ⚠ note line is separate: it renders ONLY when there is a
		// TimeInferenceNote sentence worth showing — the deterministic rules set
		// none, so the ⚠ line effectively disappears for them, while a genuinely
		// borderline Gemini inference still surfaces its reason.
		const timeHasNote = !!(event.TimeInferenceNote && event.TimeInferenceNote.trim());
		const timeInferred = timeHasNote || event.TimeInferred === true;
		const timeStr = event.Time ? `· ${event.Time}${timeInferred ? ' (inferred from context)' : ''}` : '';
		const timeNoteStr = timeHasNote
			? `<div style="font-size:12px; color:#92600A; margin: 6px 0 4px;">⚠ ${event.TimeInferenceNote}</div>`
			: '';
		const locationStr = event.Location
			? `<div style="color:#8A9A8A; font-size:13px; margin-top:2px;"><span style="font-style:italic;">at</span> ${event.Location}</div>`
			: '';
		const descStr = event.Description
			? `<div style="font-size:13px; color:#555; margin: 8px 0 12px;">${event.Description}</div>`
			: `<div style="margin-bottom:12px;"></div>`;
		const isUncertain = event.DateConfidence === 'low';

		// Missing/unparseable date: createCalendarUrl() now falls back to today and
		// still returns a working link (calendarLink is a string). Show a gentle
		// amber notice instead of the old red "Could not parse date" blocker, and
		// keep the card's other ⚠ warnings. See
		// research/2026-09-10-unparseable-date-graceful-fallback.md.
		const datePlaceholder = !!calendarLink && eventDateIsPlaceholder(event);
		const placeholderNotice = datePlaceholder
			? `<div style="font-size:12px; color:#92600A; background-color:#FFFBF0; border-left: 3px solid #F5C542; padding: 6px 10px; margin: 6px 0 4px;">⚠ Date not found in the newsletter — the calendar link defaults to today; set the correct date before saving.</div>`
			: '';

		// If there's a genuine calendar error (the true blocker: nothing usable at
		// all, or a valid date with an un-inferrable ambiguous time), show it.
		const errorWarning = calendarError
			? `<div style="font-size:12px; color:#D84040; margin: 6px 0 4px;">⚠ Calendar date error: ${calendarError}</div>`
			: '';

		if (isUncertain) {
			const warningStr = event.DateNote
				? `<div style="font-size:12px; color:#92600A; margin: 6px 0 4px;">⚠ ${event.DateNote}</div>`
				: '';
			const contextStr = event.DateContext
				? `<div style="font-size:12px; color:#777; border-left: 3px solid #F5C542; padding-left: 10px; margin: 8px 0 12px; font-style: italic;">"${event.DateContext}"</div>`
				: `<div style="margin-bottom:12px;"></div>`;
			const uncertainLabel = datePlaceholder ? 'Add to Calendar (fix the date)' : 'Add to Calendar (review first)';
			const calendarButtonHtml = calendarLink
				? `<a href="${calendarLink}" style="display: block; background-color: #92600A; color: #ffffff; text-align: center; padding: 14px; text-decoration: none; border-radius: 12px; font-weight: bold;">${uncertainLabel}</a>`
				: `<div style="display: block; background-color: #999; color: #ffffff; text-align: center; padding: 14px; border-radius: 12px; font-weight: bold;">Cannot add (date error)</div>`;
			eventCards += `
        <div style="background-color: #FFFBF0; border: 1px solid #F5C542; border-radius: 16px; padding: 20px; margin-bottom: 16px;">
          <div style="font-weight: bold; font-size: 17px; color: #1a1a1a;">${event.Title}</div>
          <div style="color: #8A9A8A; font-size: 14px; margin-top: 4px;">${formattedDate} ${timeStr}</div>
          ${locationStr}
          ${timeNoteStr}
          ${warningStr}
          ${contextStr}
          ${placeholderNotice}
          ${errorWarning}
          ${descStr}
          ${calendarButtonHtml}
        </div>`;
		} else {
			const normalLabel = datePlaceholder ? 'Add to Calendar (fix the date)' : 'Add to Calendar';
			const calendarButtonHtml = calendarLink
				? `<a href="${calendarLink}" style="display: block; background-color: #2E4A2E; color: #ffffff; text-align: center; padding: 14px; text-decoration: none; border-radius: 12px; font-weight: bold;">${normalLabel}</a>`
				: `<div style="display: block; background-color: #999; color: #ffffff; text-align: center; padding: 14px; border-radius: 12px; font-weight: bold;">Cannot add (date error)</div>`;
			eventCards += `
        <div style="background-color: #ffffff; border: 1px solid #E0E7E0; border-radius: 16px; padding: 20px; margin-bottom: 16px;">
          <div style="font-weight: bold; font-size: 17px; color: #1a1a1a;">${event.Title}</div>
          <div style="color: #8A9A8A; font-size: 14px; margin-top: 4px;">${formattedDate} ${timeStr}</div>
          ${locationStr}
          ${timeNoteStr}
          ${placeholderNotice}
          ${errorWarning}
          ${descStr}
          ${calendarButtonHtml}
        </div>`;
		}
	});

	const feedbackSection = includeFeedback ? FEEDBACK_SECTION : '';

	// NEW ORDER: Summary → Welcome box → Event details → Event cards → Feedback
	const bodyContent = `
    ${summaryLineHtml}
    ${welcomeBoxHtml}
    ${eventDetailsHeader}
    ${eventCards}
    ${feedbackSection}`;

	return {
		subject: `Scout Report: "${cleanSubject}"`,
		html: wrapEmail(`<div style="background-color: #F3F7F3; padding: 24px; border-radius: 24px;">${bodyContent}</div>`),
	};
}

/**
 * Why a fallback (non-report) reply is being sent:
 *   - 'no_events': the email was read fine and genuinely had no events (or the
 *     pre-filter found no date/event words). "No events found" wording is right here.
 *   - 'ai_error': every AI model failed, so Scout never actually read the email.
 *     Must NOT say "no events found" — that's untrue and, for a first-time sender,
 *     a bad first impression (fixed 2026-11-30, pre-launch-safety-fixes.md).
 */
export type FallbackKind = 'no_events' | 'ai_error';

/** First-time sender + AI outage. Kept short, honest and in Scout's voice. */
export const FIRST_TIME_AI_ERROR_HTML = `
      <h2 style="font-size: 20px; color: #2E4A2E; margin-bottom: 16px;">Thanks for trying Calendar Scout!</h2>

      <p style="font-size: 15px; color: #333; margin-bottom: 16px;">
        I had trouble reading that one just now, so I couldn't pull out your dates this time. Nothing went wrong on your side.
      </p>

      <p style="font-size: 15px; color: #333; margin-bottom: 16px;">
        Please try forwarding it again in a little while. When it goes through, I'll send back the dates and times I find, each with a one-click add-to-calendar button.
      </p>
    `;

export function buildFallbackEmail(
	summary: string,
	isFirstTime: boolean,
	originalSubject?: string,
	kind: FallbackKind = 'no_events'
): { subject: string; html: string } {
	// Strip email prefixes (Fwd:, Re:, etc.)
	const cleanSubject = originalSubject ? originalSubject.replace(/^(Fwd:|Re:|FW:|RE:)\s*/i, '').trim().replace(/^(Fwd:|Re:|FW:|RE:)\s*/i, '').trim() : '';

	if (kind === 'ai_error') {
		// Never "No events found" on this path, for anyone. Repeat senders get the
		// honest retry message (gemini.ts's error summary); first-timers get a short
		// welcome-flavoured version of the same, WITHOUT the "I didn't find any events"
		// FTUX box. The caller also does not mark them welcomed, so their first
		// successful report still carries the real welcome.
		return {
			subject: cleanSubject ? `Calendar Scout: Couldn't read "${cleanSubject}" just now` : "Calendar Scout: Couldn't read that email just now",
			html: wrapEmail(isFirstTime ? FIRST_TIME_AI_ERROR_HTML : `<p>${summary}</p>`),
		};
	}

	let bodyContent = '';
	const responseSubject = cleanSubject
		? `Calendar Scout: Couldn't process "${cleanSubject}"`
		: 'Calendar Scout: No events found';

	if (isFirstTime) {
		bodyContent = `
      <h2 style="font-size: 20px; color: #2E4A2E; margin-bottom: 16px;">Welcome to Calendar Scout!</h2>

      <p style="font-size: 15px; color: #333; margin-bottom: 16px;">
        I didn't find any events in that first email, but that's okay. Let me explain what I do.
      </p>

      <div style="background-color: #F0F8F0; border-left: 4px solid #2E4A2E; padding: 16px; margin-bottom: 20px; border-radius: 4px; font-size: 14px; color: #333; line-height: 1.8;">
        <p style="margin: 0 0 12px 0;"><strong>How it works:</strong></p>
        <p style="margin: 0 0 8px 0;">You forward any email to me (newsletters, flyers, invitations, anything with dates).</p>
        <p style="margin: 0 0 8px 0;">I read it, find the dates and times, and send you a clean summary.</p>
        <p style="margin: 0 0 16px 0;">You click once to add events to your calendar.</p>

        <p style="margin: 12px 0 8px 0;"><strong>I work best with:</strong></p>
        <p style="margin: 0 0 4px 0;">• Long school newsletters with multiple dates</p>
        <p style="margin: 0 0 4px 0;">• Sports practice schedules and tournament brackets</p>
        <p style="margin: 0 0 8px 0;">• Birthday party invitations with times</p>
        <p style="margin: 0 0 8px 0;"><strong>Currently supports text-based emails.</strong> Image/PDF newsletter support coming soon.</p>

        <p style="margin: 12px 0 8px 0;"><strong>Your privacy is protected:</strong></p>
        <p style="margin: 0 0 4px 0;">✓ No account ever needed. Always free to use.</p>
        <p style="margin: 0 0 4px 0;">✓ We read your email that you forward to us</p>
        <p style="margin: 0 0 4px 0;">✓ We immediately delete it from our system</p>
        <p style="margin: 0 0 0 0;">✓ We never store, sell, or train models on your data</p>
      </div>

      <p style="font-size: 14px; color: #666; margin-bottom: 8px;">
        <strong>Ready to try?</strong> Forward a school newsletter or event flyer to me and I'll show you what I can do.
      </p>
      <p style="font-size: 12px; color: #999; margin-bottom: 4px;">
        Save us as a contact so you never have to type the address again: <a href="https://sendtoschedule.com/calendar-scout.vcf" style="color: #2E4A2E; text-decoration: underline;">add to contacts</a>
      </p>
      <p style="font-size: 12px; color: #999;">
        Learn more: <a href="https://sendtoschedule.com/" style="color: #2E4A2E; text-decoration: underline;">sendtoschedule.com</a>
      </p>
    `;
	} else {
		bodyContent = `<p>${summary}</p>`;
	}

	return {
		subject: responseSubject,
		html: wrapEmail(bodyContent),
	};
}

export function buildGmailPermissionDiagnosticEmail(originalSubject: string): { subject: string; html: string } {
	// Strip email prefixes (Fwd:, Re:, etc.)
	const cleanSubject = originalSubject.replace(/^(Fwd:|Re:|FW:|RE:)\s*/i, '').trim().replace(/^(Fwd:|Re:|FW:|RE:)\s*/i, '').trim();

	const bodyContent = `
    <h2 style="font-size: 18px; color: #D97706; margin-bottom: 16px;">⚠️ Gmail Security Blocked Your Attachment</h2>

    <p style="font-size: 14px; color: #333; margin-bottom: 16px;">
      I tried to process your email <strong>"${cleanSubject}"</strong>, but Gmail's security settings blocked my access to the attachment.
    </p>

    <div style="background-color: #FEF3C7; border-left: 4px solid #D97706; padding: 16px; margin-bottom: 20px; border-radius: 4px; font-size: 14px; color: #333; line-height: 1.6;">
      <p style="margin: 0 0 8px 0;"><strong>What's happening:</strong></p>
      <p style="margin: 0 0 8px 0;">
        Gmail limits access to Google Slides, Sheets, Docs, and some other embedded files for security reasons.
        This means I can't read the content inside them.
      </p>

      <p style="margin: 12px 0 8px 0;"><strong>What you can do:</strong></p>
      <p style="margin: 0 0 0 0;">
        Try forwarding the email <strong>without the attachment</strong>, or copy the event details to plain text and include that instead. For now, I work best with text-only emails.
      </p>
    </div>

    <p style="font-size: 13px; color: #666; margin-bottom: 16px;">
      We're working on a better solution for this. Check back at <a href="https://sendtoschedule.com/" style="color: #2E4A2E; text-decoration: underline;">sendtoschedule.com</a> for updates.
    </p>

    <p style="font-size: 12px; color: #999;">
      Questions? <a href="https://forms.gle/687QErQW5soF9mCu8" style="color: #2E4A2E; text-decoration: underline;">Send feedback</a>
    </p>
  `;

	return {
		subject: `Calendar Scout: Couldn't process "${cleanSubject}" (Gmail blocked attachment)`,
		html: wrapEmail(bodyContent),
	};
}

export function buildSurveyEmail(): { subject: string; html: string } {
	const surveyBody = `
    <h2 style="font-size: 18px; color: #2E4A2E; margin-bottom: 16px;">Quick question: How's Calendar Scout working for you?</h2>

    <p style="font-size: 14px; color: #333; margin-bottom: 12px;">
      I noticed you've used Scout 5 times now. I'd love your feedback so I can make it better.
    </p>

    <div style="background-color: #F0F8F0; border-left: 4px solid #2E4A2E; padding: 16px; margin: 16px 0; border-radius: 4px; font-size: 14px; color: #333; line-height: 1.6;">
      <p style="margin: 0 0 8px 0;"><strong>Just reply with:</strong></p>
      <p style="margin: 0 0 4px 0;">• Are you enjoying the Scout?</p>
      <p style="margin: 0 0 4px 0;">• Have any dates been wrong?</p>
      <p style="margin: 0 0 0 0;">• Anything you'd like to see?</p>
    </div>

    <p style="font-size: 14px; color: #333;">
      I read every reply. Thanks for using it! 🙏
    </p>
  `;

	return {
		subject: "How's Calendar Scout working?",
		html: wrapEmail(surveyBody),
	};
}

export function buildAutoReceiptEmail(): { subject: string; html: string } {
	return {
		subject: 'Calendar Scout: Got it!',
		html: wrapEmail(`<p>I'm scouting through your message right now and will send you a summary in just a moment.</p>`),
	};
}

/**
 * Global last-resort cap tripped (see circuit-breaker.ts). Says plainly whether Scout
 * will resume on its own or needs a manual resume.
 */
export function buildCircuitBreakerAlertEmail(reasonText: string, pausedAt: string, escalated = false): { subject: string; html: string } {
	const subject = escalated
		? `🛑 Calendar Scout: PAUSED until you resume it (global send cap tripped twice)`
		: `🛑 Calendar Scout: auto-paused for 1 hour (global send cap tripped)`;
	const body = `
Calendar Scout hit its global last-resort send cap. While paused, no replies go out
and inbound mail is skipped (senders get nothing back).

🛑 What happened: ${reasonText}
📅 Time: ${pausedAt}
${
	escalated
		? `
This is the second trip in 24 hours, so Scout will NOT resume on its own.
`
		: `
Scout resumes by itself in 1 hour. A second trip within 24 hours will keep it paused
until you resume it.
`
}
This cap exists for the runaway reply-loop kind of failure (July 2026: near-identical
emails once a minute for 25+ minutes). Per-address limits and auto-reply detection
normally stop a loop long before this, so a trip here means either a real traffic
spike or something new.

What to do:
1. Check the Cloudflare Workers Logs for the pattern (search "scout_execution",
   "sender_throttled", or recent Resend sends).
2. If it's a real spike (not a loop), resume now with:
   POST /admin/resume  (with the shared admin secret)

Your Calendar Scout (circuit breaker)
`;
	return { subject, html: `<pre style="font-family: monospace; white-space: pre-wrap;">${body}</pre>` };
}

/** One address was throttled (per-address limit). Everyone else is unaffected. */
export function buildSenderThrottledAlertEmail(reasonText: string, at: string): { subject: string; html: string } {
	const subject = `🚦 Calendar Scout: one sender throttled (everyone else unaffected)`;
	const body = `
Calendar Scout stopped replying to ONE address for a while. Nobody else is affected.

🚦 What happened: ${reasonText}
📅 Time: ${at}

Usually this is a reply loop with an auto-responder that didn't mark its mail as
automatic. Rarely it's a real person forwarding a lot at once.

What to do:
- Nothing, if it looks like a loop: the throttle lifts by itself after an hour.
- If it's a real person: POST /admin/resume (with the shared admin secret) clears all
  per-address throttles right away.

Your Calendar Scout (circuit breaker)
`;
	return { subject, html: `<pre style="font-family: monospace; white-space: pre-wrap;">${body}</pre>` };
}

export function buildManualPauseAlertEmail(pausedAt: string): { subject: string; html: string } {
	const subject = `⏸️ Calendar Scout: manually paused`;
	const body = `
Calendar Scout was just paused via the /admin/pause endpoint. No inbound mail will be
processed until it's resumed via POST /admin/resume.

📅 Time: ${pausedAt}

Your Calendar Scout
`;
	return { subject, html: `<pre style="font-family: monospace; white-space: pre-wrap;">${body}</pre>` };
}

/**
 * Alert for the nightly automated parsing regression test (see regression-test.ts).
 * Deliberately styled and subject-lined to be unmistakably an internal self-test,
 * not a real user's email failing — Ian should never have to open this to figure
 * out whether an actual person hit an error.
 */
export function buildRegressionTestAlertEmail(
	failures: { label: string; reason: string }[],
	debugDashboardLink: string
): { subject: string; html: string } {
	const subject = `🌙 Calendar Scout: nightly self-test FAILED (not a user email)`;
	const failureLines = failures.map((f) => `  • ${f.label}\n    → ${f.reason}`).join('\n\n');
	const body = `
This is Calendar Scout's nightly automated regression test, not a real user's
email failing. It runs ${new Date().toISOString().slice(0, 10)} against two fixed
saved sample inputs (one text-only, one image/PDF-only) to catch silent parsing
regressions before a real user hits them.

❌ ${failures.length} of the nightly test case(s) failed:

${failureLines}

What to do:
1. Check the Cloudflare Workers Logs (search "nightly_regression" or "scout_execution")
   for the full error / response.
2. Try the same sample manually if needed: see src/regression-samples.ts for the
   fixed inputs used.
3. This does NOT mean a real user was affected tonight. It means the underlying
   Gemini extraction pipeline may be broken and the NEXT real user could be.

🔍 Execution log: ${debugDashboardLink}

Your Calendar Scout (nightly regression test)
`;
	return { subject, html: `<pre style="font-family: monospace; white-space: pre-wrap;">${body}</pre>` };
}

export function buildErrorAlertEmail(
	status: 'ERROR' | 'SLOW',
	senderEmail: string,
	errorMsg: string,
	processingTimeMs: number,
	debugDashboardLink: string
): { subject: string; html: string } {
	let subject = '';
	let body = '';

	if (status === 'ERROR') {
		subject = `⚠️ Calendar Scout: Error processing email from ${senderEmail}`;
		body = `
Something went wrong while processing an email.

👤 User: ${senderEmail}
❌ Problem: ${errorMsg}
⏱️ Processing Time: ${processingTimeMs}ms (${(processingTimeMs / 1000).toFixed(1)}s)
📅 Time: ${new Date()}

What to do:
This usually happens if the AI service is temporarily down or slow. The email is safely stored upstream.
You can check the execution log to see the pattern of errors.

🔍 Execution log: ${debugDashboardLink}

Your Calendar Scout
`;
	} else {
		subject = `⏱️ Calendar Scout: Slow processing from ${senderEmail}`;
		body = `
An email took longer than expected to process.

👤 User: ${senderEmail}
⏱️ Processing Time: ${processingTimeMs}ms (${(processingTimeMs / 1000).toFixed(1)}s)
📅 Time: ${new Date()}

What to do:
This might indicate the AI service is under load. Monitor the next few emails. If this persists, check the execution log.

🔍 Execution log: ${debugDashboardLink}

Your Calendar Scout
`;
	}

	return { subject, html: `<pre style="font-family: monospace; white-space: pre-wrap;">${body}</pre>` };
}
