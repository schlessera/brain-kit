---
"@schlessera/brain-ui-server": patch
---

**The storage, history restoration, configuration coverage and trust Settings routes are `private, no-store` on every answer, the app's own refusals included (#5604).**

- The origin policy's 403 to another site's request and the authentication guard's 401 (403 on a `tailscale` host) answer `/api/*` before any route runs, so on these routes they carried no `Cache-Control`, though their documentation promises `private, no-store` on every answer. The app now sets it on every answer under `/api/storage` and `/api/trust-settings`, of the history restoration routes under `/api/sessions/:sessionId/turns/:turnId/revert` and of `/api/journal/configuration-coverage`, those refusals included, as the HTTP contract now states. Each route still sets the header on its own answers.
