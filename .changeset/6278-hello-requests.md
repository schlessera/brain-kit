---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A returning app is ready sooner (#6278). It puts its first requests (the open chat, activity, inbox and safety history) into its hello, so the answers arrive with the host's greeting instead of a round trip later. It tells the host that it resumes its chat itself, so a chat with a running answer is replayed once instead of twice. An inbox the app already holds is continued from its last change instead of being sent again. Older apps and older hosts work as before.
