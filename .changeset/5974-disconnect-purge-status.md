---
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

`brain google status` and `GET /api/status` now say whether a kept Google disconnect finished its purge. Their `disconnect` field gains `purge`: its `state` is `complete`, `unfinished` or `unknown`, and `confirm` lists where to confirm the disconnect again. The CLI adds the same in words. Before, only a refused `brain google connect` said so.
