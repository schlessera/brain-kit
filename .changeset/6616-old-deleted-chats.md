---
"@schlessera/brain-ui-server": minor
---

Chats deleted by an earlier version now give up their attachments and unsent text: the host finishes their cleanup at the next start, and the files go after the usual seven days. If a deleted chat's cleanup fails, the cause is kept as the governance event `chat_cleanup_failed`, where the owner can still read it after an update (#6616).
