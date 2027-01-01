# CLAUDE.md: Strutvane Notification channels (`@strutvane/notification-channels`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Slack, Microsoft Teams, SMS and web push channels for the framework's notifications, plus a per-user preference centre (opt-in/out per notification type and channel, quiet hours). An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.5.0`; dev pinned to 0.8.0) through its public subpaths, never on another add-on. Design: hub RFC-0038 (`docs/rfcs/0038-notification-channels.md`, accepted, hub#95).

## Status

- 0.1 in development on `feat/notification-channels-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Code map

- `src/provider.ts`: registers the channels, routes, messages and commands; checks the SMS driver and registers the screen at boot.
- `src/settings.ts`: strict config (`notificationChannels` key), `checkTwilio`.
- `src/allow.ts`: the rules for `http.allow` (CIDR floors, no metadata overlap, exact hosts).
- `src/channels/`: `pipeline.ts` (gate → route → message → rate limit → deliver), one spec per channel.
- `src/messages/`: the builders apps return from `toSlack/Teams/Sms/WebPush()`.
- `src/http/`: `transport.ts` (safeFetch, retries), `resolver.ts` (c-ares lookup, extra refused addresses), `handlers.ts` + `input.ts` (preference API).
- `src/sent.ts`: the sent-pair record that skips redeliveries; `src/rate-limit.ts`: channel, recipient and daily limits.
- `src/preferences/`: store (ORM), precedence (`resolve.ts`), quiet hours, gate, deferral, `respectsPreferences`.
- `src/push/`: VAPID keys and RFC 8291 encryption.
- `src/sms/`: `SmsProvider`, log and Twilio drivers.
- `src/install/stubs.ts` + `src/installer.ts`: config, env names, three migrations.
- `test/helpers/app.ts`: a booted Application on SQLite or PGlite, and a local HTTP receiver.

## Boundaries (non-negotiable)

- Connections used: container tokens (`NotificationChannelRegistryToken`, `NotificationQueueToken`, `NotificationManagerToken`, `QueueManagerToken`, `KeyringToken`, `RateLimitStoreToken`, `ScreenRegistryToken`, `LoggerToken`, `ClockToken`, `PermissionProviderToken`; its own tokens), HTTP routes (`app.addRoutes`), console commands, the installer, the manifest (screen).
- Every outgoing request goes through the framework's `safeFetch` (`maxRedirects: 0`) after the channel's host allow-list.
- Never log message bodies, webhook URLs (host at most), phone numbers in full or push endpoints.
