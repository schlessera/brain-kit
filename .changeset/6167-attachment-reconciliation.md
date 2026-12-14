---
"@schlessera/brain-ui-server": patch
---

Composer uploads now wait for startup cleanup to finish before reserving space or writing files. This prevents a server restart from deleting new uploads in progress (#6167).
