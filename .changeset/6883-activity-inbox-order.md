---
"@schlessera/brain-ui-server": patch
---

The polled Activity inbox (`GET /api/activity/inbox`) reads only unacknowledged items through an index instead of sorting the whole notification table. Items with equal times now have a defined order: the newer row is listed first.
