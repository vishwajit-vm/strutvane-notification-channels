---
"@strutvane/notification-channels": patch
---

`strutvane.category` is now `integrations` (was `communication`, which is not one of the hub catalogue's categories). The hub catalogue build fails closed on an unknown category, so 0.1.4 kept the installer's catalogue from being rebuilt. Slack, Teams, SMS and web push channels are integrations with outside services. The manifest test now checks the category too, before a release.
