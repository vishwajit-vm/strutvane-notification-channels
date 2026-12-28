# strutvane-notification-channels

> **Status: 0.1 in development, not on npm yet.** Design: hub [RFC-0038](https://github.com/vishwajit-vm/strutvane/pull/95) (draft).

**Notification channels** for Strutvane: Slack, Microsoft Teams, SMS and web push next to the framework's mail, database and broadcast channels, plus a **preference centre** where each user turns notification types on or off per channel and sets quiet hours.

| | |
|---|---|
| Package | `@strutvane/notification-channels` |
| Needs | `@strutvane/framework` `^0.5.0` (peer) |
| Part of | [Strutvane](https://github.com/vishwajit-vm/strutvane), a TypeScript framework and package ecosystem for B2B apps, in the spirit of Laravel |
| Docs | https://vishwajit-vm.github.io/strutvane-docs/ |
| License | MIT |

## Install

```bash
npm install @strutvane/notification-channels
node strut install:notification-channels   # config, .env keys, 3 migrations, provider
node strut migrate
```

The installer writes `config/notification-channels.ts` (listed as `notificationChannels` in `config/index.ts`), adds the `.env` key names with empty values, and three migrations: `notification_preferences`, `notification_quiet_hours` and `notification_push_subscriptions`. With tenancy on, each table gets the tenant column (and row-level security on PostgreSQL).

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

Failed sends throw a `ChannelDeliveryError` with a stable `code` and `retryable`, so a queued notification is retried by the queue when retrying can help (timeouts, 429, 5xx, rate limits) and not when it can't (a deleted webhook, a bad number).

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

This package's channels check the user's choices and quiet hours before they read the route. With tenancy on, choices belong to a team: a governed type sent outside any team is skipped (`no_tenant`, logged as a warning) rather than sent against choices that can't be read. During quiet hours a delivery is moved to the end of the window on the queue (`quietHours: 'defer'`), or skipped (`'skip'`); `urgentTypes` ignore quiet hours. For the framework's own channels, call `respectsPreferences()` from your notification's `shouldSend()`:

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

The ui shows a read-only "Notification preferences" screen to users with the `notification-channels.preferences` permission.

## Commands

```bash
node strut notification-channels:test slack --to=https://hooks.slack.com/services/T000/B000/XXXX
node strut notification-channels:test sms --to=+15551234567 --message="Hello"
node strut notification-channels:test slack --to-env=SLACK_TEST_WEBHOOK   # keeps the URL out of shell history
node strut notification-channels:vapid    # prints a VAPID key pair for .env
```

## Security

- Every request goes through the framework's `safeFetch`: private and link-local addresses are refused after DNS, redirects are never followed, responses are capped at 64 KiB. Routes must be https to a host in the channel's allow-list. `http.allow` lets a webhook reach an internal range on purpose; it takes CIDR ranges no wider than /8 (IPv6 /32) or exact host names, never one that touches the metadata or link-local ranges, and it never applies to push services or Twilio. Every send has one deadline (`http.timeoutMs` + 10 s) across its retries.
- Secrets come from `.env` only; `.env.example` holds names, never values.
- Logs never hold message text, webhook paths, push endpoints or full phone numbers (`+15*****4567`).
- A push subscription belongs to the user who saved it; the same browser saved by another user moves to that user.
- Rate limits per channel and tenant, and per phone number for SMS across every tenant (counted under a keyed hash). `sms.allowedCountries` (`['+1', '+44']`) limits where texts may go. The API allows 30 writes a minute per user. Bind `RateLimitStoreToken` to a shared cache (Redis) when you run more than one process, or each counts alone.
- The log SMS driver keeps the last 50 texts in memory (the outbox) for tests; it is refused in production unless `sms.allowLogInProduction` is set.
- `NcFetcherToken` (a test double for outgoing requests) is honoured only in `local` and `testing`; the app refuses to boot with it bound elsewhere.
- With tenancy on, every table is per tenant (row-level security on PostgreSQL), and the app refuses to boot if the tables were installed without the tenant column.
- Slack text is escaped and sent with `verbatim: true`; Teams text is Markdown-escaped. Treat text from your users as something a reader may click in either.

## Development

```bash
npm ci
npm run ci     # lint → typecheck → tests + coverage → build
```
