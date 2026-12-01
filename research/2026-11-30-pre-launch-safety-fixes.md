---
name: Pre-launch safety fixes before the friends email (2026-11-30)
description: Three fixes Ian approved before emailing friends - the circuit breaker now throttles one address instead of pausing everyone and skips auto-replies, alerts have their own coalesced budget, a first-time sender during an AI outage gets an honest message, and a nightly per-model probe warns before Google retires a model (plus GET /admin/model-health).
type: fix
---

# Pre-launch safety fixes — 2026-11-30

> STATUS: ALL THREE LIVE. Code commit `238d1ba`, deployed by dispatch run
> `46553904169` (Version ID `c1706754-2519-4010-87c8-a20cd6989ee7`, 2026-12-01 01:31 UTC).
> The push-triggered run `46553879708` deployed the same commit 4 seconds earlier
> (Version `8afe88f8-e7a1-44cc-82ae-702fc78a84ad`), so the dispatch run's version is the
> live one. Tests 155 → 200 passing. Note: every push to `main` redeploys (the
> workflow runs on push), so the follow-up commit adding this doc and one extra test
> redeployed the identical worker code under a newer Version ID.

Context: the launch-readiness check in
`marketing/2026-11-24-friends-holiday-email-drafts.md` (section 6) found that the safety
switch could pause Scout for everyone, and that a first-time sender during an AI outage
was told "I didn't find any events". The 2026-11-30 investigation
(`2026-11-30-gemini-all-models-failed-investigation.md`) showed Google had retired the
backup model for the second time with no warning.

## Fix 1 — the safety switch (circuit breaker)

### What was wrong (found Nov 24)

1. More than 3 emails to ONE address in 10 minutes paused replies for EVERYONE.
2. Alert emails to Ian counted toward that same limit, so about 4 AI failures in
   10 minutes (4 alerts to Ian's address) paused the whole system.
3. More than 100 sends in an hour paused everything until Ian manually resumed it.

### What it does now

| Layer | Rule | Effect |
|---|---|---|
| Auto-reply guard (new, primary) | Inbound mail with `Auto-Submitted` other than `no`, `X-Autoreply`, `X-Autorespond`, `Precedence: bulk/junk/list/auto_reply`, `X-Auto-Response-Suppress` (other than `None`), an empty envelope sender, a `mailer-daemon`/`postmaster` sender, or Scout's own address | No reply at all, no AI call. Logged, plus a `calendar_scout_auto_reply_skipped` PostHog event with the reason (hashed sender only). |
| Per-address, short | More than **8** replies to one address in **10 minutes** | Only that address is throttled for **1 hour**. Everyone else keeps getting replies. |
| Per-address, daily | More than **30** replies to one address in **24 hours** | Same: only that address, 1 hour. |
| Global last resort | More than **100** user-facing replies in **1 hour** | Everything auto-pauses for **1 hour**, then resumes on its own. A second trip within 24 hours stays paused until `POST /admin/resume`. |
| Manual | `POST /admin/pause` | Unchanged. `POST /admin/resume` now also clears any auto-pause and every per-address throttle. |

The code checked nothing in the headers before this; the auto-reply guard is new
(`worker/src/loop-guard.ts`), not a duplicate.

### Why these numbers

- **8 per 10 minutes, per address.** A real person trying Scout might forward 4 to 6
  newsletters in a quick burst, maybe re-send one; 8 leaves headroom for that. The July
  2026 loop sent one reply a minute, so this stops a loop like it after 8 replies
  instead of the ~29 pairs it sent in July. And a well-behaved auto-responder (one that
  sets `Auto-Submitted`, as RFC 3834 asks) is now stopped at zero replies by the header
  guard; the counter is only the backstop for responders that set no headers.
- **30 per 24 hours, per address.** Any rate limit has a speed below which it never
  trips; a responder answering every 2 to 5 minutes would never fill the 10-minute
  window. 30 a day is far beyond normal use (people forward a few newsletters a week)
  and caps a slow loop. Note for Ian's own heavy testing days: 30 replies to his address
  in a day would throttle him for an hour; `POST /admin/resume` clears it.
- **1 hour throttle.** Long enough that a loop's other side gives up; short enough that
  a real person who hit it can try again later the same day.
- **100 per hour global, 1 hour auto-pause, escalate on a second trip.** 100 an hour is
  roughly 3 times the busiest plausible friends-launch hour (30 to 60 friends, about 1
  to 2 forwards each, spread over a day or two). It is now a last resort, since the
  header guard and per-address limits catch loops first. The pause length equals the
  window, so when it lifts the hourly count is clean (nothing is sent while paused). The
  escalation means a sustained runaway can't cycle forever: at most about 200 emails
  before a person has to act.
- **Resend's limit is unverified.** A July code comment says Resend's free tier is
  "3,000 emails/mo, 100/day". That has not been checked against the Resend dashboard.
  If it is right, Resend itself would refuse sends past 100 in a day long before the
  hourly cap matters, so checking the plan is still on Ian's verify list.

### Alerts to Ian: their own budget

New `worker/src/alerts.ts`. Alerts never go through the user-facing breaker, so they
can't count toward or trip it.

- **Coalescing:** at most one alert email per kind of problem every **30 minutes**.
  Kinds: `error:all_models_failed`, `error:send_failed`, `error:other`, `slow`,
  `sender_throttled`, `global_cap`, `global_cap_escalated`, `nightly_regression`,
  `model_health`. Repeats inside the window are counted; the next alert of that kind
  says "N more alert(s) of this kind were held back since <time>". The first alert says
  repeats are being held back, so Ian knows more may be coming.
- **Overall ceiling:** at most **10** alert emails per rolling hour across all kinds.
  The global-cap alert is marked critical and skips this ceiling (still coalesced).
- **Limitation:** a held-back count is only reported when the next alert of that kind
  fires. If the problem stops, the count stays in the logs (`alert_held_back` lines),
  not in an email.

The nightly self-test alert now also uses this budget (it used to bypass everything).

### Visibility for a throttled sender

When an address is throttled: a `sender_throttled` log line (sender hash, never the
address), a `calendar_scout_sender_throttled` PostHog event (salted sender hash as
`distinct_id`, plus `is_test_sender`), and one coalesced alert email to Ian that does
name the address (alert emails to Ian already did). While throttled, that sender's
inbound mail is skipped before the AI call (a `sender_throttled_skip` log line). A
global trip logs `calendar_scout_global_cap_tripped`.

### Known trade-offs (decisions for Ian)

- **Automatic forwarding rules.** A person's manual forward is a new message and does
  not carry the newsletter's own `Precedence: bulk` or list headers, so it is answered
  normally (tested). But a Gmail or Outlook *filter* that auto-forwards newsletters can
  keep those headers, and Scout will now silently skip such mail. Scout doesn't promote
  auto-forwarding today, so skipping is the safe default; revisit if that becomes a
  feature.
- **`X-Auto-Response-Suppress`.** Microsoft Exchange puts this on its auto-replies and on
  many system messages. I believe an ordinary Outlook forward by a person doesn't carry
  it, but I could not verify that. If a friend on Outlook or Microsoft 365 says Scout
  never answered, check PostHog for `calendar_scout_auto_reply_skipped` with reason
  `x_auto_response_suppress`.
- **KV is eventually consistent** (as before). Counters can under-count by a little
  under a burst arriving at the same instant from different Cloudflare locations; this
  errs toward letting a reply through, never toward pausing everyone.

## Fix 2 — first-time sender during an AI outage

`addWelcomedUser` (in `storage.ts`) appends the address to the `WELCOMED_USERS` list in
KV; it is only called on the success path in `index.ts`. So an outage never marked
anyone welcomed, and that is unchanged. What changed is the wording.

`buildFallbackEmail` now takes a reason (`no_events` or `ai_error`). On `ai_error`:

**First-time sender** (subject `Calendar Scout: Couldn't read "<subject>" just now`):

> **Thanks for trying Calendar Scout!**
>
> I had trouble reading that one just now, so I couldn't pull out your dates this time.
> Nothing went wrong on your side.
>
> Please try forwarding it again in a little while. When it goes through, I'll send back
> the dates and times I find, each with a one-click add-to-calendar button.
>
> your calendar scout

**Repeat sender** (same subject). The old text was honest but technical ("my
text-extraction step didn't return a usable result"); now:

> I couldn't read that one just now, so I wasn't able to pull out your dates this time.
> Nothing went wrong on your side. This is usually temporary: please try forwarding it
> again in a little while, and if it keeps happening, paste the key dates into a plain
> email.

Genuine "no events" results keep the existing wording ("I didn't find any events in that
first email, but that's okay" for first-timers, subject `Couldn't process "..."`).

## Fix 3 — nightly warning before Google retires a model

New `worker/src/model-health.ts`, wired into the existing 03:00 UTC cron alongside the
regression test.

- **Probe:** one tiny `generateContent` call per model in the chain (main
  `gemini-3.6-flash`, backup `gemini-3.5-flash-lite`), prompt "reply with `{"ok": true}`",
  JSON output, output capped at 1,024 tokens, 30-second ceiling.
- **Classification:** `ok`, `retired` (404, or "no longer available"/"deprecated"/"not
  found" text), `quota_or_auth` (401/403, bad key, a 429 that mentions quota),
  `overloaded` (5xx, bare 429), `timeout`, `unparseable` (200 but no usable JSON),
  `error` (anything else).
- **When it alerts:** `retired` and `quota_or_auth` are confirmed by a second probe
  5 seconds later, then alerted. The soft ones (`overloaded`, `timeout`, `unparseable`,
  `error`) are ignored for a single night and alerted only after **3 nights in a row**
  (a healthy night resets the streak). At most one model-health email per night, through
  the Fix 1 alert budget.
- **Alert wording:** subject `⚠️ Calendar Scout: Google retired <model>` (or
  `🚨 ... NO AI model is answering` if every model is down), body line "Google retired
  <model> (the backup model); Scout will fail over less reliably until it's updated.
  Google suggests <replacement>." followed by Google's own message, every model's status
  and latency, and the update steps.
- **Backup model on a real sample:** if the backup's probe is ok, the text-only
  regression sample is run through the backup alone. Alert only on a hard failure (no
  usable answer at all, or a permanent 4xx), never on event counts; timeouts and
  overload are logged, not alerted.
- **On demand:** `GET /admin/model-health` (same `X-Admin-Secret` check) runs the probe
  once per model and returns status, HTTP status, latency, detail and any suggested
  replacement. It stores nothing and sends nothing.

Google's real retirement wording, captured live through `/admin/extract` with
`forceModel: gemini-2.5-flash-lite` (the model retired on Nov 30): `HTTP 404 NOT_FOUND:
This model models/gemini-2.5-flash-lite is no longer available to new users. Please
update your code to use models/gemini-3.5-flash-lite ...`. That exact text is now a test,
and the probe classifies it as `retired` with suggested replacement
`gemini-3.5-flash-lite`.

## Tests

Suite: **155 → 200 passing** (11 files). `npx tsc --noEmit`: only the known
pre-existing `src/test.ts(128,4)` error. (The test folder has 3 pre-existing type
errors in `index.spec.ts`'s `createCalendarUrl` tests; untouched, and vitest doesn't
type-check.)

Changed on purpose (old behavior was the bug): "same-recipient limit auto-pauses" is now
"throttles only that address"; the email() loop test now expects only that address to
be throttled and a different person still answered; `/admin/resume` returns
`throttlesCleared`; the scheduled() routing test accounts for the model-health calls.

New:
- `test/loop-guard.spec.ts` (16): each automation header, `Auto-Submitted: no` and
  `Precedence: first-class` let through, own address, empty envelope, mailer-daemon; a
  July-style auto-responder sending 12 times gets zero replies and zero AI calls; bulk
  and bounce skipped while a person is answered.
- `test/circuit-breaker.spec.ts` additions: a no-header ping-pong with one address gets
  exactly 8 replies, one throttle alert, no system pause, and another address still
  answered; throttle has a ~1 hour expiry; short-window expiry; slow loop caught by the
  daily limit; global cap trips, auto-pauses with a ~1 hour expiry, resumes with a clean
  budget, and escalates to the manual pause on a second trip.
- `test/alerts.spec.ts` (7): 10 repeats → 1 email, next one reports "9 more"; per-kind
  coalescing; hourly ceiling and critical bypass; a friend sending 5 forwards in 10
  minutes gets 5 reports; 10 AI failures from 10 people in 10 minutes → 10 honest
  replies, 1 alert to Ian, nothing paused; one friend with 6 failures gets all 6 replies.
- `test/fallback-ai-error.spec.ts` (4): first-time + AI error, repeat + AI error,
  first-time + genuine no events, and first-time outage then success (real welcome,
  then welcomed).
- `test/model-health.spec.ts` (16): each classification with mocked fetch, the real
  Google wording, replacement parsing, no alert when healthy, one alert on a confirmed
  retirement, no alert when a hard failure clears on re-probe, soft failure alerted only
  on the 3rd night, streak reset, backup-sample hard vs soft, and the admin endpoint
  (401 without secret; status + latency; no email, no KV writes, key not echoed).

Not regressed (all in the suite and passing): AM/PM inference, bare-meridiem and
unparseable-date fallbacks, `responseMimeType`/`extractJson`/retries, per-model failure
reasons in alerts, the 90 s timeout, nightly case retry, sender-hash analytics,
`/admin/smoke-test`, `/admin/extract`.

## Deploy and live verification

- Commit `238d1ba` pushed to `origin/main`. Push run `46553879708` and dispatch run
  `46553904169` both succeeded (CI ran 199 tests on that commit, all passing; the 200th,
  the real-wording test, was added after the live check). Live Version ID
  `c1706754-2519-4010-87c8-a20cd6989ee7`.
- `GET /admin/smoke-test`: `{"ok":true,"eventCount":1,"model":"gemini-3.6-flash","failures":[],"tookMs":3986}`.
- `GET /admin/model-health` (2026-12-01 01:31:51 UTC): overall `ok: true`;
  `gemini-3.6-flash` (main) ok, HTTP 200, 1,399 ms; `gemini-3.5-flash-lite` (backup) ok,
  HTTP 200, 644 ms. Without the secret: 401.
- The breaker was NOT exercised live (no emails were sent to test it, by design); the
  tests above cover it.

## Still unverified

- The breaker, alert coalescing and the new fallback wording have not run on real mail;
  they are covered by tests only.
- The first nightly model-health run will be 2026-12-01 03:00 UTC; nothing has been
  observed from the cron itself yet (a healthy night sends no email and logs
  `model_health` lines in Workers Logs).
- Whether an ordinary Outlook/Microsoft 365 forward carries `X-Auto-Response-Suppress`.
- Resend's actual sending limits and the Gemini key's quota (still on Ian's verify list).
