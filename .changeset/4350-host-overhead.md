---
"@schlessera/brain-ui-server": patch
---

Activity no longer lists a run that has only host maintenance receipts, such as an index update or a startup checkpoint release recorded before its turn. Rollups already stored are left as they are.
