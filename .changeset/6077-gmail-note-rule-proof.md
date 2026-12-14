---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-sdk": patch
---

A linked turn-temp file too large to show the Gmail note rule is copied into the brain only as it was before the rule was asked: its bytes are digested first, never shown, and a file whose bytes differ at the copy stays in turn temp, recorded as `google_note_rule` (#6077). On Claude's native path a call's first deny is kept only until each of its PreToolUse hooks has returned or been abandoned by the runtime, which the SDK signals to a still-running hook when it cancels it and when the turn's query ends, so nothing is kept once a turn is over (#6077). The system brief's shell guidance says that a `tail` with `-f`, `-F` or `--follow` is not read-only; it reaches new sessions only (#6077).
