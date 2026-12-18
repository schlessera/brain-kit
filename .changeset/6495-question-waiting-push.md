---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
---

A question nobody answers within its grace window now pushes "Question waiting" (#6495). The deferral raises one Activity notification intent of the new `question` kind for its chat, with fixed words that quote nothing the model or the owner wrote: every ask one turn defers shares it, a later turn's question in the same chat replaces it, and it is suppressed for delivery while the chat is watched. Its push links to `/#/chat/<sessionId>` under the tag `brain-question:<sessionId>`; `useHashRoutes()` opens that chat, and tapping the notice in Activity does too. The inbox item carries `kind: "question"` and `sessionId`, and `ActivityIntent` gains both. Migration 133 rebuilds `notification_intents` to admit the kind, keeping every intent. A completed chat turn still raises no notification.
