# Retry a failed message on another profile

**2026-12-09, maintainer ruling on [#5692](https://github.com/schlessera/brain-kit/issues/5692)**
(hybrid of options (a) and (c); option (b) rejected). It amends
[session-handoff.md](session-handoff.md): a Retry-on is a handoff whose
destination's first message carries the source's retained failed request,
and on its non-first path it suppresses that record's residual choice R1
(the model summary that runs when the sheet opens). The rule that nothing
reaches the destination before review stands. Carrying the request reuses
the server-side reference of [handoff-attachments.md](handoff-attachments.md).

## Context

A turn that ends on a provider limit keeps its original request for Retry
(`offerRetry`, `packages/ui-server/src/ws/bridge-capabilities/emission.ts`;
`saveRetryRequest`, `packages/ui-server/src/ws/retry-requests.ts`). Retry
replays it into the same session, so on the same backend, and a weekly limit
leaves it waiting for days. A handoff could reach another profile, but only
with a reviewed summary of at most `HANDOFF_MAX_CHARS`, no original text,
images or attachments, and a summary run on the backend that just refused.

## Decision

The failure card of a `rate_limit` or `overloaded` turn whose request the host
retained offers "Retry on <profile>" for every runnable profile but the one
that failed: another backend's first, then the same backend's, since another
account can have a limit of its own (`retryOnProfiles`,
`packages/ui-react/src/lib/handoff.ts`). Unavailable profiles are not offered.
With none, the card is unchanged.

- **The chat's first message goes in one click.** The destination's first
  message is the retained request exactly: text, image frames, track files and
  composer originals (`RetryOnSend`,
  `packages/ui-react/src/components/chat/handoff-sheet.tsx`).
- **A later message is reviewed first.** The click opens the handoff review
  sheet with the retained request below the deterministic draft, which leaves
  that message out so it never appears twice (`withoutFailedAsk`,
  `packages/ui-react/src/lib/handoff.ts`). Only the confirm creates the
  destination. Its first message is the reviewed handoff, then
  `HANDOFF_RETRIED_HEADING`, then the request (`composeRetriedHandoffText`,
  `packages/ui-sdk/src/protocol.ts`).
- **No summary runs on the refusing backend.** On the non-first path the sheet
  starts no `handoff_prepare`, so R1's automatic summary is suppressed for a
  Retry-on. The deterministic draft is the starting text.
- **Option (b), sending a later message without review, is rejected.**

## How the request travels

The client names the failed turn (`chat_message.handoff.retryOfTurnId`) and
sends no text or bytes of it. The host reads the request it retained, checks
it as Retry does (the same turn, the same principal, unchanged track files),
and admits its originals for the destination as carried attachments
(`startHandoff`, `packages/ui-server/src/ws/handoff.ts`;
`resolveCarriedAttachments`, `packages/ui-server/src/attachments/carry.ts`).
The 4000-character limit applies to the reviewed text only.

- **Consumed exactly once.** After every check, the host reserves the request
  with the reservation Retry uses (`reserveRetry`,
  `packages/ui-server/src/ws/retry-requests.ts`), keyed by `handoffId`. Once
  either is accepted, the other is refused as no longer the latest turn.
- **Given back when no destination comes of it.** A destination refused before
  it exists (routing refuses its originals or has lost the chosen profile, or
  its creation fails) releases the reservation (`releaseRetry`, same file): the
  request is retained again unless the source accepted another input
  meanwhile, and the key holds nothing, as a refused handoff's key holds
  `none`. Retry on the source, another Retry-on, or Try again under the same
  key then works.
- **Only the chosen profile.** Routing never falls back to another profile
  for a Retry-on: that could be the one that refused it.
- **One message's limits.** The destination's first message is held to a
  composer message's envelope (its originals, track files and frames
  together) and to its text limit, so it could itself be retained and
  retried; a Retry-on past either is refused before it is reserved.
- **The profile that failed is refused.** That is Retry.
- **One destination per click.** `handoffId` stays the idempotency key: a
  second click after a lost answer reuses it and gets the same destination.

## Send time

Each retained request records when the host first received it
(`retry_requests.sent_at`, migration `129_retry_sent_at.sql`). A request
retained without one, including every row from before the column, has none;
it still retries, shows no time and never takes the retry's own time. The
destination's first message records that time beside its source
(`message_sources.retried_sent_at`) and the UI shows it under the message.
Delivering it to the model is [send-time-host-fact.md](send-time-host-fact.md)
(#5713); the destination's turn is delivered as a retry of the original.

## Rendering

A verbatim first message renders as the user's own message with a small
"Retried from <source chat>" link and its send time (`RetriedFrom`,
`packages/ui-react/src/components/chat/handoff-links.tsx`), never as a handoff
card: the card's "this chat only knows what is in this card" would be wrong
for it. A reviewed one renders the handoff card for its summary, then the
retried message as the user's. The source keeps its failure card and gains
the forward marker.

## What it does not do

No automatic failover, no retry policy or backoff change, no backend switch in
place and no history import. No approval, grant or running tool transfers.
Which failures retain a request is unchanged. Nothing enters the system prompt.
