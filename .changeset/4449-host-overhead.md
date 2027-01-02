---
"@schlessera/brain-ui-server": patch
---

The first captured checkout of a nearly full change journal now reclaims the oldest ended turns to make room for its tables, as any other journal write does, and says the journal is full when nothing is left to reclaim. Journal files with 512-byte pages can hold those tables too.
