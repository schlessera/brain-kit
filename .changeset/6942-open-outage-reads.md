---
"@schlessera/brain-ui-server": patch
---

The Activity timer's 20-second check for recovered jobs and its missed-schedule check read only the job items whose outage is still open, through an index, instead of every notification the host has kept. Which items they settle is unchanged.
