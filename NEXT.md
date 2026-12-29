# NEXT: `feat/notification-channels-0.1`

## `fix/installs-manifest` (2026-12-29): 0.1.1, catalogue manifest shape

- `strutvane.installs.env` entries are objects (`key`, `description`, `secret`, `example` where the installer has a default) instead of bare names; Twilio auth token / API key / API secret and both VAPID keys `"secret": true`; `strutvane.description` shortened to 60 characters. Hub `check-manifest` passes.
- New `test/manifest.test.ts` + `test/helpers/catalogue-manifest.ts`: the block against the catalogue rules (copied from the hub catalogue tool, PR #107) and against what the installer really writes. The installer still writes every key empty (it does not pass `secret: true` to `ctx.env.add`, which would generate random values)..
- **A-16 (#11):** the installer's tenancy check missed the JSON file create-strutvane writes (`"enabled": true`). New `src/install/tenancy.ts` reads it the way the framework's generators do (comments dropped, key bare or quoted; a value set from code still warns). Shared helper proposed in framework#151.
- **A-14 (#10):** `node strut notification-channels:vapid` / `:test` answered "Unknown command". New `src/cli.ts` (+ tsdown entry, `"commands": "./dist/cli.mjs"`): `vapid` as is; `test` boots the app and runs the provider's command. `test/cli.test.ts` runs the framework's real `runCli` against an app with the package in `node_modules`.
- Patch changesets; version PR `release/0.1.1` stacked on the feature PR.

Branch: `feat/notification-channels-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0038, accepted and merged (hub#95, decision #168).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source: errors/catalog, settings, host allow-list, transport over `safeFetch` (no redirects, retries), rate limiter, route lookup, message builders (Slack, Teams, SMS, web push), SMS providers (log, Twilio), web push crypto on `node:crypto`, preference store/gate/quiet hours/deferral, HTTP API, screen, commands, provider, installer, `respectsPreferences()`.
- Tests (8acca31): 147 tests in 8 files, coverage 96.65 / 90.97 / 98.31 / 98 (statements / branches / functions / lines) *(agent-reported, one local run)*. Store on SQLite + PGlite with a non-owner role (RLS); API attack tests; channels end to end through the manager and the real `safeFetch` against a local receiver; RFC 8291 vector; VAPID verify; independent push decryption; installer through the real kit; type-level tests; fast-check properties.
- Fixes the tests found: config key `notificationChannels` (the installer patcher needs an identifier), named composite indexes (default names too long), API write limit 30/min.
- README rewritten.
- Security review done (no critical or high). Hardening from it, each with regression tests: preference rules apply only to listed types; a governed type sent outside a tenant is skipped (`no_tenant`); boot refuses tenancy over tables without the tenant column (installer warns when it can't read `enabled`); SMS per-number limit counted across tenants under an HMAC keyed from the app key, plus `sms.allowedCountries`; strict `http.allow` (CIDR /8 and /32 floors, no metadata/link-local overlap, exact hosts) and never applied to push or Twilio; Slack `verbatim: true` and length after escaping; invisible characters refused in one-line text; `POST /push-subscriptions/forget`; `NcFetcherToken` refused outside local/testing; one deadline per send across retries; `--to-env` on the test command.
- Tests after hardening: 169 in 8 files, coverage 96.62 / 91.03 / 98.42 / 98.06; gate 3x green on acf0670 *(agent-reported)*.
- CI found an intermittent boot failure (Windows, Node 26): `generateVapidKeys()` returned a 31-byte private key about 1 time in 256 (Node's ECDH drops leading zero bytes). Fixed in a041850 (padded to 32 bytes, regression test); gate 3x green there: 170 tests, coverage 96.63 / 91.03 / 98.42 / 98.06 *(agent-reported)*.
- PR #1 open.
- RFC-0038 accepted with amendments; the 14 follow-ups of its §19 are implemented on this branch, each with tests:
  1. Quiet-hours deferral only on a connection that keeps delayed jobs (class `static queue.connection`, else the default; `sync` skips with `quiet_hours`), the class's connection and queue kept, 0–10 min jitter, a re-entry guard (src/preferences/deferral.ts).
  2. Over this package's rate limits, a queued class's delivery to a keyed notifiable is re-enqueued for the time left in the window plus jitter (`deferred_rate_limited`); otherwise it fails. Production boot warns when the default cache store is memory.
  3. Own c-ares resolver (one try, A + AAAA, min(5 s, timeoutMs/3) within the attempt), extra refused address 168.63.129.16, proxy variables ignored (safeFetch uses `agent: false`), ports already refused outside local/testing (src/http/resolver.ts, transport.ts).
  4. Bare `*` hosts refused outside local/testing at boot; wildcards need `*.` + two labels (src/hosts.ts `isHostPattern`, settings `checkForEnvironment`).
  5. Codes renamed to `notification_channels_*`; issue codes `not_listed`, `channel_not_allowed`, `too_many_items`, `country_not_allowed`; reasons `opted_out`, `deferred_quiet_hours`.
  6. Screen: `permissions.view` (`notification_channels.view`), `uiPath`, audience `tenant` with tenancy; type labels as catalog entries (`labelKey`).
  7. SMS: HMAC key from `KeyringToken.derive('notification-channels.rate-limit')` (boot fails without a keyring outside testing); `dailyMax` 1000 / `perTenantDailyMax` 200 per UTC day; production warning for twilio with no allowed countries.
  8. Sent-pair record (src/sent.ts) for webhooks, SMS and each push subscription; `sms.retryAfterWrite: false` (transport `retryAmbiguous`); push `Topic` from the notification id.
  9. Push click URLs: app paths or the APP_URL origin unless `webPush.allowExternalUrls`; eviction by `created_at`.
  10. `TeamsMessage.markdown(trusted)` and `SlackMessage.mrkdwn(trusted)`.
  11. Installer refuses taken table names (app migrations and models) and reads `--allowed-countries`; the config it writes has `builtIns: true`.
  12. README: on-demand routes in queued jobs, per-(tenant, user) preferences, push re-assignment risk, `vapid` output, sealing webhook URLs with `EncrypterToken`.
  13. Unique keys start with the tenant column under tenancy; concurrent upserts retried once as an update. MySQL 8.4 is not in CI: README note.
  14. Re-checked 2026-12-29: Slack section text 3,000 and 10 fields of 2,000 match docs.slack.dev; Teams 28 KB matches Microsoft Learn (updated 2026-10-28), which also names a 4 requests/second throttle. Teams webhook host names are not on that page: still *(unverified)*. Teams limits here (20 facts, 5 actions) are stricter than the RFC's (30, 6).

- Security review of the follow-ups (no critical; one high, one medium, four low): fixed with tests in the same change. Daily caps count the tenant first and a refused text no longer uses the app's cap; recipient and daily refusals are permanent (never re-queued); only the channel limit re-queues; one delivery is deferred at most 5 times in 3 days (`DeferralBudget`); embedded IPv4 forms of the extra address refused; no in-process retry of a 5xx when `retryAmbiguous` is false; the sent record is read under every keyring key. Icons and badges stay allowed on other hosts (documented).

- Gate 3x green on 61759af under the shared lock (2026-12-29 04:08–04:13 IST): 213 tests in 8 files each run, coverage 96.73 / 91.32 / 98.14 / 98.1, build ok *(agent-reported)*.

## Next
- Coordinator re-runs the gate and merges.

## Framework gaps (RFC-0038 §11)
1. No pre-delivery hook for every channel: built-in channels honour preferences only through `respectsPreferences()` in `shouldSend()`.
2. The queued notification job has no `tries`: retries are in-process (transport), not the queue's.
3. `routeFor` is not exported: the route lookup order is copied in `src/routes.ts`.
4. No "deliver this channel later" call: quiet-hours deferral builds a `QueuedNotification` by hand.
5. No editable screen type: the screen is read-only (`table-timeline`).
6. No loader check on the manager: a deferred job for a notifiable type without a loader fails in the worker.
7. Two `TenantRequiredError` classes: matched by name and code.
8. The `Resolver` type of `safeFetch` isn't exported from the root: `DnsResolver` restates it.
9. `safeFetch` doesn't check the resolved address of a host listed in `allow` (only ranges): this package refuses wildcard hosts in `http.allow` instead.
10. The framework always binds `RateLimitStoreToken` (memory when no cache is set), so an add-on can't tell a shared store from a per-process one; the per-process warning reads the cache config instead.
11. No "does this connection keep delayed jobs" question: the deferral reads `QueueManager.connection(name).driver`.
12. The framework refuses no cloud host-agent address (168.63.129.16): refused here until it does.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
