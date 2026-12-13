---
"@schlessera/brain-ui-server": patch
---

On a pi turn, a Gmail tool's result takes no journal observation of its own when the worker proves the call ran in the host's handler (#6042). Each of the six Gmail tools, writes included, changes only Google and host-private state outside the brain, so its end holds no turn's host effects and does not keep later proven reads observed. A Gmail call without that evidence, and every Claude call, is observed after its result. The per-tool argument is in `docs/decisions/gmail-tool-observation.md`.
