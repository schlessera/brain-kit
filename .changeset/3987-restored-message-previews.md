---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A message held before a reload is now sent with its image previews. Send reads the stored files again and rebuilds the previews first; if a file can't be read, nothing is sent and the message says why. Send again of a message whose file is no longer stored sends nothing and says why; the message stays unconfirmed, so Check and a late answer still settle it. A message whose preview keeps failing to load no longer retries without end: it returns unsent. Hosts supply the file records in the optional `DraftSnapshot.files` (#3987).
