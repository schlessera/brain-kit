---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-host-runtime": patch
---

A question nobody answers within two minutes now ends its turn, and the answer starts the next one (#5691). Before this, an unanswered `ask_user`, `ask_user_list`, `ask_user_rank` or `ask_user_form` held its turn's worker, slot and relay open until the hard turn limit fired, and the late answer arrived after an interrupted tool call and the runtime's `No response requested.`.

An answer within the grace window (`ASK_GRACE_WINDOW_MS`) returns exactly as before. Past it, the ask returns the fixed `ASK_DEFERRED_PAYLOAD`, the model ends its own turn, and the turn completes normally: no timeout, no host stop. Once a question deferred, any further tool call in that turn is refused before it runs, and a batch of such calls ends the turn, on Claude and pi alike; a sibling call in the same batch still completes. The card shows "Waiting for your answer" instead of an ended question. Its Submit settles the question once, through the existing receipts, and the host sends the answer as the chat's next message, keyed by request id and question position, item or node id, never quoting the question. A reload rebuilds the answered card from that message. The card stays answerable until a later ask, the end of a later turn, a dismissal or a handoff, whose drafted summary says a question stayed behind; then it offers Send as message as before. Voice turns, other host work and subagent asks keep the blocking ask.

Additive contract: the deferred tool result, `awaiting?: true` on the four re-sent ask request frames, `MessageSource` `"ask_answer"` (host-written only), the optional `AskOptions` on the four `BackendBridge` asks and handlers, and the new `tool-contracts` exports. The four ask tool descriptions and the sandbox note's time-limit line gained one fixed sentence each, which changes every session's tool and instruction prefix once, on upgrade.
