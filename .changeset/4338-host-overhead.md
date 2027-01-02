---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

A turn whose end time could not be read keeps its real outcome and reason. It ends at the latest time already recorded, and the new optional `endedAtLowerBound` says so. Before, the next server start marked it as interrupted.
