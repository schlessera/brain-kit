# A deferred question's two follow-up gaps

**2026-12-18, scoped on [#6497](https://github.com/schlessera/brain-kit/issues/6497)
and [#6498](https://github.com/schlessera/brain-kit/issues/6498).** This
refines [deferred-questions.md](deferred-questions.md) in two places, which it
supersedes: "every later tool call in that turn is denied" and "the end of a
later turn" in "How long the card stays answerable". Everything else in that
record stands.

## A message sent before the ask keeps its tools (#6498)

A message the owner sent into the turn before the model asked is read by the
model only after the deferral: Claude Code hands it over beside the deferred
tool result, pi once the model would stop. The model then replies to that
message, so the guard does not refuse it:

- **Claude.** A deferral arms neither the guard nor the backstop while a
  follow-up the turn took is still unread (`createAskDeferral`,
  `packages/ui-backend-claude/src/ask-deferral.ts`; `undelivered`,
  `packages/ui-backend-claude/src/turn-input.ts`).
- **pi.** A user message delivered after a deferral stands the refusal down
  (`createPiAskDeferral`, `packages/ui-backend-pi/src/ask-deferral.ts`).

A later deferral in the same turn guards again, and a tool the model calls
after a deferral on its own is still refused and ends the turn. The question
still awaits its answer either way.

## A lost late answer gives the question back (#6497)

`accepted` means the chat took the answer as its next message, not that the
model read it. When the answer leaves before its turn reaches the backend
(Stop or a closing slot drops it, its sender is revoked, its run fails first),
the question awaits again (`lateAnswerDelivery`,
`packages/ui-server/src/ws/ask-answers.ts`). It comes back once the chat has
finished every turn received before the answer, and the end of such a turn
does not end it: the owner answered before that turn ended. A turn received
after the answer still ends it, as before. If a later ask, a handoff or the
chat's deletion ended the question while the answer was in flight, it does
not come back, and the sender's login is told `closed`/`ended`.

## What this does not change

The grace window, the deferred result's text, the late answer's message, the
receipts' meaning for an answer that reached the backend, and the voice and
subagent exceptions.
