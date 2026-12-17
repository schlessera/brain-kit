---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
---

A shell call's tool result now names the Network approval cards its connections raised (#5710). When a Claude `Bash` or Pi `bash` call returns, successful or not, the host appends one fixed note naming each card's host and whether it is still pending, withdrawn or answered, so the agent no longer tells the owner that no approvals are pending while cards are on screen. Overlapping shell calls get a count instead of hosts. `BackendBridge` gains the optional internal `shellNetwork` member that carries it.


A Network card for an outward host (one listed in `outward.hosts`) is now withdrawn as `operation_cancelled` when the connection that asked for it closes, as the tainted-destination card already was (#5688). Before, a worker command that exited left that card on screen until the turn ended.
