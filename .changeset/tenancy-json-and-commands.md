---
"@strutvane/notification-channels": patch
---

Teams apps get the tenant column again (acceptance A-16): `install:notification-channels` now reads `config/tenancy.ts` the way the framework's generators do, so the JSON shape create-strutvane writes (`"enabled": true`, quoted keys) counts as teams on; comments are still ignored and a value set from code still warns. `node strut notification-channels:vapid` and `notification-channels:test` are now found by the CLI (acceptance A-14, package.json `strutvane.commands`); `test` boots the app and runs the provider's command.
