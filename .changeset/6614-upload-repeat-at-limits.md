---
"@schlessera/brain-ui-server": patch
---

Repeating an upload whose answer was lost returns the stored file even when the draft already holds 10 attachments or the attachment pool is full. It was refused before (#6614).
