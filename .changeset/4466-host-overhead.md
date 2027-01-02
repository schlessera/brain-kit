---
"@schlessera/brain-ui-server": patch
---

A broken `.git/hooks`, `.git/info` or `.git/modules` no longer hides the brain CLI's version from startup, so a host with `versionRequirements.brainCli` boots and its minimum is still enforced. A checkout whose `.git` has no config is no longer refused for a target it does not use. When a target does refuse an operation, the error names it.
