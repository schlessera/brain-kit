---
"@schlessera/brain-ui-server": patch
---

A clock or activity store that throws while a turn's lifecycle is being created no longer rejects the turn or leaves its authorization held: the turn runs without a lifecycle and the cause is logged.
