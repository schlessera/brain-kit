---
"@schlessera/brain-ui-kit": patch
---

The hover hints on `StatusIndicator` and `TranscriptQualifiers` never appear less than 300 ms after the pointer reaches the control. The delay now starts when the pointer arrives instead of when it leaves the previous element, and a timer that runs early waits for the rest. A `StatusIndicator` whose operations empty during a hover no longer shows its hint by itself when they return (#6857).
