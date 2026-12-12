---
"@schlessera/brain-ui-server": patch
---

**Every answer on a Google route is `private, no-store`, the app's own refusals included (#5604).**

- The app sets `Cache-Control: private, no-store` on every answer under `/api/google/` and `/api/sessions/:id/google/`, as the HTTP contract states. That covers the origin policy's 403 to another site's request and the authentication guard's 401 (403 on a `tailscale` host), which answer `/api/*` before any route runs.
- Each Google route also sets the header on its own answers, the Gmail detail route (`GET /api/sessions/:id/google/gmail/messages/:message/body`) included. The two disconnect routes set it before `requireJson` runs, so the 415 for a body that is not JSON carries it too.
- The private-routes policy never replaces the `Cache-Control` of a file or `index.html` fallback that the embedder's static serving answers under `/api/google`, `/api/storage` or another path the app keeps private: a file under `staticImmutablePrefix` stays `public, max-age=31536000, immutable`, and every other static answer stays `no-cache`.
