---
"@schlessera/brain-ui-server": patch
---

A Gmail or Calendar change still being recorded when a Google disconnect empties its stores no longer leaves a receipt or undo record behind, and is not sent. A chat's undo list no longer offers an undo or a Calendar review while Google is disconnected or its home cannot be read. A confirmed Calendar change stays listed as confirmed. A Google home that stops passing its placement check while it is being inspected no longer reads as connected, so no token is used.
