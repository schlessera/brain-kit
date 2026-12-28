---
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-server": patch
---

Pi backend tests now exercise worker startup, permission checks, server-routed edits and disposal through the same paths as live turns. Shared backend tests wait for session identity before cancelling a turn. Chat tests render the production message and inbox budget tests settle real Activity receipts, allowing duplicate implementations to be removed.
