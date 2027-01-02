---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
---

Maintenance no longer creates `.git/hooks`, `.git/info` and `.git/modules` in a configured path that is not the managed brain. The directories it does create are now readable by the worker account under any server umask, so indexing no longer fails with `EACCES` under umask 0077.
