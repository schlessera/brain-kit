---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

A chat is now told once that turn temp from its previous answer is gone (#5715). The first time a hosted turn ends with entries left in `/tmp` or `$BRAIN_WORKER_SCRATCH`, the next turn's host context carries one short fact naming how many there were and up to three of them; no later turn of that chat repeats it, a server restart included. The places the host and the agent runtime make for themselves do not count, and only names of plain characters are shown. The session prompt context gains `queueOnce` (`@experimental`) for such once-per-chat facts: delivered after the changed facts, latched when the turn carrying it is acknowledged, and never added to the delivered facts.
