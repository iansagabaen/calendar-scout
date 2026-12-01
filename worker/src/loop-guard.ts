// Primary reply-loop guard: never answer an automated message.
//
// Added 2026-11-30 (research/2026-11-30-pre-launch-safety-fixes.md). The July 2026
// runaway loop was Scout and an auto-responder answering each other once a minute.
// Before this, nothing in the Worker looked at the standard "this is automated"
// headers at all; the only protection was the rate-based circuit breaker, which by
// design lets a few replies through before it notices. Auto-responders that follow
// RFC 3834 (and the common vendor equivalents) mark their mail, so checking the marks
// stops that kind of loop at zero replies. The circuit breaker remains as the
// backstop for responders that set none of these headers.
//
// Note: these are the message's TOP-LEVEL headers. A person's manual forward of a
// newsletter is a new message from that person and does not carry the newsletter's
// own Precedence/List headers, so normal forwards are unaffected. An automatic
// forwarding rule (Gmail/Outlook filter) CAN keep the original's headers; Scout
// doesn't promote auto-forwarding today, so skipping those is the safe default.

const SKIP_PRECEDENCE = new Set(['bulk', 'junk', 'list', 'auto_reply']);
const FALSE_VALUES = new Set(['no', 'false', '0', '']);
const BOUNCE_LOCAL_PARTS = new Set(['mailer-daemon', 'postmaster']);

function bareAddress(value: string | null | undefined): string {
	if (!value) return '';
	const m = value.match(/<([^>]*)>/);
	return (m ? m[1] : value).trim().toLowerCase();
}

/**
 * Returns a short machine-readable reason if this inbound message is automated and
 * must NOT get a reply, or null if it looks like a person. `envelopeFrom` is
 * Cloudflare's `message.from`; `ownAddress` is Scout's own sending address.
 */
export function detectAutomatedMessage(headers: Headers, envelopeFrom: string, ownAddress: string): string | null {
	const envelope = bareAddress(envelopeFrom);
	const headerFrom = bareAddress(headers.get('from'));
	const own = bareAddress(ownAddress);

	// RFC 3834 says auto-responses go out with an empty envelope sender ("<>"), and
	// bounces always do. Nothing to reply to, and replying is how loops start.
	if (!envelope || !envelope.includes('@')) return 'empty_envelope_sender';

	if (own && (envelope === own || headerFrom === own)) return 'from_scout_itself';

	const local = envelope.split('@')[0];
	if (BOUNCE_LOCAL_PARTS.has(local)) return 'bounce_sender';

	const autoSubmitted = headers.get('auto-submitted');
	if (autoSubmitted !== null) {
		const value = autoSubmitted.split(';')[0].trim().toLowerCase();
		if (value !== 'no') return 'auto_submitted';
	}

	for (const name of ['x-autoreply', 'x-autorespond']) {
		const v = headers.get(name);
		if (v !== null && !FALSE_VALUES.has(v.trim().toLowerCase())) return name.replace('x-', 'x_');
	}

	const precedence = headers.get('precedence');
	if (precedence !== null && SKIP_PRECEDENCE.has(precedence.trim().toLowerCase())) return 'precedence_' + precedence.trim().toLowerCase();

	const suppress = headers.get('x-auto-response-suppress');
	if (suppress !== null) {
		const v = suppress.trim().toLowerCase();
		if (v && v !== 'none') return 'x_auto_response_suppress';
	}

	return null;
}
