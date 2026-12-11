---
"@schlessera/brain": patch
---

**`brain google` no longer calls an undo record lost when it cannot read it back (#5604).**

- When a standalone Gmail write's settlement reports a failure after its commit may have landed, and reading the record back fails too, `brain google` now says the record's state is unknown and that the ledger may hold it, instead of saying it could not be kept or that the write has no undo. This covers a confirmed change, a change Gmail made only part of, a modify that needed no request, and a write whose outcome is unknown. The error codes and reasons are unchanged.
