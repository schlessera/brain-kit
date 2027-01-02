---
"@schlessera/brain-ui-server": patch
---

A failed job's streak, its recovery, the earlier run its item opens and the reach of a dismissal are read from that job's own runs. They no longer read the other jobs' runs that Activity retains for the same time. Which failures are raised, what they count and what a dismissal covers are unchanged.
