---
"@schlessera/brain-host-runtime": patch
---

Git directories that a governed turn creates in the brain are readable by maintenance workers even when the server runs with a restrictive umask.
