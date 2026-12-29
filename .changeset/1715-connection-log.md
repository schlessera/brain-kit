---
"@schlessera/brain-ui-react": minor
---

Keep a bounded log of this tab's connection evidence: socket opens, losses and failed attempts with their close codes, the host probe's answers, the browser's network hint, and time in the background. It holds the newest 200 events in memory only, keeps no message, address or account, and marks a loss found after a return to the page as unseen until a message or pong proves the socket alive.
