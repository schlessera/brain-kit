---
"@schlessera/brain-ui-server": patch
---

An Activity reconnect, run list and recent `query_activity` call read only the reader's own page of turns and runs, instead of walking past every newer one of other accounts. A migration adds two lookup tables, derived from the turn and run records and kept by triggers, that hold ids, a principal kind and a start time. Which records each reader receives, and in what order, is unchanged.
