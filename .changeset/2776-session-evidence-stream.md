---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-server": minor
---

A chat backend can now hand over a session's stored transcript as a bounded byte stream through the optional `AgentBackend.openEvidence`, and the Claude and Pi backends do. The server turns it, together with the session's Activity, into one deterministic evidence file with versioned exclusions and a coverage record. This needs SQLite 3.43 or later; the server logs the library it loaded at startup, and macOS hosts can choose another one with `BRAIN_SQLITE_LIBRARY` and `@schlessera/brain-ui-server/sqlite-bootstrap`.
