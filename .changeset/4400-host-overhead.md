---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
---

A worker freeze is confirmed only once a process scan finds nothing that still runs, including children forked while it was being stopped, and the server checks an identity helper's stop receipt the same way. A stop that cannot be confirmed is retried once, then ends only its own turn and names the cause. Before, one failed freeze ended every running turn. A worker whose processes keep handing over to a successor could outrun every scan, because the scan read the host's other processes first. Its own processes are now read and stopped first, also beside processes of other users. A process that hides its details from the host after it was stopped is resumed with the rest; it used to stay stopped. A stop that still does not settle within five seconds is refused, as before.
