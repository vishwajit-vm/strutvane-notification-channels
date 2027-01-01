# strutvane-notification-channels

[![npm](https://img.shields.io/npm/v/@strutvane/notification-channels)](https://www.npmjs.com/package/@strutvane/notification-channels)

**npm:** [`@strutvane/notification-channels`](https://www.npmjs.com/package/@strutvane/notification-channels) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

> **Status:** 0.1.0 is released on npm; changes are listed in the [CHANGELOG](CHANGELOG.md). Design: hub [RFC-0038](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0038-notification-channels.md) (accepted, hub#95).

**Notification channels** for Strutvane: Slack, Microsoft Teams, SMS and web push next to the framework's mail, database and broadcast channels, plus a **preference centre** where each user turns notification types on or off per channel and sets quiet hours.

| | |
|---|---|
| Package | `@strutvane/notification-channels` |
| Needs | `@strutvane/framework` `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0` (peer) |
| Part of | [Strutvane](https://github.com/vishwajit-vm/strutvane), a TypeScript framework and package ecosystem for B2B apps, in the spirit of Laravel |
| Docs | https://vishwajit-vm.github.io/strutvane-docs/ |
| License | MIT © Vishwajit Mall |

## Install

```bash
npm install @strutvane/notification-channels
node strut install:notification-channels --allowed-countries=+1,+44   # config, .env keys, 3 migrations, provider
node strut migrate
```

The installer writes `config/notification-channels.ts` (listed as `notificationChannels` in `config/index.ts`), adds the `.env` key names with empty values, and three migrations: `notification_preferences`, `notification_quiet_hours` and `notification_push_subscriptions`. With tenancy on, each table gets the tenant column (and row-level security on PostgreSQL). `--allowed-countries` fills `sms.allowedCountries` (without it the list is empty and the installer says so). The installer stops before writing anything when one of your own migrations or models already uses one of the three table names.

## Send

Route each channel on your notifiable, and build the message on your notification:

```ts
class User extends Model {
  routeNotificationForSlack() { return this.slackWebhookUrl }   // https://hooks.slack.com/services/…
  routeNotificationForSms() { return this.phone }               // E.164: +15551234567
}

class InvoicePaid extends Notification<{ number: string }> {
  static override readonly type = 'invoice-paid'
  via() { return ['mail', 'slack', 'sms', 'web-push'] }
  toSlack() {
    return new SlackMessage(`Invoice ${this.data.number} was paid`)
      .header('Invoice paid')
      .button('Open', `https://app.example.com/invoices/${this.data.number}`)
  }
  toTeams() { return new TeamsMessage('Invoice paid').text(`Invoice ${this.data.number}`) }
  toSms() { return new SmsMessage(`Invoice ${this.data.number} was paid.`) }
  toWebPush() { return new WebPushMessage('Invoice paid').url('/invoices/1') }
}
```

| Channel | Route | Notes |
|---|---|---|
| `slack` | incoming-webhook URL | Block Kit; `<`, `>` and `&` escaped, so `<!channel>` in data never pings anyone |
| `teams` | Workflows webhook URL | Adaptive Card 1.4, at most 28 KB; Markdown in text escaped |
| `sms` | E.164 number | `SMS_DRIVER=log` (development: logs a masked number, sends nothing) or `twilio`; or bind your own `SmsProvider` to `SmsProviderToken` |
| `web-push` | the user's saved browsers (or a `PushSubscription`) | VAPID (RFC 8292), aes128gcm (RFC 8291); opt-in: add it to `channels` after `node strut notification-channels:vapid` |

WhatsApp is planned for 0.2.

Failed sends throw a `ChannelDeliveryError` with a stable `code` (`notification_channels_*`) and `retryable`. The transport retries timeouts, 429 and 5xx within one deadline. Over a channel's rate limit, a delivery of a queued notification class (`static queue`) to a keyed notifiable is put back on the queue until the window opens (`skipped`, `deferred_rate_limited`); anything else fails. The per-number and daily SMS limits are abuse backstops: a text over them fails for good and is never queued to go out later. One delivery is deferred (for quiet hours or a rate limit) at most 5 times in 3 days; after that it is skipped or fails. On framework 0.5.8 a queued notification job has one try, so a failure there is final and recorded (`notification.failed`).

**Queued jobs and on-demand routes.** A deferred delivery is reloaded in the worker through the notifiable type's loader (`resolveNotifiablesUsing`), so on-demand routes (`manager.route('sms', …)`) are never deferred: quiet hours don't govern them, and over a rate limit they fail.

**Sending twice.** A redelivery of a notification that already reached a webhook, a number or a browser is skipped (`already_sent`; a keyed hash of the route is kept for 7 days in the rate-limit store). The Twilio driver never retries a timeout, a dropped connection or a 5xx after the request went out (`sms.retryAfterWrite: false`; an `SmsProvider` you bind yourself decides this on its own), and web push sends a `Topic` from the notification id so the push service replaces a duplicate.

## Preferences

List the types users may switch in `config/notification-channels.ts`:

```ts
preferences: {
  types: {
    'invoice-paid': { label: 'Invoice paid', channels: ['mail', 'slack', 'sms'] },
    'security-alert': { label: 'Security alerts', locked: true },   // always delivered
    digest: { label: 'Weekly digest', default: false },             // off until chosen
  },
}
```

Only the types you list are governed: a type that isn't listed (a sign-in code, say) is always sent, and neither `(*, *)` off nor quiet hours touch it. `preferences.notifiable` (`users`) names the notifiable type whose choices apply; other notifiables, and on-demand routes, are never filtered.

This package's channels check the user's choices and quiet hours before they read the route. Preferences are per (tenant, user): with tenancy on, an opt-out in one team doesn't apply in another, because the same person may want a team's alerts in one company and not another. Choices belong to a team: a governed type sent outside any team is skipped (`no_tenant`, logged as a warning) rather than sent against choices that can't be read. During quiet hours a delivery is moved to the end of the window plus 0–10 minutes of jitter (`quietHours: 'defer'`, `deferred_quiet_hours`), on the notification class's own queue connection, or the default one. A connection that runs jobs at once (`sync`, the testing default) can't keep a delayed job, so there the delivery is skipped (`quiet_hours`), as with `'skip'`. `urgentTypes` ignore quiet hours. `preferences.builtIns` (off by default, `true` in configs the installer writes) will govern the framework's own channels once the framework has a delivery hook. For the framework's own channels, call `respectsPreferences()` from your notification's `shouldSend()`:

```ts
shouldSend(notifiable, channel) { return respectsPreferences(notifiable, channel, this) }
```

The JSON API (signed-in users, their own data only) is under `/api/_notification-channels`:

| Method | Path | |
|---|---|---|
| GET / PUT / DELETE | `/preferences` | what's on offer and your choices; set; clear (all, or `?type=&channel=`) |
| GET | `/preferences/changes` | your choices as a list (the screen reads this) |
| GET / PUT / DELETE | `/quiet-hours` | `{ start: '22:00', end: '07:00', timezone: 'Europe/Berlin' }` |
| GET / POST | `/push-subscriptions` | your browsers (host only); save `subscription.toJSON()` |
| DELETE | `/push-subscriptions/{id}` | remove one of yours (anyone else's is a 404) |
| POST | `/push-subscriptions/forget` | `{ endpoint }`: drop this browser whoever saved it; call it on sign-out (always 204) |
| GET | `/web-push/key` | the VAPID public key for `pushManager.subscribe()` |

The ui shows a read-only "Notification preferences" screen at `uiPath` (`/notification-preferences`) to users granted `permissions.view` (`notification_channels.view`; `null` registers no screen). Type labels are catalog entries `notification-channels.types.<type>`; a label given as a `notification-channels.*` key is translated by your catalog.

## Commands

```bash
node strut notification-channels:test slack --to=https://hooks.slack.com/services/T000/B000/XXXX
node strut notification-channels:test sms --to=+15551234567 --message="Hello"
node strut notification-channels:test slack --to-env=SLACK_TEST_WEBHOOK   # keeps the URL out of shell history
node strut notification-channels:vapid    # prints a VAPID key pair for .env
```

`vapid` prints a private key: copy it into `.env` and clear your terminal history and CI logs of it.

## Security

- Every request goes through the framework's `safeFetch` with this package's own DNS lookup (c-ares, one try, A and AAAA, at most min(5 s, `http.timeoutMs` / 3)): private and link-local addresses are refused after DNS, and so is the cloud host-agent address `168.63.129.16`; the checked address is the one connected to, and proxy variables (`HTTPS_PROXY`) are ignored. Ports other than 443 are refused outside local and testing. A bare `*` in a channel's `hosts` is refused outside local and testing; a wildcard is `*.` plus at least two labels. Redirects are never followed, responses are capped at 64 KiB. Routes must be https to a host in the channel's allow-list. `http.allow` lets a webhook reach an internal range on purpose; it takes CIDR ranges no wider than /8 (IPv6 /32) or exact host names, never one that touches the metadata or link-local ranges, and it never applies to push services or Twilio. Every send has one deadline (`http.timeoutMs` + 10 s) across its retries.
- Secrets come from `.env` only; `.env.example` holds names, never values.
- Logs never hold message text, webhook paths, push endpoints or full phone numbers (`+15*****4567`).
- A push subscription belongs to the user who saved it; the same browser saved by another user moves to that user. The residual risk: someone who learns another user's endpoint and keys can move that browser to themselves (the browser then gets their pushes, not the victim's); call `/push-subscriptions/forget` on sign-out. Beyond `maxSubscriptions` the oldest (by `created_at`) is dropped.
- A push click URL (`.url()`) must be an app path or a URL on `APP_URL` unless `webPush.allowExternalUrls` is set. Icons and badges may be on another https host (a CDN); the browser fetches them, so that host sees the reader's IP address.
- Webhook URLs are secrets (anyone with one can post to that channel). If teams store their own, keep them sealed on your model with the framework's `EncrypterToken` and return the opened URL from `routeNotificationForSlack()`.
- Rate limits per channel and tenant, and per phone number for SMS across every tenant (counted under a keyed hash). `sms.allowedCountries` (`['+1', '+44']`) limits where texts may go. The API allows 30 writes a minute per user. SMS also has daily caps per UTC day: `sms.dailyMax` (1,000) for the app and `sms.perTenantDailyMax` (200) per team; `null` removes one. The counts live in the app's default cache store: use a shared one (database or Redis) when you run more than one process, or each counts alone (production boot warns when the store is memory). Hashes are keyed with the app keyring's `notification-channels.rate-limit` subkey; after `key:rotate` the counts start again, while the sent record is still read under the earlier keys. Production boot also warns when the Twilio driver may text any country.
- The log SMS driver keeps the last 50 texts in memory (the outbox) for tests; it is refused in production unless `sms.allowLogInProduction` is set.
- `NcFetcherToken` (a test double for outgoing requests) is honoured only in `local` and `testing`; the app refuses to boot with it bound elsewhere.
- With tenancy on, every table is per tenant (row-level security on PostgreSQL), and the app refuses to boot if the tables were installed without the tenant column.
- Slack text is escaped and sent with `verbatim: true`; Teams text is Markdown-escaped. Treat text from your users as something a reader may click in either. `SlackMessage.mrkdwn()` and `TeamsMessage.markdown()` send trusted text as written: never pass user text to them.
- Concurrent writes of the same preference settle on the unique index: the loser is retried once as an update. Tested on SQLite and PostgreSQL (PGlite); MySQL 8.4 is not in this package's CI yet *(unverified there)*.

## Development

```bash
npm ci
npm run ci     # lint → typecheck → tests + coverage → build
```

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
