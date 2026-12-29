---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-host-runtime": patch
---

A checkout whose changes could not be captured is masked in strict turns too, even when a governed check fails elsewhere in the brain. The mask also covers workspace directories that share hard-linked files with it, no longer stops a worker from launching when another mask lies inside it, and the worker note and status name the failed capture as the reason.
