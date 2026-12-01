# Daily email cap for Calendar Scout (Dec 1, 2026)

**Status:** live. Commit `45ef9e8`, Cloudflare Version `dd3fe1d9-3a4b-48fb-80fd-1c2532a36d25`
(deployed 2026-12-01 15:52 UTC). Smoke test passed and shows the new counter.

## Why this exists

Scout sends all of its email through Resend. Resend's Free plan allows **100 emails per
day** (and 3,000 per month), and it counts every email Scout sends: replies to people
**and** alerts to Ian.

Scout already had a safety switch that stops it at 100 replies per **hour**. On a busy
launch day, Resend's 100-per-**day** limit would be hit long before that. After that,
Resend refuses every send. Friends would get no reply at all, with no explanation, and
Ian wouldn't get an alert either, because alerts go through Resend too.

The new daily cap makes Scout stop cleanly, tell people what's going on, and warn Ian,
before Resend starts refusing.

## How it works, in plain terms

- Scout keeps a running count of every email Resend accepted today (UTC day). Failed
  sends don't count, because they don't use up Resend's quota.
- **Replies to people stop at 90 a day.** The last 10 of Resend's 100 are kept for
  alerts to Ian, so he can always be told what happened.
- **At 68 replies (75% of 90)** Ian gets one heads-up email. At most once a day.
- **At 90 replies** Ian gets one "limit reached" email. At most once a day.
- **At midnight UTC** the count starts again from zero and replies resume on their own.
  That's 4pm Pacific in winter (5pm in summer). Nothing for Ian to do;
  `POST /admin/resume` doesn't touch the daily cap.
- **If Resend itself says "daily quota used up"** (its 429 `daily_quota_exceeded` or
  `monthly_quota_exceeded` answer), Scout treats the day as full and stops trying until
  midnight UTC. Resend's other 429 ("too many requests per second") does NOT do this.

## What a friend experiences when the cap is reached

They forward an email to forward@sendtoschedule.com as usual. Scout rejects it on
arrival, so **their own email provider sends them a "message not delivered" bounce
notice** that includes this sentence:

> Calendar Scout has reached its limit for today. Please forward this again tomorrow.

The exact look of the notice depends on their provider (Gmail, Outlook, etc.). Scout
doesn't read the email or call Gemini for it, so it costs nothing, and the bounce comes
from their provider, not from Resend, so it doesn't use any of Scout's quota. They can
simply forward it again the next day.

Two edge cases:

- **Automated mail** (auto-replies, bounces, mailing lists) arriving while replies are
  paused is dropped quietly, not bounced, so a bounce can never start a reply loop.
- **A forward that arrives just as the 90th reply goes out** can get no reply and no
  bounce. Scout only knows the cap is reached once a reply is sent, and by then that
  forward has already been accepted. Scout checks again just before calling Gemini so it
  doesn't pay for a reply it can't send. This is rare: it only happens in the moment the
  cap trips.

## What Ian receives

1. **Heads-up** (at 68 replies): subject "Calendar Scout: 68 of 90 daily replies used".
2. **Limit reached** (at 90 replies): subject "Calendar Scout: daily email limit reached
   (90 replies today)". It explains that replies are paused until midnight UTC (4pm
   Pacific in winter), what friends see, and that upgrading Resend to Pro ($20/mo, no
   daily limit) and raising `DAILY_SEND_LIMIT` removes the limit.
3. **If Resend itself refused** (its quota error): Scout tries to send "Calendar Scout:
   Resend refused to send", but Resend is refusing everything, so this email usually
   can't arrive. In that case the record is in the Cloudflare logs
   (`resend_quota_exceeded`), in PostHog, and in `GET /admin/status`.

PostHog gets one `calendar_scout_daily_send_cap_tripped` event when the cap trips
(`trigger`, `count`, `limit`, `reply_budget`, `alert_reserve`). It's logged under the
system id `calendar-scout-system`, with no information about who sent anything.

## Settings and how to change them

Both live in `worker/wrangler.jsonc` under `"vars"`:

| Setting | Default | Meaning |
|---|---|---|
| `DAILY_SEND_LIMIT` | `"100"` | Total emails per UTC day (Resend Free's limit). `"0"` turns the daily cap off. |
| `DAILY_ALERT_RESERVE` | `"10"` | How many of those are kept for alerts. Replies stop at limit minus reserve (90). |

**After upgrading Resend to Pro** (no daily limit, 50,000 a month): set
`DAILY_SEND_LIMIT` to something high, for example `"1600"` (about 50,000 divided by 31
days, so Scout never runs through the monthly quota in a few days), or to `"0"` to turn
the cap off. Then commit, push, and deploy. The hourly 100-reply safety switch stays in
place either way.

## Checking the count

`GET /admin/status` (with the `X-Admin-Secret` header) returns today's numbers without
calling Gemini or sending anything, for example:

```json
{"dailySends":{"date":"2026-12-01","count":0,"limit":100,"alertReserve":10,"replyBudget":90,
"warningAt":68,"repliesPaused":false,"resetsAt":"2026-12-02T00:00:00.000Z","enabled":true}}
```

The same `dailySends` block is in `/admin/smoke-test` and `/admin/model-health`.

## Limits of this design

- The count is stored in Cloudflare KV, which can lag by a few seconds between locations.
  Two sends at the exact same moment can both be let through. The 10-email alert
  reserve and the Resend-refusal backstop cover that.
- Sends earlier on Dec 1 (before the deploy) weren't counted, so the count started at 0
  at 15:52 UTC.
- The monthly limit (3,000) isn't tracked separately. If Resend refuses for the monthly
  limit, Scout stops for the rest of that UTC day, tries again the next day, and stops
  again if Resend still refuses.

## Code and tests

- `worker/src/daily-send-cap.ts`: the counter, settings, Resend quota detection and the
  alert wording.
- `worker/src/email-sender.ts`: every Resend send goes through the cap (replies stop at
  90, alerts at 100); only sends Resend accepts are counted.
- `worker/src/index.ts`: the inbound rejection, the warning and limit-reached alerts,
  and the PostHog event.
- `worker/src/alerts.ts`: alerts are held back (and counted for the next alert) once
  the whole day's 100 is used.
- `worker/src/admin.ts`: `GET /admin/status`, plus `dailySends` in the smoke test and
  model health output.
- `worker/test/daily-send-cap.spec.ts`: 14 tests. They cover the defaults and the
  0-means-off setting, counting replies and alerts (but not failed sends), replies
  stopping at 90 while alerts continue to 100, one limit alert per day, the friendly
  bounce with no Gemini call, automated mail dropped instead of bounced, the 75%
  warning sent once, Resend's quota 429 tripping the cap while its rate-limit 429
  doesn't, the reset at midnight UTC, and `/admin/status`.
- Full suite: **214 passed** (200 before). There's no typecheck script; `tsc --noEmit`
  shows no new errors (the 4 errors in `src/test.ts` and `test/index.spec.ts` were
  already there).
