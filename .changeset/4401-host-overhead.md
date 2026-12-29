---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
---

A model request that is refused while it waits for a tool result's check is answered only after its own record is saved, and a turn whose pause at a limit cannot be saved now stops.
