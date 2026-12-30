---
"@schlessera/brain-ui-server": patch
---

Chats deleted by an earlier version now give up their attachments and unsent text: the host finishes their cleanup at the next start, and the files go after the usual seven days (#6616).
