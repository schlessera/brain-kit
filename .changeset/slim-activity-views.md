---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
---

Reduce live activity traffic for collapsed tools. Expanded rows load recorded input and output on demand, refreshing the changed tool without polling the whole run. The running list shows current steps without loading tool bodies. Opening a run keeps its trace live.
