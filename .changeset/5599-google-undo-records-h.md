---
"@schlessera/brain-common": patch
"@schlessera/brain": patch
"@schlessera/brain-ui-server": patch
---

**Every plain read of the Google ledger opens it read-only (#5599).**

- A send's replay check, a standalone write's read-back after its settlement failed (`brain google gmail modify` and `draft create`), and the remembered approvals a host decision reads now open the ledger read-only, as `brain google writes` and `brain google approvals` already did: none takes a write lock of its own or copies a log a stopped writer left into the ledger. A missing ledger still reads as empty and is not created.
- `namesAKeyTwice` is no longer exported from `@schlessera/brain-common/internal/google-ledger`; every reader goes through `storedRecord`.
