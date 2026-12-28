# NEXT: `feat/notification-channels-0.1`

Branch: `feat/notification-channels-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0038 (draft hub#95).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source: errors/catalog, settings, host allow-list, transport over `safeFetch` (no redirects, retries), rate limiter, route lookup, message builders (Slack, Teams, SMS, web push), SMS providers (log, Twilio), web push crypto on `node:crypto`, preference store/gate/quiet hours/deferral, HTTP API, screen, commands, provider, installer, `respectsPreferences()`.
- Tests (8acca31): 147 tests in 8 files, coverage 96.65 / 90.97 / 98.31 / 98 (statements / branches / functions / lines) *(agent-reported, one local run)*. Store on SQLite + PGlite with a non-owner role (RLS); API attack tests; channels end to end through the manager and the real `safeFetch` against a local receiver; RFC 8291 vector; VAPID verify; independent push decryption; installer through the real kit; type-level tests; fast-check properties.
- Fixes the tests found: config key `notificationChannels` (the installer patcher needs an identifier), named composite indexes (default names too long), API write limit 30/min.
- README rewritten.

## Next
- Gate 3x under the lock, the security review (fix with regression tests, gate 3x again), the PR (held until RFC-0038 is accepted).
- RFC-0038 corrections on the hub branch: 3,993-byte push plaintext (not 4,078), config key, write limit 30/min, web push opt-in, offset cursor, registration checks only the host list (SSRF/DNS at send).

## Framework gaps (RFC-0038 §11)
1. No pre-delivery hook for every channel: built-in channels honour preferences only through `respectsPreferences()` in `shouldSend()`.
2. The queued notification job has no `tries`: retries are in-process (transport), not the queue's.
3. `routeFor` is not exported: the route lookup order is copied in `src/routes.ts`.
4. No "deliver this channel later" call: quiet-hours deferral builds a `QueuedNotification` by hand.
5. No editable screen type: the screen is read-only (`table-timeline`).
6. No loader check on the manager: a deferred job for a notifiable type without a loader fails in the worker.
7. Two `TenantRequiredError` classes: matched by name and code.
8. The `Resolver` type of `safeFetch` isn't exported from the root: `DnsResolver` restates it.

## How to verify
- `npm ci` then `npm run ci` (3x green before any PR).
