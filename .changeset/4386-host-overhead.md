---
"@schlessera/brain-ui-server": patch
---

A backup or restore now refuses an image that holds the journal's conflict, code-receipt or scrub tables without all of their capacity guards. It already refused an image with some of them missing. An older image without those tables is still accepted.
