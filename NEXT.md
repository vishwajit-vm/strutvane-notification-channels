# NEXT: `feat/notification-channels-0.1`

Branch: `feat/notification-channels-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0038 (draft hub#95).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md, RELEASE-READINESS.md.
- Source (lint + typecheck clean, no tests yet): errors/catalog, settings, host allow-list, transport over `safeFetch` (no redirects, retries), rate limiter, route lookup, message builders (Slack, Teams, SMS, web push), SMS providers (log, Twilio), web push crypto on `node:crypto` (RFC 8291 Appendix A vector reproduced by hand), preference store/gate/quiet hours/deferral, HTTP API, screen, commands, provider, installer, `respectsPreferences()`.

## Next
- Tests: unit per module, SQLite + PGlite store tests (RLS runtime role), API attack tests, SSRF through the real `safeFetch` with an injected resolver, RFC 8291 vector, VAPID verify, installer, type-level tests, fuzzing.
- README, then the gate 3x, the security review, the PR.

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
