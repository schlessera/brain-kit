---
"@schlessera/brain-ui-server": patch
---

Collecting unused journal objects syncs their directory once for the whole list instead of once per object, so the one-time index purge and large expiries no longer slow down with disk sync latency.
