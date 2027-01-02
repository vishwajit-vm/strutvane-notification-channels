# @strutvane/notification-channels

## 0.1.5

### Patch Changes

- 5189c9a: `strutvane.category` is now `integrations` (was `communication`, which is not one of the hub catalogue's categories). The hub catalogue build fails closed on an unknown category, so 0.1.4 kept the installer's catalogue from being rebuilt. Slack, Teams, SMS and web push channels are integrations with outside services. The manifest test now checks the category too, before a release.

## 0.1.4

### Patch Changes

- 8cd79d1: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.3

### Patch Changes

- 071fb9e: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.1.2

### Patch Changes

- eac87b9: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.1

### Patch Changes

- 3237c66: The package.json `strutvane` block now follows the catalogue manifest format: each `installs.env` entry is an object with `key`, `description` and `secret` (the default as `example` where there is one) instead of a bare key name. The Twilio auth token, API key and API secret and both VAPID keys are marked `"secret": true`, so the catalogue never shows a value for them, and the one-line `description` fits the catalogue's 60 characters. The installer is unchanged; a new test checks the block against the catalogue rules and against what the installer really writes to `.env` and `.env.example`.
- 3237c66: Teams apps get the tenant column again (acceptance A-16): `install:notification-channels` now reads `config/tenancy.ts` the way the framework's generators do, so the JSON shape create-strutvane writes (`"enabled": true`, quoted keys) counts as teams on; comments are still ignored and a value set from code still warns. `node strut notification-channels:vapid` and `notification-channels:test` are now found by the CLI (acceptance A-14, package.json `strutvane.commands`); `test` boots the app and runs the provider's command.

## 0.1.0

### Minor Changes

- de67a69: First release of `@strutvane/notification-channels` for `@strutvane/framework` 0.5: Slack (incoming webhooks with Block Kit), Microsoft Teams (Workflows webhooks with Adaptive Cards), SMS (a provider interface with a `log` driver for development and a Twilio driver over plain HTTPS) and web push (VAPID and RFC 8291 encryption on `node:crypto`, no dependency) as channels of the framework's notifications. A preference centre lets each signed-in user opt in or out per notification type and channel and set quiet hours (deliveries are deferred through the framework queue or skipped); every channel of the package checks it before sending, and `respectsPreferences()` applies it to the built-in channels. Outgoing requests go through the framework's SSRF-guarded `safeFetch` with per-channel host allow-lists and no redirects; logs never carry message bodies, webhook paths or full phone numbers; each channel has a rate limit. A JSON API under `/api/_notification-channels` serves the user's own preferences, quiet hours and push subscriptions, tenant-scoped (row-level security on PostgreSQL), and a read-only admin screen lists the user's choices. `node strut install:notification-channels` writes the config, three migrations, the `.env` keys (names only in `.env.example`) and the provider; `notification-channels:test` and `notification-channels:vapid` help set it up. `preferences.builtIns` is off by default, so an existing app's mail and bell are never changed by an upgrade; the installer writes `builtIns: true` for new apps.
