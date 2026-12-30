---
"@schlessera/brain-ui-server": patch
---

Fixed the first reads of a new chat answering as if it did not exist. A chat is announced before its catalog row is stored, so its owner's network grants, Google read grants, Google undo list and safety history could be refused for a moment, leaving the chat policy unavailable until a manual refresh. Those reads now wait for that chat's own row, for at most 10 seconds, and then make every access check again. A chat's safety history also no longer waits for other chats' pending writes: a stalled write in one chat could leave every other chat's policy loading until it finished.
