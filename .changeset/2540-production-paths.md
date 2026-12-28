---
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-ui-sdk": patch
---

Pi backend conformance tests now exercise worker startup, permission checks and session disposal through the same path as live turns. The shared backend tests wait for the session identity before cancelling a turn.
