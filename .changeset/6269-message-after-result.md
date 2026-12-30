---
"@schlessera/brain-ui-react": patch
---

A message sent just as the turn before it ends keeps its place (#6269). The end of the previous turn no longer closes the new message's reply, which left an empty answer above the real one, and a chat history still on its way no longer takes the message out of view.
