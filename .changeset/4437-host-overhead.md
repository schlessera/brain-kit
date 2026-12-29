---
"@schlessera/brain-ui-server": minor
---

What the journal's storage refused to recover at startup is retried while the host is idle, so interrupted turns and checkout restorations of an ended process settle without a restart. Authenticated status counts what is left in `journalCleanup.deferredRecovery`, and a later cleanup failure no longer hides it.
