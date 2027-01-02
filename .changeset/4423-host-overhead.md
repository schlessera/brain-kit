---
"@schlessera/brain-ui-server": minor
---

`GET /api/activity/runs/:runId` no longer returns `lifecycleSeq` for a run that has no lifecycle on a store without the atomic lifecycle readers.
