---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": patch
---

Open chats with at least 300 messages on their newest 100. Earlier messages load on demand, with full replay on older hosts and on reconnect. Loading earlier steps keeps each pending question and its unsent choices together. A failed turn checks earlier messages before offering a one-click retry on another profile.
