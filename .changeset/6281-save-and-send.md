---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A message starts one round trip sooner (#6281). Send now saves the message and hands it to the host in one frame instead of waiting for the save before sending. The message is still stored before it is sent, a refused one still comes back, and one whose answer was lost is never sent again by itself. Older apps and older hosts work as before.
