---
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-server": patch
---

Pi workers sharing a host lock now honor the turn’s yield checkpoint and wait limit when interactive work queues behind an autonomous writer. Pi backend tests now exercise worker startup, permission checks, server-routed edits and disposal through the same paths as live turns. Shared backend tests wait for session identity before cancelling a turn. Chat tests render the production message and inbox budget tests settle real Activity receipts, allowing duplicate implementations to be removed.
