---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
---

A worker freeze is confirmed only once a process scan finds nothing that still runs, including children forked while it was being stopped, and the server checks an identity helper's stop receipt the same way. A stop that cannot be confirmed is retried once, then ends only its own turn and names the cause. Before, one failed freeze ended every running turn. A worker whose processes keep handing over to a successor is now stopped on a busy host too, where reading every other process first let it outrun each scan.
