---
name: Gemini "all models failed" alert (2026-11-30)
description: Root cause and fix for the Nov 30 alert "all Gemini models failed: gemini-2.5-flash-lite: no usable response" on Ian's forward of the PTA Post newsletter; Google retired the fallback model and the deprecated primary returned invalid JSON twice
type: bug
---

# Gemini "all models failed" alert — 2026-11-30

> STATUS: FIXED AND LIVE (Version ID `a2589481-0d99-4e3b-abd4-a7c1853b0743`, deployed 2026-12-01 00:52 UTC).

## The alert (address masked)

Received Mon Nov 30, 4:28 PM Pacific (Dec 1 00:28:23 UTC):

> Calendar Scout: Error processing email from ian***@gmail.com
> Problem: all Gemini models failed: gemini-2.5-flash-lite: no usable response
> Processing Time: 52499ms (52.5s)

The full alert text is kept verbatim in the private monorepo (not here, because it contains the address).

## Impact

- **Who:** Ian only. One email, a forward of the school PTA newsletter "[COVINGTON] The PTA Post - 11/30". Ian got the alert plus the "Couldn't process" fallback reply; no calendar report.
- **PostHog since Nov 24:** `calendar_scout_email_received` 1 (test sender), `calendar_scout_processing_error` 1 (test sender), `calendar_scout_event_extraction_succeeded` 0, `calendar_scout_no_events_found` 0, non-test senders 0. Nightly self-test passed 7 of 7 nights (last 2026-11-30 03:01 UTC).
- **Friends email:** not sent yet (no matching subject line in Sent), so no friend has hit this.
- **Other alerts since Nov 20:** none besides this one (no "self-test FAILED", no "paused" alerts).
- **Circuit breaker:** not tripped. This failure produced 2 sends to Ian (alert + fallback); the breaker trips on the 4th send to one address within 10 minutes. No trip alert arrived, and the live worker kept answering after the incident. Direct KV read was not possible (wrangler login on this Mac has expired, read-only check only).

## The email

About 5,000 characters of plain text, all dates in the body text (no attachments, no images needed), a bullet list of about 8 dated items plus links and a donation blurb. Nothing unusual about length, encoding or structure; the same text extracts fine on current models (below).

## Root cause (reproduced against real Gemini)

Reproduced by replaying the original text through a new admin-only endpoint, `POST /admin/extract`, which runs the exact production extraction and returns only counts, model names, per-attempt failure reasons and timing (stores nothing).

1. **The fallback model is gone.** `gemini-2.5-flash-lite` now answers in about 0.1 s with `HTTP 404 NOT_FOUND: This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite...`. The code treated any non-200 as "no usable response" and the alert printed only that.
2. **The primary model returned invalid JSON, twice in a row.** `gemini-2.5-flash` is deprecated (Google's deprecations page: no longer selectable; "effective December 1, 2026, all API requests to gemini-2.5-flash will automatically route to gemini-3.5-flash-lite"). In 5 replays of the newsletter it returned unparseable JSON (finishReason STOP, despite `responseMimeType: application/json`) 2 times, each taking about 25-31 s. When both of its tries fail, the dead fallback ends the chain.
3. **The 52.5 s adds up:** about 26 s + 26 s (two bad flash replies) + 0.1 s (lite 404) = 52.5 s.
4. **Why the alert was so vague:** the loop overwrote its failure note on every attempt, so only the last model's line survived, with no status code, finishReason or timing.

Same pattern as 2026-09-02 (Google retired the 2.0 fallbacks while the primary hiccupped).

### Ruled out

- **Thinking tokens eating the output budget (MAX_TOKENS):** no `maxOutputTokens` is set, and the failing flash replies ended with finishReason STOP; the reply had text, it just was not valid JSON.
- **A timeout too short:** there was no timeout at all; the whole run was 52.5 s and past successes took up to 61 s.
- **A Workers time limit:** past successful runs reached 61 s end to end, so no 30 s cut-off is in play.
- **Something odd about the email:** plain text, about 5 KB, no attachments; current models extract it every time.
- **Quota / rate limit / 5xx:** the replayed lite failure is a fast, permanent 404, not a 429/503.

## The fix

Commits `1dadbb3` and `b3ffc7b` in this repo.

- **Model chain:** `['gemini-2.5-flash', 'gemini-2.5-flash-lite']` → `['gemini-3.6-flash', 'gemini-3.5-flash-lite']`. Chosen by replaying the newsletter and the regression samples on each candidate:

| Model | Newsletter | text-only (min 3) | quote-dense (min 2) | dateless events (min 2) |
|---|---|---|---|---|
| gemini-2.5-flash (old) | 10-11 events, but invalid JSON on 2 of 5 tries, 34-66 s | 10 | 4 | 2 |
| gemini-2.5-flash-lite (old) | 404, retired | - | - | - |
| **gemini-3.6-flash (new primary)** | 8 events, 17-23 s, 5 of 5 OK | 5-6 | 4 | 2 |
| **gemini-3.5-flash-lite (new fallback)** | 11 events, ~4 s | 9 | 4 | **0 (drops dateless events)** |
| gemini-3.8-flash (rejected) | 8 events, 20-27 s | timed out at 90 s | 4 | 1 |

  The flash-tier primary and lite-tier fallback match the tiering Ian chose on 2026-09-02. 3.5-flash-lite is Google's named replacement for 2.5 Flash and is fast, but it dropped the dateless "Transit Month" events, so it is the fallback, not the primary.
- **Diagnosable alerts:** the error now lists every failed attempt, e.g. `gemini-3.6-flash#1: HTTP 503 UNAVAILABLE: ... (812ms); gemini-3.6-flash#2: ...; gemini-3.5-flash-lite#1: ...`.
- **Retries:** one same-model retry (1 s pause) for 429/500/502/503/504 and for dropped connections; a 200 whose body is cut off is now retryable instead of "dead". 404/400 are still not retried. Invalid-JSON and no-text 200s keep the existing one retry.
- **Response parsing:** reads every non-thought text part instead of only `parts[0]` (Gemini 3.x response shape).
- **Timeout:** 90 s per request (there was none).
- **Logging:** `gemini_usage` now records `modelVersion`, `finishReason`, `thoughtsTokenCount` and time per call; `/admin/smoke-test` also returns the model, `modelVersion` and failures.
- **New `POST /admin/extract`** (ADMIN_SECRET-gated): body `{"text": "...", "emailDate"?: "...", "forceModel"?: "gemini-..."}`; returns `ok, eventCount, model, modelVersion, failures, error, tookMs`; never returns event content, never sends mail, stores nothing.

Unchanged: prompt (AM/PM inference, bare-meridiem rule), `responseMimeType`/`extractJson`/retry-on-bad-JSON, unparseable-date fallback, nightly-harness case retry, sender-hash analytics, circuit breaker.

## Tests

- `npm test`: 141 → **155 passing** (14 new: every-model failure reasons, MAX_TOKENS-with-no-text retry and fallback, safety block reason, 503 retry, dropped-connection retry, cut-off body, thought-part-first response shape, text-part joining, abort signal present, synthetic ~5 KB newsletter stand-in, new model chain, and 3 for `/admin/extract`: auth, no-content-in-response/no-email, empty body).
- `npx tsc --noEmit`: only the known pre-existing `src/test.ts(128,4)` error.

## Deploy and verification

- Deploy run `46548727414` (push, `b3ffc7b`): success, Version ID `a2589481-0d99-4e3b-abd4-a7c1853b0743`. (The earlier diagnostic deploy for `1dadbb3` ran as both a push run and a manual dispatch run, both successful.)
- `GET /admin/smoke-test`: `ok: true, eventCount 1, model gemini-3.6-flash, modelVersion gemini-3.6-flash, 5.1 s`.
- `POST /admin/extract` with the original newsletter text, production chain, 3 runs: `ok: true, 8 events, gemini-3.6-flash, no failures`, 16.7 s / 18.8 s / 22.6 s.
- Regression samples on the production chain: text-only 5 (min 3), quote-dense 4 (min 2), dateless 2 (min 2), all passing, no failures.
- The original email text was kept only in a gitignored file under `worker/.wrangler/` for the replay and deleted afterwards; it is not in any commit.

## Open items

- **Cost:** the primary moves from 2.5 Flash to 3.6 Flash pricing (not checked here). At current volume (a few emails a week plus 3 nightly samples) this is small, but worth a look on the Google AI Studio billing page.
- **Event-count difference:** 3.6 Flash returns 8 events on this newsletter where 2.5 Flash returned 10-11 (2.5 Flash tended to split multi-day items). Worth a glance at Ian's next real report.
- **Mail arrival delay:** Ian's forward is stamped 3:59 PM PT but reached the worker at 4:27 PM PT (28 minutes). Not part of this failure; cause unknown (Gmail-to-Cloudflare delivery).
