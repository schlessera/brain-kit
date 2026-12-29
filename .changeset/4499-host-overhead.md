---
"@schlessera/brain-ui-server": patch
---

The private-state alias check now completes on trees with more than 200,000 entries. Beyond that size it is limited by time instead: 5 seconds for a status check, an admission or a worker launch, and 60 seconds when the server or a cron command starts, wherever startup repeats the check. A tree that does not fit is still reported as unverified, never as clean.
