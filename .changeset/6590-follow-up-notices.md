---
"@schlessera/brain-ui-react": patch
---

What is said about a moved or deleted follow-up is right in two rare cases (#6590). When the text of a follow-up is being edited as the agent takes it, a move of another one is announced with the number its row has in the list. When too many requests were sent at once and more than one change was waiting for an answer, no follow-up is named as refused for certain, and each chat keeps its own notice until it is dismissed or the host has answered.
