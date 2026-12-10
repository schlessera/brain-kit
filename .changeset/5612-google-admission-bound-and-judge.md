---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-host-runtime": patch
---

**A model request refused at its admission waits for its Google audit line no longer than 30 seconds, a turn's Google read answer is bound to the connection it was chosen under, and the extraction judge keeps why it could not read a chat's marks (#5612).**

- A model request refused at its admission because its chat holds Google results waits for the refusal's `google_call` line at most 30 seconds, and no longer than the request or its turn; only that wait is bounded, never the owner's warning card before it. A line still unsettled then leaves the request refused, nothing having been sent, frees its place in the inference relay, and is reported: the host logs it, and the relay's refusal event carries `recording: "unsettled"` as it does for a refusal at dispatch. The turn's own relayed requests wait this way. A turn no relay carries, and the model lent to pi's web search, wait at most the same 30 seconds and no longer than their turn, never ended by the lent model's own request, and only the host's log reports one answered first.
- A turn's allowing answer to Google's read approval is also withheld with `reason` `stale_authority` when the Google connection changed while its request waited for its token: the generation the home's connection marker names, which every reconnect moves, is compared again just before the answer leaves.
- When the extraction judge cannot read the Google marks of the chats a turn's history carries, it still sends nothing, and now keeps the cause as the `google_mark_unreadable` governance event with the new `read` value `extraction_judge`, once per chat while that chat is among the most recent the host recorded.
- The judge stays refused in every chat that holds Google results, confirmed or not: the owner's training confirmation names the model provider of the chat's turns, never the judge.
- A refusal at the inference relay's dispatch boundary no longer keeps its 30-second wait timer after it is answered, and a record that had already settled is reported settled even when its request ended first.
