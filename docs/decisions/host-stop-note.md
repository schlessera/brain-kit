# A stopped turn's account reaches the model once, in the new tail

**2026-12-17, [#5690](https://github.com/schlessera/brain-kit/issues/5690).** Extends the categories of the "new facts
in the new tail" ruling (#2047) in [provider-history.md](provider-history.md) with one more: how the chat's previous
turn ended, when the host stopped it, the owner cancelled it or the host relay refused its model request. That record
is unchanged. Selected by the maintainer on 2026-12-09 on the issue.

## The problem

When brain-kit stops a turn, the Claude runtime writes its own words into the transcript the next turn resumes from:
a tool in flight reads "The user doesn't want to take this action right now", and a refused model request reads
"Failed to authenticate. API Error: 403 …". Provider history is append-only, so those bytes stay. The model's only
correction was a standing line in the system append that says a tool error is "usually" not a refusal.

## Decision

1. **The recorded reason names the stop.** A model request refused because its turn had already ended is recorded
   `cancelled` with `turn_cancelled` and answered with the 499 `Inference request cancelled` body, never
   `safety_changed`. The turn proxy checks the turn's own stop state before it classifies a safety refusal
   (`refuseSafety` in `startEgressProxy`, `packages/host-runtime/src/server/egress-proxy.ts`): its own stop, its
   signal, and the owner's cancel before the signal fires (`turnEnded`, passed as `cancelled` by
   `prepareRelayedEgress`, `packages/ui-server/src/ws/session-run/backend-entry.ts`). The host's own checks that run
   before it read the same stop first: the session binding join (`settleTurnSessionBinding`,
   `packages/ui-server/src/ws/bridge-session-binding.ts`) and the Google history gate (`prepareTurnEgress`,
   `packages/ui-server/src/brain/turn-egress.ts`). The snapshot
   (`AdmissionSafetySnapshot`) is unchanged: the turn's stop state is the proxy's to read, not a safety fact. A real
   change of safety, authority, policy or scope during a live turn still records `safety_changed`.
2. **A tool whose result is the relay's refusal shows the host's account.** WebFetch's own model call, for example,
   can be refused by the turn's relay. Its `tool_result` frame carries `hostRefusal`, the host's sentence
   (`hostRefusalMessage`), and the tool card shows it. The marker needs both: the result in the relay's words
   (`inferenceRefusalText`), and the turn relay's own record of a refusal answered while the call was in progress
   (`RelayRefusalLog`, `packages/ui-backend-claude/src/relay-refusal-log.ts`). A result that names a refusal's identity
   binds only that refusal, and only if it also repeats that refusal's message and status; one that names none binds a
   refusal only when no other call was in progress as it was answered. Text alone never sets it, since a fetched page
   can repeat the words. A refusal for want of a usable credential (`Inference credentials unavailable`) marks
   nothing: it is a real sign-in failure, and the runtime's words for it are true. The record is read,
   never spent, so the turn's own failure keeps its evidence. The text the runtime received is never rewritten.
3. **The next turn carries one host note.** After a turn ends that way, the chat's next turn's new user content carries
   one `previousTurn` line (`previousTurnNote`, `packages/ui-server/src/ws/stop-note.ts`):
   - **Host stop**, the turn's time limit included, or an abort that was not the owner's: names the cause (a
     `HostStopCause`, the time limit, or a scope or budget stop in the host's own words, never an error's text) and the interrupted tool calls, and says the
     owner did not refuse those calls and that no credential failed, the latter even when no call was interrupted.
   - **Host refusal**: says the host relay refused the previous turn's model request, quotes the host's own refusal
     sentence when the failure carried exactly one `hostRefusalMessage` gives (`isHostRefusalMessage`), and says the
     authentication error came from that refusal, not a credential, only for an admission refusal (403) or a
     cancellation (499): the relay also refuses when it has no usable credential. It does not say the owner refused
     nothing: a Google history refusal can be the owner's own choice.

   The disclaimer covers only what the host caused, so an owner's real denial earlier in the turn is not disowned.
   - **Owner cancel**, including the owner's Stop at a scope limit (`SCOPE_STOPPED_BY_OWNER`): "The owner stopped
     the previous turn. Do not resume the interrupted calls unless asked." It never says the owner did not refuse
     them.

   A host stop outranks a cancel that landed while it unwound, as the turn's outcome does. Between the owner's cancel
   and a scope or budget stop, the one whose error aborted the turn first keeps its cause (`stopCause`); the time
   limit fires only while nothing ended the turn, so it outranks a later cancel. A turn that ends any other way, a
   deferred ask's included (#5691), and a turn stopped before it reached the backend, leave no note; a pending
   earlier note stays. A stopped turn that carried a pending earlier note and in which the model never answered may
   have delivered that note or not, which only the backend's owned store knows: the next turn's request carries both
   notes, each under its own identity (`StopNote.earlier`, numbered `earlierTurn` lines, oldest first, at most
   `EARLIER_NOTES_KEPT`), and the store skips each it delivered. The time limit names the stop only when it came first: a scope or budget stop that aborted the turn
   first keeps its cause, though it leaves the limit armed.

## How the note is carried

- **Once, by ownership.** The host keeps the note, named by the stopped turn's id, for the chat's next turn requests
  (`setStopNote`, `peekStopNote` on the coordinator) and hands it over as `StartTurnRequest.hostNote`. It settles the
  note (`settleStopNote`) only once the model answered in a turn that carried it (text, thinking or a tool call),
  so a turn whose backend rejected or failed before the model saw the note offers it again. The Claude backend queues it in the session's owned prompt context (`queueNote` on
  `sessionPromptContext`), which adds it after the changed facts until a turn carrying it is acknowledged, then drops
  it and remembers its id, so a note offered again reaches the model once. An acknowledgement clears only the notes
  its turn carried, by id, so a second stop in the same words stays pending. The key is never latched, so a later
  stop in the same chat has its own note. Replay returns the turn's original text by structured ownership, as for every new-tail fact, so a user's
  own lookalike survives.
- **Never in the append.** The system prompt and every earlier message stay byte-identical; the keyless guard
  (`packages/ui-backend-claude/tests/provider-history.test.ts`) checks the note's turn.
- **Interrupted calls** are the turn's top-level calls with no result, or whose result arrived as an error once the
  turn was stopped, unless the owner had denied that call on its card, whether or not its result arrived (`noteForStop` in `createEmission`,
  `packages/ui-server/src/ws/bridge-capabilities/emission.ts`). Only plain tool names are listed, never input or
  output; a name that is not one short token is listed as "another tool".
- **Released with the prompt.** The Claude backend queues the note only as its prompt is released
  (`assemblePromptContext`, `packages/ui-backend-claude/src/sdk-options.ts`), so a turn its settings gate refuses
  persists nothing.

## Limits

- The note waits in memory between the stop and the next turn's request. A host restart in that window drops it; the
  standing system-append line still applies. Once handed over, the backend's owned store keeps it across restarts.
  [#6405](https://github.com/schlessera/brain-kit/issues/6405) tracks keeping it durable.
- Pi ignores `hostNote`, and Pi's provider relay admission still records an ended turn's lost authority as
  `safety_changed`. Both are tracked in [#6401](https://github.com/schlessera/brain-kit/issues/6401).
