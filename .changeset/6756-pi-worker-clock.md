---
"@schlessera/brain-backend-pi": patch
---

Isolate the Pi worker setup timer in cancellation tests. Worker initialization retains its 30-second limit and waits for stream release on failure.
