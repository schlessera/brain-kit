# A result's hold is taken with the next model request

**2026-12-29, [#4292](https://github.com/schlessera/brain-kit/issues/4292)** (maintainer ruling of
2026-11-20, Option A), with the admission measurement of
[#4293](https://github.com/schlessera/brain-kit/issues/4293). Supersedes *when* the hold is taken in
[governed-writable-workers.md, "Per-result observation schedule"](governed-writable-workers.md#per-result-observation-schedule--2026-10-25-2834)
(#2834). Which results are observed, what an observation records and every other schedule there are unchanged.

## Decision

> Keep a synchronous observation at every write-capable or unproven result. The hold may be taken when the turn's relay has fully accepted the next inference request and is about to dispatch it, instead of when the result is handled, provided the stop is confirmed before dispatch. The upstream response then overlaps the unchanged hold. A missing or ambiguous request, a pending sibling call, an unknown writer or an interruption takes the immediate path. Each required observation, its attribution, its durability and its terminal accounting are preserved. One inference request may therefore be sent before the observation's scope verdict is known.

## How it holds

- **The stopped worker is the gate.** The relay delivers into a socket that nobody reads while the worker is
  stopped, exactly as it did for a request already in flight under the old schedule. No response is gated in the relay,
  so no path past such a gate exists. What the relay must guarantee is that nothing answers a *running* worker while an
  observation is armed.
- **One claim.** `take()` (`export function createDeferredHolds`, `packages/ui-server/src/brain/deferred-hold.ts`)
  removes the armed observation and takes its hold in one synchronous step. The dispatch, any answer the relay gives
  without sending, a tool's start, a worker's admission, every other hold or queued journal operation, a turn's
  failure or end, the journal's close and the fallback timer all call it. Whoever comes later finds nothing armed, so
  no observation runs twice and no two are merged.
- **Dispatch asks last.** After the final admission the relay calls `dispatching()` and, when it may send, sends in
  the same tick (`resultHold?.dispatching()`, `packages/host-runtime/src/server/inference-relay.ts`). The worker's request
  has been read whole by then, so it is never stopped in the middle of writing it.
- **A confirmed stop, or the old order.** The request may precede the verdict only when every active turn's live
  workers confirmed their stop (`stopped(turnId)`, `packages/ui-server/src/brain/turn-scope.ts`). Otherwise it waits for
  the observation to commit, is admitted again and then sent. A stop that failed ends its turn, and an observation that
  failed refuses the waiting request.
- **One request.** A second request of the turn waits for the verdict too.

## When the hold is taken at the result, as before

`deferrable(turnId: string)` (`packages/ui-server/src/brain/turn-journal.ts`) says no when:

- any call of any active turn is still pending (a sibling, a subagent's parent, another session's);
- another active turn ran a call whose effects may outlast it;
- the turn has a model request in flight, whose response could reach the running worker;
- the turn's relay has sent nothing yet, so nothing shows that its requests pass there;
- the result belongs to no call the journal saw start;
- a hold is already in progress, the turn is paused at a cap, or its journal has failed.

A result whose request reached the relay first is in the third group. When that request was already sent, the
order is what it was before this decision.

## What a cap may be overshot by

An observation finds `files_changed`, `turn_bytes`, the index capacity, a checkout's fixed ceiling and the free-space
floor. For each, one model request may have been sent, and paid for, when the cap pauses the turn. `tool_calls` is
counted when a call starts and `minutes` at every check, so neither depends on this. The receipt is recorded and the
worker stays stopped, so the response is not read. The owner's Continue waits for the committed receipt before the
worker resumes. While a turn is paused its relay sends nothing, and it resolves the credential of a waiting
request only after the pause.

The worker runs unobserved from its result until the dispatch, or for `DEFERRED_HOLD_MS` (100 ms). The periodic
observation already allows 15 seconds of that.

## What is not covered

The runtime's own HTTP answers (`100 Continue`, a malformed request's 400, its 413 far above the relay's own body
limit) are written before the relay sees the request. They carry no model output and start nothing, and the fallback
still takes the hold.

## Admission does not absorb the saving (#4293)

Each inference request joins the turn's submitted egress records twice (`const settleRecords`,
`packages/ui-server/src/brain/turn-egress.ts`). The turn egress, relay and write worker were measured without any
hold, with the write queue idle, busy with fsynced commits, and busy with commits of 40 ms as a loaded host has.
Medians of the first and the final fence, in milliseconds after the previous response ended:

| Queue | 10 ms | 50 ms | 500 ms |
| --- | --- | --- | --- |
| idle | 1.3 / 0.1 | 1.2 / 0.1 | 1.2 / 0.1 |
| fsynced commits | 1.2 / 0.1 | 1.3 / 0.1 | 1.2 / 0.1 |
| 40 ms commits | 16.4 / 0.0 | 1.2 / 0.1 | 1.5 / 0.1 |
| 40 ms commits, join removed | 0.7 / 0.1 | 1.1 / 0.0 | 1.2 / 0.0 |

The join costs something only when the next request arrives sooner than one commit after the previous response, which
needs a tool that takes no time. It is kept as it is: a record that failed must stop the next request, and that is
known only once the record has settled, so no submitted record can be left out.

## Alternatives rejected

- **Gating the response in the relay** ([#4395](https://github.com/schlessera/brain-kit/pull/4395), closed). Four
  reviews each found another path past the gate, because every answer, chunk and runtime reply had to be caught.
- **Refusing a request whose stop is not confirmed.** The runtime would fail the turn. Waiting restores the old order
  and loses only the saving.
- **Holding only the next tool launch.** A background writer would run free for the whole observation.
