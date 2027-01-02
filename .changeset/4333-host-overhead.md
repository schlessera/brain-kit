---
"@schlessera/brain-host-runtime": patch
---

`GET /api/status` no longer reports strict when a required provider folder is only missing because admission creates it, and the sandbox note no longer counts `workspaces/` bytes when that folder is read-only for the turn.
