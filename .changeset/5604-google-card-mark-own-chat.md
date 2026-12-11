---
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

**A read card's withheld mark stays with the chat it was shown in, static answers under the private API paths keep their own cache header, and `brain google` says a partial write's kept record is unknown (#5604).**

- Every `google_call` audit line of a Gmail call, its corrections included, is now filed under the chat the call started in, the one its read card was shown in. Before, a line took the turn's chat as it stood when the line was written, so when the turn's chat changed after the owner answered a read card, the line was filed under the other chat, where the audit store refused it for the turn's binding, and resuming the card's own chat after a restart replayed no withheld mark.
- The private-routes policy no longer replaces the `Cache-Control` of a file or `index.html` fallback that the embedder's static serving answers under `/api/google`, `/api/storage` or another path the app keeps private: a file under `staticImmutablePrefix` stays `public, max-age=31536000, immutable`, and every other static answer stays `no-cache`. The app's own refusals on those paths stay `private, no-store`.
- After a stopped Gmail modify's narrowing fails and its fallback keeps the undo record as `unknown`, `brain google` now says the state of its undo record is unknown, as the other unknown-record messages do, rather than that the record could not be kept. A fallback the ledger refuses too still says it could not be kept.
