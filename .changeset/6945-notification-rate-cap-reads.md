---
"@schlessera/brain-ui-server": patch
---

Raising a notification checks the hourly rate cap through an index and stops counting at the cap, instead of reading every notification the host has kept. This covers failed jobs, missed schedules, waiting questions and every other notice. Which notifications are delivered or held back is unchanged.
