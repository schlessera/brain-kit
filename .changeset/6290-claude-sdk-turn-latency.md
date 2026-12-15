---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-sdk": patch
---

Optimize Claude backend and UI SDK turn lifecycle latency: single-pass worker-state copy-out across `prepareCopyOut` and `persist`, tail-first context acknowledgement scan, raw-buffer task-notification pre-filter, stat/content-verified runtime probe cache, per-turn Bash outward classification cache, shared loopback OTLP title-usage hub, `sessionPromptContext`/`sessionReplay` hot-path short-circuits, delimiter-sliced SSE usage parser, and zero-spawn `rtk` absence check.
