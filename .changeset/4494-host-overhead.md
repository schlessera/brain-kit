---
"@schlessera/brain-ui-server": patch
---

The private-state alias check no longer accepts a clean result while files move, and no longer refuses startup because a private file disappeared while it was reading. It re-reads only the directories that changed, and reports the check as incomplete if they never settle. Resolving the brain root and the private-state masks is retried the same way.
