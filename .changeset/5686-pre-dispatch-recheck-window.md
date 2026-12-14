---
"@schlessera/brain-host-runtime": patch
---

Closes the microtask window between `recheckBeforeDispatch` and synchronous `maySendNow` dispatch checks in the egress proxy so an interactive tainted connection whose allowance disappears before dispatch raises a Network card instead of failing card-free with `taint_not_allowed`, while keeping `maySendNow` synchronous and voice/non-interactive refusals unchanged (#5686).
