---
"@schlessera/brain-ui-server": minor
---

A journal scrub that meets many read failures no longer loses its counts in the Activity record. The diagnostics are bounded, and the new optional `readFailuresOmitted` says how many were left out.
