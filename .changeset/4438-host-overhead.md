---
"@schlessera/brain-host-runtime": patch
---

An inference relay records when its upstream's first read resolved even when that chunk is then refused for the egress budget, and parses an answer for token usage only when there is an egress record to put it on.
