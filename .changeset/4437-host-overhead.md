---
"@schlessera/brain-ui-server": patch
---

What the journal's storage refused to recover at startup is retried while the host is idle, so interrupted turns and checkout restorations of an ended process settle without a restart. The `journal.recovery.deferred` gauge in authenticated status counts what is left, and a later cleanup failure no longer hides it. A settings write that fails while recovery is recorded no longer stops recovery or the start of the host; the notice is written on a later idle pass.
