---
"@schlessera/brain-ui-server": patch
---

Activity retention also removes a run that never got a rollup, such as a maintenance receipt that belongs to no turn, once its newest span is past the retention cutoffs. Its run id then answers 404, unless a turn lifecycle record still resolves it. A run with an unfinished span is kept, as before.
