---
"@strutvane/notification-channels": patch
---

The package.json `strutvane` block now follows the catalogue manifest format: each `installs.env` entry is an object with `key`, `description` and `secret` (the default as `example` where there is one) instead of a bare key name. The Twilio auth token, API key and API secret and both VAPID keys are marked `"secret": true`, so the catalogue never shows a value for them, and the one-line `description` fits the catalogue's 60 characters. The installer is unchanged; a new test checks the block against the catalogue rules and against what the installer really writes to `.env` and `.env.example`.
