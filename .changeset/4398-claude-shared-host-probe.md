---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": patch
---

Hosted Claude turns now share one fresh single-turn worker-host qualification probe between `ui-server` admission and Claude's default turn-runner check when canonical brain identity, turn identity, mode, worker identity helper configuration, worker limit configuration, and probe options all provably match (#4398). Matching hosted Claude turns drop from three host probes to two while keeping Claude's worker-launch probe unchanged with the worker's own `restricted`, `stateBytes`, `turnTempBytes`, and `profile` allowances, and leaving Pi unchanged. Standalone, mismatched, absent, expired, aborted, or changed-configuration turns qualify afresh, and any launch failure invalidates the handoff and records an immediate real re-probe without blindly retrying the payload.
