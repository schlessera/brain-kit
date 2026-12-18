# A question not answered promptly ends its turn

**2026-12-09 and 2026-12-17, maintainer rulings on [#5691](https://github.com/schlessera/brain-kit/issues/5691)**
(the grace-window hybrid, then option O2 for how the turn ends). For asks that
defer their answer, this supersedes the section "A question whose turn ended
(#3356)" of [answer-delivery.md](answer-delivery.md#a-question-whose-turn-ended-3356).
That section still holds for a question a cancel, a host stop, a revoked
principal or the hard turn limit ended while the model was working.

## The problem

An ask held its turn open until the answer came: the worker, the concurrency
slot and the inference relay stayed taken while the owner was away. The hard
turn limit then always fired on an unanswered question, so an ordinary
question ended as a timeout, an interrupted tool call and relay connection
errors, and the late answer arrived after the runtime's own `No response
requested.` instead of as an answer.

## Decision

**A grace window, then the next turn.** Each of the four asks (`ask_user`,
`ask_user_list`, `ask_user_rank`, `ask_user_form`) waits up to
`ASK_GRACE_WINDOW_MS`, two minutes (`packages/ui-sdk/src/tool-contracts/ask-deferral.ts`).
An answer in that time returns today's payload in the same turn. The window
always ends before the turn's hard limit, with room for the closing reply. Otherwise the
ask returns the fixed `ASK_DEFERRED_PAYLOAD`, the question becomes an awaiting
question, and its answer starts the chat's next turn.

**The model ends the turn, guarded and backstopped (O2).** The deferred result
tells the model to end its turn now, and on the clean path it does: the
session ends on the model's own reply, so the resumed transcript holds no
synthetic entry. Once an ask deferred, every later tool call in that turn is
denied before it runs with the fixed `ASK_DEFERRED_GUARD_REASON`. If the model
calls a tool anyway, that batch ends the turn: `PostToolBatch` `continue:
false` on Claude (`createAskDeferral`, `packages/ui-backend-claude/src/ask-deferral.ts`),
a refusal marked `terminate` on pi (`createPiAskDeferral`,
`packages/ui-backend-pi/src/ask-deferral.ts`). Only that backstop path may
leave the runtime's `No response requested.`, which history already replays
as a status. A sibling call in the batch that deferred still runs: the guard
knows that batch by its tool call ids, not by timing. The turn's outcome is an
ordinary completion: never a timeout, a cancellation or a host stop, and it
leaves no host-stop note (#5690).

O1, a host stop on the ask itself, was rejected: the 2026-12-17 spike showed
that every such stop makes the runtime write `No response requested.` on
resume, an assistant turn the model never wrote, into provider history. O3,
the model stopping with no guard, was rejected because nothing would bound a
model that keeps working. The cost of O2 is one extra model request per
deferral, on a cached prefix.

**The late answer is a message, not a tool result.** The host settles the
awaiting question at most once, through the existing receipts
(`handleAskAnswer`, `packages/ui-server/src/ws/ask-answers.ts`), and sends the
answer through the composer's ordinary admission, as the answering account.
Its text is `askAnswerMessage`: a fixed label, the request id (the ask's tool
call id), the kind, and the answers as JSON keyed by question position
(`q1`…), item id or node id. It never quotes the model's question: the model
has it in its own tool call, and the text may carry injected content. Each
tool result is written once, so history stays append-only. The host records
the message's source as `ask_answer`, which a client cannot claim, and the
client rebuilds the answered card from it after a reload (`joinAskAnswers`,
`packages/ui-react/src/lib/ask-answer-join.ts`).

**Who still blocks.** A voice or other host-work turn, a subagent's ask and a
backend that does not mark its ask `deferrable` keep the blocking ask: a
subagent's Task call would otherwise be left without a result. Claude hook
input names `agent_id` only inside a subagent, which is how its asks are told
apart.

**How long the card stays answerable.** The awaiting question takes its answer
until a later ask in the chat, the end of a later turn there (an ordinary or
queued message sent instead starts that turn, never joining the turn that
asked), a dismissal, a handoff or the chat's deletion. Then
it ends, and its card offers Send as message as #3356 does. A handoff does
not carry it; the drafted summary says, in fixed words, that a question stayed
behind. The host re-sends an awaiting question on reconnect and resume,
marked `awaiting`, bound to the turn that asked.

## What this does not change

The hard turn limit, approvals and permission prompts, scheduled and
autonomous turns, and the receipt rules of answer-delivery.md. The deferred
result and the tool descriptions are fixed text; changing the descriptions
changed every session's tool prefix once, on upgrade, which the ruling
accepted.
