---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

The server can prepare a session's evidence file, check it and keep it for one hour in a private store beside its database (`DB_PATH.exports`). One preparation runs at a time, all exports share 512 MiB, two can be fetched at once, and only the owner in person or the session's own agent has access. Interrupted work is cleaned up at the next start and is never offered. `BRAIN_UI_SESSION_EXPORT_LIMITS` changes the limits.
