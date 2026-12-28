---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-backend-pi": minor
---

The agent can see a photo set of any size (#6584). A set of up to four photos is sent as its photos. A larger set gets contact sheets when it is finished: pictures of up to 25 photos in number order, each with its number at the top left. Up to four sheets go with the message as images, within the limits every message has, and the agent is told where the others are. The message describes a set in one entry whose size does not depend on the number of photos: how many there are, which numbers are missing, which sheets were sent, and how to open a photo by its number. Sheets are stored with the set and count towards the storage. Changing a photo removes the sheets that show it, and finishing the set again draws only what is missing. A client reads the sheets back after a reload, and none of the photos. `PhotoSetSummary` gains `sheets`, `missing` and `inline`, `ChatImageAttachment` gains `photo` and `sheet`, and there are two routes to store and read a sheet. A message that waits, the receipt of a retry, and a message read again after a reload count only the pictures the user attached. On Pi, `read_file` now shows a JPEG, PNG, GIF or WebP file to the model as an image; before, it returned the file's bytes as text. Nothing on screen takes a photo set yet, and messages without one read as before.
