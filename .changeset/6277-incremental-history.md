---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

Reconnecting to a chat no longer downloads its whole history again (#6277). The app tells the host which rows it already has, with a SHA-256 digest over them, and the host sends only the rows after them, or none when nothing changed. If any of those rows changed on the host, the whole history arrives as before. Clients and hosts without the `incrementalHistory` capability keep exchanging full histories.
