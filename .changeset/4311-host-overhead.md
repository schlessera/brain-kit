---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": minor
---

A running turn now says what the host is doing around the model's own work: getting ready, starting the agent, reading the conversation, recording changes and finishing up. The `status` frame carries an optional `phase`; a phase shows only after a short wait, screen readers hear one that lasts, and Send says why it waits while a turn is being finished. A message sent just before the result of the turn before it arrives keeps its own open reply: that result, and any failure or notice in it, goes to the turn it belongs to.
