---
"@schlessera/brain-ui-server": patch
---

The system status and its scheduled job list, which a client reads on every reconnect, find each job's latest run through an index instead of ranking every run the host has recorded. The reported jobs, their order, results and schedule states are unchanged.
