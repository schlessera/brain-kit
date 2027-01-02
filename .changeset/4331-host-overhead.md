---
"@schlessera/brain-ui-server": patch
---

The turn journal no longer mistakes one turn's files for another's: content moved out of a checkout stays counted while its old checkpoint is held, a file that cannot be kept marks only the turns that would keep it, and an inspecting turn neither pins checkout content nor appears as a participant in a checkout's changes.
