---
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

Owners can review and delete a chat from its Sessions menu. The Sessions header keeps unfinished requests across reloads. Check now reads the original request without sending it again. A confirmed retirement clears that chat's local copies and stops queued work. Saved files, effects, provider copies and backups remain. An older backup can restore the chat's text on the host, but devices that saw the deletion may still hide it. Offline devices can keep copies until they reconnect.

When a page locks before a deletion is answered, signing in again keeps that chat hidden until the host has said which login this is and answered for it.

When another login takes over an open page, an unfinished new chat leaves the view. It comes back once the same login returns or the host confirms the same account.

With `ALLOWED_ORIGINS` set, the host now allows the headers that chat deletion and composer file uploads send from another origin.

After a reconnect, live voice restarts only once the host confirms its chat. Until then the voice field says it is paused and offers Check again and End.
