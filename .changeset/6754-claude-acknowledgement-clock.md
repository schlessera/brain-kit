---
"@schlessera/brain-backend-claude": patch
---

Isolate the Claude follow-up timer in tests. Production still waits three seconds for a read acknowledgement and clears the timer when the turn ends.
