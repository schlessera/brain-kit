---
"@schlessera/brain-ui-server": patch
---

`GET /api/status` answers without waiting for a `brain module list` launch on every request (#5698). Its `contentRenderers` are read through the module metadata cache, warmed once after boot without delaying readiness. Concurrent requests share one lookup that runs for the app's lifetime, even before the metadata cache can coalesce a cold read, so a client that disconnects cancels nothing for the others. A failed lookup omits the field and is retried after 30 seconds instead of on every request, or at once after a module change, and is logged once until a lookup succeeds again. The `contentRenderers` wire shape is unchanged.
