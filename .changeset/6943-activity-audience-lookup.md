---
"@schlessera/brain-ui-server": patch
---

An Activity reconnect, run list, rollup summary and `query_activity` call find the principals a reader may see through an index, one step per distinct principal, instead of reading every turn and run rollup the host has kept. Which records each reader receives is unchanged.
