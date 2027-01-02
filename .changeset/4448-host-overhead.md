---
"@schlessera/brain-ui-server": patch
---

Retry the closing record of a turn when journal storage refuses it, at the next turn, a repeated finish or idle maintenance, instead of leaving the turn open until a restart. A refused closing record no longer stops the workers of other running turns.
