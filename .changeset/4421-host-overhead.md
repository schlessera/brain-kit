---
"@schlessera/brain-ui-server": patch
---

A turn's journal holds are timed on the same clock as the rest of that turn, so a clock correction during a turn no longer places one outside it, and an interrupted turn whose last observation was a hold closes at that hold instead of before it.
