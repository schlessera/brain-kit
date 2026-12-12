---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

A separate-identity worker that no handle holds (the maintenance helper, a provider-restricted turn's private index build, a turn data tree's index update or capture planning) whose launch or exit cannot confirm its cleanup is now retried by the process's cleanup reconciler, as a turn's cleanup is (#5612). Until a retry confirms it, the launch keeps its broker, its live view's hold, the maintenance admission reservation and its inputs; the confirming retry releases them, and stays refused and retried while the release of the inputs or the admission refuses. Such a retained cleanup's notices go to the host's log as a `worker_cleanup` line naming its launch site and what it keeps. A worker's launch inputs, its startup view among them, are no longer released while its end is unconfirmed, and a handle's close that confirms its end now awaits their release and stays refused while it refuses.
