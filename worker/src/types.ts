// Shared types for Calendar Scout Worker.
//
// The base `Env` interface (KV binding, SEND_EMAIL binding, and the plain-text vars
// from wrangler.jsonc) is auto-generated into worker-configuration.d.ts by
// `npm run cf-typegen` (wrangler types) and declared globally — no import needed.
// Secrets (GEMINI_API_KEY, RESEND_API_KEY, POSTHOG_API_KEY) are NOT in wrangler.jsonc
// (they're set via `wrangler secret put` / `.dev.vars` locally) so `wrangler types`
// doesn't know about them. This declaration merge adds them to the same global `Env`
// interface so the rest of the codebase can just use `Env` directly.
//
// Re-run `npm run cf-typegen` after changing wrangler.jsonc bindings/vars, then this
// file only needs updating if a new *secret* is introduced.

export {}; // ensure this file is treated as a module for the augmentation below

declare global {
	interface Env {
		GEMINI_API_KEY: string;
		RESEND_API_KEY: string;
		POSTHOG_API_KEY: string;
		// Shared secret for the /admin/pause and /admin/resume endpoints (see admin.ts).
		// Set via `wrangler secret put ADMIN_SECRET`, never committed.
		ADMIN_SECRET: string;
	}
}

export interface MediaPart {
	inline_data: {
		mime_type: string;
		data: string; // base64
	};
}

export interface ScoutEvent {
	Title: string;
	Date: string;
	Time?: string;
	Location?: string;
	Description?: string;
	RequiredItems?: string;
	DateConfidence?: 'high' | 'low';
	DateNote?: string;
	DateContext?: string;
	// AM/PM inference (see calendar-utils.ts inferAmPm / resolveEventTimes and the
	// gemini.ts prompt).
	//   TimeConfidence  — "high" = am/pm was explicitly written, or resolved by a
	//                     deterministic domain rule (24-hour time, bare 12:00 = noon,
	//                     bare 1–6 o'clock = PM, obvious keyword). "low" = a
	//                     genuinely borderline Gemini inference, or a time that
	//                     stayed ambiguous.
	//   TimeInferred    — true when a suffix was added that the sender did not
	//                     write (by the deterministic rules OR by Gemini). This is
	//                     the flag the report uses to append "(inferred from
	//                     context)" — an inferred suffix is never applied silently.
	//   TimeInferenceNote — a sentence to show on the report's ⚠ line. Set ONLY for
	//                     borderline Gemini inferences; the deterministic rules
	//                     resolve without a note, so the ⚠ line does not fire for
	//                     them (the "(inferred from context)" label still does).
	TimeConfidence?: 'high' | 'low';
	TimeInferred?: boolean;
	TimeInferenceNote?: string;
	// Set when the event's Date was missing or unparseable and createCalendarUrl()
	// fell back to "today" as an editable placeholder (see calendar-utils.ts
	// eventDateIsPlaceholder / createCalendarUrl and
	// research/2026-09-10-unparseable-date-graceful-fallback.md). The report card
	// still renders a WORKING "Add to Calendar (fix the date)" link plus an amber
	// "date not found" notice, instead of the old disabled "Cannot add" button.
	// The flag is informational — the template derives the same fact from
	// eventDateIsPlaceholder(event) — so nothing depends on it being set.
	DatePlaceholder?: boolean;
}

export interface GeminiResult {
	is_relevant?: boolean;
	events: ScoutEvent[];
	summary: string;
	// Set only when extraction HARD-failed (every model in the fallback chain
	// errored). Distinguishes "the AI broke" from a clean "no events in this
	// email" so index.ts can log it as ERROR and alert, instead of the silent
	// NO_EVENTS path that hid the 2026-09-02 Covington failure.
	error?: string;
	// Diagnostics (never shown to users, never stored): which model produced the
	// result, the version string Gemini reported serving it with (Google can
	// silently route an old model name to a newer model, e.g. gemini-2.5-flash ->
	// gemini-3.5-flash-lite from 2026-12-01), and one line per attempt that did
	// not succeed. Added after the 2026-11-30 alert, whose error text named only
	// the LAST model's failure. See research/2026-11-30-gemini-all-models-failed-investigation.md.
	model?: string;
	modelVersion?: string;
	failures?: string[];
}

export type ExecutionStatus = 'SUCCESS' | 'NO_EVENTS' | 'FILTERED_OUT' | 'ERROR';
