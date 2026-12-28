# NEXT: `feat/notification-channels-0.1`

Branch: `feat/notification-channels-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0038 (draft hub#95).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source: errors/catalog, settings, host allow-list, transport over `safeFetch` (no redirects, retries), rate limiter, route lookup, message builders (Slack, Teams, SMS, web push), SMS providers (log, Twilio), web push crypto on `node:crypto`, preference store/gate/quiet hours/deferral, HTTP API, screen, commands, provider, installer, `respectsPreferences()`.
- Tests (8acca31): 147 tests in 8 files, coverage 96.65 / 90.97 / 98.31 / 98 (statements / branches / functions / lines) *(agent-reported, one local run)*. Store on SQLite + PGlite with a non-owner role (RLS); API attack tests; channels end to end through the manager and the real `safeFetch` against a local receiver; RFC 8291 vector; VAPID verify; independent push decryption; installer through the real kit; type-level tests; fast-check properties.
- Fixes the tests found: config key `notificationChannels` (the installer patcher needs an identifier), named composite indexes (default names too long), API write limit 30/min.
- README rewritten.
- Security review done (no critical or high). Hardening from it, each with regression tests: preference rules apply only to listed types; a governed type sent outside a tenant is skipped (`no_tenant`); boot refuses tenancy over tables without the tenant column (installer warns when it can't read `enabled`); SMS per-number limit counted across tenants under an HMAC keyed from the app key, plus `sms.allowedCountries`; strict `http.allow` (CIDR /8 and /32 floors, no metadata/link-local overlap, exact hosts) and never applied to push or Twilio; Slack `verbatim: true` and length after escaping; invisible characters refused in one-line text; `POST /push-subscriptions/forget`; `NcFetcherToken` refused outside local/testing; one deadline per send across retries; `--to-env` on the test command.
- Tests after hardening: 169 in 8 files, coverage 96.62 / 91.03 / 98.42 / 98.06; gate 3x green on acf0670 *(agent-reported)*.
- CI found an intermittent boot failure (Windows, Node 26): `generateVapidKeys()` returned a 31-byte private key about 1 time in 256 (Node's ECDH drops leading zero bytes). Fixed in a041850 (padded to 32 bytes, regression test); gate 3x green there: 170 tests, coverage 96.63 / 91.03 / 98.42 / 98.06 *(agent-reported)*.
- PR #1 open, held until RFC-0038 (hub#95) is accepted.

## Next
- Wait for RFC-0038 acceptance; then the coordinator re-runs the gate and merges.
- RFC-0038 §16 lists the hardening above (hub branch `rfc/notification-channels`).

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
10. The framework always binds `RateLimitStoreToken` (memory when no cache is set), so an add-on can't tell a shared store from a per-process one to warn about it.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
