---
"@schlessera/brain": minor
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
---

Add the owner-only `POST /api/compute/jobs/:id/abandon` endpoint for uncertain hosted jobs. Governance records the decision and reason. Cleanup continues and the actual cost stays unknown. Owner status and Activity report repeated failures to settle a job. A job that recovers while it runs leaves that report at once, and a later failure is reported as a new cause. Each cause carries the class and code of the error behind it, never its text. A job whose own record proves it finished settles by itself even when the host's row for it was lost. A job whose record is permanently lost can be ended by the owner with `acceptLostRecord: true`, with cleanup and cost left unknown. A bound credential name forwarded to workers still stops new runs, but jobs already admitted under other names can be checked, cancelled, released and abandoned.
