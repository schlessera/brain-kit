# A message's send time reaches the model only when it is news

**2026-12-17, [#5713](https://github.com/schlessera/brain-kit/issues/5713).** Applies rule 5 of
[provider-history.md](provider-history.md) and its "new facts in the new tail" ruling (#2047) to the time a user
message was sent. That record is unchanged.

## Decision

A user message carries one host-context line naming when it was sent, `sent: 2026-07-12 09:14 +03:00`, only when
that time is news:

- on the chat's first user message;
- when its local date differs from the date of the chat's last delivered user message;
- after a gap of at least one hour (`SEND_TIME_GAP_MS`) since that message;
- on any delayed delivery: a retry of a failed turn, or a follow-up that waited in the session queue. The delayed form
  keeps the **original** send time and says when and why it arrived late, for example
  `sent: 2026-07-12 09:14 +03:00 (delivered 15:20 after a retry)`.

The rule lives in `export function sendTimeNews` (`packages/ui-sdk/src/server/send-time.ts`), so both backends apply
the same one.

## Why this fits rule 5

Rule 5 lets a new fact reach the model once, at the end, and forbids restating it every turn. The Claude runtime
already tells the model the current date, so a time on every message would be a restatement. Each case above is a
fact the model does not have: when a chat began, that a day or an hour has passed since the last message, or that a
message was written earlier than it arrived. The line is added to the new user message only, after the changed facts,
and is never added to an earlier one or to the system prompt, which rule 2 keeps free of time.

## How it is carried

- **The host stamps the time.** `handleChatMessageFrame` (`packages/ui-server/src/ws/handlers/chat-message.ts`)
  records the host's receipt time before anything else; a client's claim is never read. A queued follow-up keeps that
  time (`sentAt` on `export interface QueuedFollowUp`, `packages/ui-server/src/ws/turns.ts`), and `turnRequest`
  (`packages/ui-server/src/ws/session-run/backend-entry.ts`) passes it on `StartTurnRequest.sendTime`, marked delayed
  for a manual retry or a queued entry.
- **A retry never stamps the retry time.** `handleChatMessage` (`packages/ui-server/src/ws/run-session.ts`) takes a
  retry's time only from what its caller passes. Today a retained request stores none, so a retry carries no line and
  invents no time. #5692 adds the stored time and passes it there.
- **One-shot, never a delivered fact.** `prepare` (`sessionPromptContext`,
  `packages/ui-sdk/src/server/session-prompt-context.ts`) adds the line for this turn only. It never enters the
  delivered facts, so a later turn without it adds no `No current host notice` withdrawal. The chat's last send time
  (`sent` in the stored prompt context) moves only when a turn's first acknowledgement proves the model received it.
- **The user's zone, or UTC.** The time is rendered in the zone the client reported (`ClientEnvironment.timeZone`,
  validated against the platform's zone database). With none, it is UTC with an explicit `+00:00`; no zone is guessed.
- **Replay and titles are unaffected.** The turn's original text is stored with structured ownership, so history,
  the handoff card (`parseHandoffText`) and Claude's display title (`stripHostContextFromTitle`,
  `packages/ui-backend-claude/src/host-context-title.ts`) never see the line.

## Origins

| Origin                                 | Line                                                                                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typed or dictated message              | By the rule                                                                                                                                               |
| Voice turn                             | By the rule, from the time the host admitted the request; one that waited behind a running turn takes the delayed form                                    |
| Handoff destination's first message    | Yes: it is a chat's first message                                                                                                                         |
| Retry of a failed turn                 | The delayed form with the stored original time; none when no time was stored                                                                              |
| Queued follow-up                       | The delayed form                                                                                                                                          |
| Follow-up injected into a running turn | None: it reaches the model at once, inside a turn already under way ([#6393](https://github.com/schlessera/brain-kit/issues/6393) asks whether it should) |
| Scheduled or autonomous turn           | None: no user sent it, and it has no prompt context                                                                                                       |
| `ask_user` answer message (#5691)      | By the rule, as any user message                                                                                                                          |

## Rejected

- **A time on every message.** It restates what the runtime already says and costs tokens on every later turn.
- **A time in the system prompt or its append.** Rule 2 forbids it.
- **Recognising the line by its text.** Replay keys on stored ownership, as #2047 requires; display-text recognition
  would corrupt a user's lookalike.
