# Offer a new conversation before a long chat gets expensive to resume

**2026-12-09, maintainer ruling on [#5695](https://github.com/schlessera/brain-kit/issues/5695)**
(revised the same day after independent review). It adds a proactive entry to
the reviewed handoff of [session-handoff.md](session-handoff.md#decision-a-new-linked-session-seeded-with-a-reviewed-handoff),
which is unchanged, and shares its slot with the saved-state warning of
[#1679](https://github.com/schlessera/brain-kit/issues/1679).

## Problem

A chat that is never compacted re-reads its whole context with every message.
On one self-hosted instance a chat grew over about 600 turns from 84K to 720K
prompt-side tokens per request; roughly 79% of its cost was cache reads, and a
resume after the provider cache expired rebuilt about 700K tokens of cache.
The saved-state warning never fired: its allowance is a byte budget for
transcript storage, and an expensive chat can sit far below it. Compaction is
not the answer: [the provider-history rule](provider-history.md) forbids
rewriting an existing chat's history. The append-only answer is a new
conversation the user chose, which is what handoff already is.

## Decision

The client offers `Continue in a new conversation` beside the composer when a
chat has grown a step past its own starting size, or when such a chat's
provider cache has expired. The action opens the existing handoff sheet with
the source profile preferred. Nothing starts, archives or sends by itself, and
admission is unchanged.

- **The observation.** After each settled turn the host records the
  prompt-side tokens (input + cache read + cache creation) of the turn's final
  **main-thread** provider request, when the turn settled, and the cache
  lifetime the session last reported (`settleContextSize`,
  `packages/ui-server/src/ws/bridge-capabilities/emission.ts`). A subagent's,
  a title's or a helper's request is never the observation. It is stored on the
  host (`session_context_size`) and never enters the provider-facing
  conversation. `result` and the first replacing `session_history` frame carry
  it as `contextSize`.
- **The baseline** is the prompt-side size of the session's first main-thread
  request, whichever turn makes it, and never moves after. A turn that starts
  a session without a request (refused, or stopped at once) marks it pending,
  and the next request is the baseline. A session that predates this record,
  or whose backend reports nothing, has no baseline and stays unknown: no
  notice and no number. Every new Claude chat starts at about 82K tokens of fixed overhead
  ([#5697](https://github.com/schlessera/brain-kit/issues/5697)), so a fixed
  threshold would fire on every reopened chat; the step is relative.
- **Size trigger, re-arming.** The notice shows when the observation reaches
  baseline + 100K (`LONG_CHAT_STEP_TOKENS`), and re-arms at each doubling of
  the excess: baseline + 200K, + 400K, + 800K (`longChatStep`,
  `packages/ui-sdk/src/long-chat.ts`).
- **Idle trigger.** Only for a session at or above its current step, and only
  when its last settled turn is older than the cache lifetime observed for that
  session. Claude reports it in the usage's `cache_creation` 5m/1h split; a
  request that wrote both reports the shorter, because the newest prefix
  expires first (`mainRequestContext`,
  `packages/ui-backend-claude/src/stream-adapter.ts`). A session that never
  reported one uses 5 minutes (`CACHE_LIFETIME_FALLBACK_MS`). The idle notice
  shows on open, before the user sends. The client judges the age on its own
  clock: each frame says how old the observation is on the host's (`ageMs`),
  so a device clock that is off cannot call a warm cache expired.
- **Dismissal** (`Not now`) of either variant lasts for that session, across
  reloads, until the next step. Dismissals live in browser storage, like the
  saved-state dismissal.
- **A running turn is never idle.** Its own requests keep the cache warm, so
  while one runs the notice is at most the size variant.
- **Copy states the token figure, never money.** Size: "This chat re-reads
  about 720K tokens with every message. A new conversation starts from about
  80K." Idle: "The provider's cache for this chat has expired, so the next
  message re-reads about 720K tokens from scratch. A new conversation starts
  from about 80K." The starting figure is the session's own baseline
  (`longChatCopy`, `packages/ui-sdk/src/long-chat.ts`).
- **One notice with the saved-state warning.** When both apply, the long-chat
  notice shows and carries the saved-state sentence; one `Not now` dismisses
  both (`StateRoomNotice`, `packages/ui-react/src/components/chat/state-room-notice.tsx`).
- **Not in the session list.** Large or idle sessions are not marked there.
- **Storybook first.** The notice's states are a ui-kit story
  (`LongChatNotice`, `packages/ui-kit/src/conversation/LongChatNotice.tsx`).

## Not covered

Pi reports no context observation, so a Pi chat stays unknown. Its runtime
normalizes absent counters to zero, and a zero would be an invented number.

## Alternatives rejected

- **Fixed thresholds (150K, or 60K when idle).** The first ruling. Rejected
  after review: a 60K idle trigger fires on every Claude chat reopened after
  its cache expires, and 150K is reached after one pasted transcript.
- **The turn's cumulative usage.** `TurnUsage` sums every request of a turn,
  so a turn with ten tool calls would read as ten times its context.
- **A money estimate.** Pricing a resume to the cent needs the billing route,
  the model and the provider's cache state; the token figure is enough to
  decide, and it is what the notice can state truthfully.
- **Compacting in place.** Forbidden by the provider-history rule.
