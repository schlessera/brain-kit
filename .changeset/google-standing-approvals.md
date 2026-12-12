---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
---

Add remembered Google approvals, bounded session allowances, and owner-only CLI and HTTP listing and revocation.

A session allowance never stops brain-wide safety recording recovery when its safety scope holds a record payload or detector acknowledgement that SQLite's `json_valid` rejects (#4631). The allowance continuity check treats such a value as unreadable, as the safety projection does, so it never fails the write it runs in, and recovery at boot or by the owner clears the latch. An allowance kept in such a scope cannot be used while the value remains.
