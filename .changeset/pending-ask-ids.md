---
"@schlessera/brain-ui-server": minor
---

Breaking change before 1.0 (#2773). The host rejects a duplicate pending request ID across all four ask tools and turns, including questions still awaiting a late answer or whose late answer has not reached the backend. Same-turn retries of `ask_user` and `ask_user_list` can no longer replace the first call. Keep its original promise and use a fresh tool-call ID for a different question. Answer delivery retries keep their existing IDs.
