---
"@schlessera/brain-ui-server": patch
---

**Every answer on a Google route is `private, no-store`, the app's own refusals included (#5604).**

- The origin policy's 403 to another site's request and the authentication guard's 401 (403 on a `tailscale` host) answer `/api/*` before any route runs, so on a Google route they carried no `Cache-Control`. The app now sets `Cache-Control: private, no-store` on every answer under `/api/google/` and `/api/sessions/:id/google/`, those refusals included, as the HTTP contract now states for all of them. Each Google route still sets the header on its own answers.
- The Gmail detail route (`GET /api/sessions/:id/google/gmail/messages/:message/body`) answered `no-store`; it now answers `private, no-store`, like the other Google routes.
