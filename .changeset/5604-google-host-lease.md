---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-common": patch
---

A host start leaves another running host's Google state alone (#5604). Each host keeps a lease on its start id in the UI database, renewed every 30 seconds and lasting five minutes past its last renewal, and ends it on a clean shutdown. Every prepared Gmail write and every running undo records the host whose work it is, as send locks, session allowances and read grants already did, and a host start settles, deletes or drops only the rows of a host whose lease ran out or that has none. An old and a new host overlapping during a deploy each keep their writes in flight, undos, send cards, allowances and read grants; a row written before the lease names no host, so the first start after the upgrade settles it as before. A row host start sets aside because its record cannot be read keeps why and when beside it, in the UI database and, for `brain google`, in the Google ledger, and a later start keeps both. The chat's undo listing (`GET /api/sessions/:id/google/inverses`) gains an optional `setAside: { reason, at }` on such an unknown change, and `GoogleUndoUnknownChange` in `@schlessera/brain-ui-sdk/protocol` gains the optional `setAside` field.
