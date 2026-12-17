---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A message that failed on a provider limit can be retried on another profile in one click (#5692). The failure card of a `rate_limit` or `overloaded` turn whose request the host retained offers "Retry on <profile>" for each other runnable profile, another backend's first. A chat's first message goes to a new linked chat on that profile exactly as it was sent: text, images, track files and attached files. A later message opens the handoff review with the failed message attached below a draft that leaves it out, and no summary runs on the profile that refused it. The new chat's first message shows "Retried from <source chat>" and when the message was first sent, as the user's own message rather than a handoff card.

`chat_message.handoff` adds the optional `retryOfTurnId`, naming the source's retained failed turn. The host carries the retained request by server-side reference, never from the client, so the 4000-character handoff limit does not apply to it. It consumes the request exactly once across Retry and Retry-on, keyed by `handoffId`, and gives it back when the destination is refused before it exists. `server_hello.capabilities.handoffRetry` advertises the feature. `HANDOFF_RETRIED_HEADING` and `composeRetriedHandoffText` describe a reviewed Retry-on's first message.

The host now records when each retained request was first sent (migration `128_retry_sent_at.sql`). `result.retrySentAt` and `SessionHistoryMessage.retrySentAt` carry it beside `retryOfTurnId`, and Retry delivers the request with it. A Retry-on destination's replayed first message carries `retried: { offset, sentAt? }`. A request retained before this release has no send time and never takes the retry's time as one.
