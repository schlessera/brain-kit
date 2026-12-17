---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

The model is now told when a message was sent when that is news (#5713): on a chat's first message, on a new local date, after a gap of an hour or more, and on a delayed delivery, which keeps the original send time and says when it arrived (for example `sent: 2026-07-12 09:14 +03:00 (delivered 15:20 after a retry)`). The host stamps the time it received the message, renders it in the client's time zone or in UTC with `+00:00`, and adds it once to the new message's host context; it never enters the system prompt or an earlier message. A retry of a request stored without a send time carries none. `StartTurnRequest` gains `sendTime`, the session prompt context's `prepare` takes it as an optional third argument, and `sendTimeNews`, `formatSendTime`, `SEND_TIME_FACT`, `SEND_TIME_GAP_MS`, `TurnSendTime` and `SendTimeMark` are exported from `@schlessera/brain-ui-sdk/server`, all `@experimental`.
