---
"@schlessera/brain-ui-react": patch
---

A message whose acceptance was lost with the connection no longer makes the app save its draft again and again (#6771). The message stays, marked as unconfirmed, with Check and Send again, and what is typed next is saved in the same chat. A message that was not stored yet is no longer lost when its draft was deleted elsewhere in the meantime.
