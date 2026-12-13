# One host's inputs are accepted as one decision

> **2026-12-13 — Superseded for one source's inputs in one turn.** One
> decision may also cover one (source, detector, turn) group's named inputs,
> including inputs without verified host provenance:
> [source-turn-safety-review.md](source-turn-safety-review.md). The rest of this
> record still binds.

**2026-12-12, maintainer ruling on [#5914](https://github.com/schlessera/brain-kit/issues/5914),
question Q1, option O2 ([decision](https://github.com/schlessera/brain-kit/issues/5914#issuecomment-7647477567)),
with its all-or-nothing reading confirmed as ruling 5 of the
[further rulings](https://github.com/schlessera/brain-kit/issues/5914#issuecomment-7649382086).
Implemented by [#5979](https://github.com/schlessera/brain-kit/issues/5979).**

It supersedes, for one host's inputs only:

- [D59](design-kit/components-and-interactions.md#2026-11-29--d59-the-chat-policy-disc-and-panel-5092),
  "No bulk accept": "The panel speeds up one-by-one review and never offers
  'accept all'."
- [session-safety-reviews.md](session-safety-reviews.md#conditional-g6-supersession):
  "There is no session-wide clear, historical origin/repository clear, range
  verdict or verdict inherited by later input", where it forbids a range verdict.

Nothing else in either record changes.

## Decision

- **"Accept N" for one host is one host call, recorded as one decision.** The
  redesigned chat policy panel lists one row per host. Its "Accept N" sends the
  host a single two-phase review, prepare then commit, like the individual
  review. Its body names the session, the expected evidence revision, one host
  and the exact inputs the owner was shown for that host.
- **The host server decides what a host is.** It derives each input's host from
  its own record: the canonical host of a web origin verified by the host
  transport, or of a tunnel labelled by the host proxy. Scheme and port do not
  split a host. A request field never establishes it.
- **All or nothing.** The commit records one decision covering every named
  input, or records nothing and refuses. Every named input must belong to that
  session and history generation, carry that host's verified provenance, be
  finalized, unresolved and not trusted at admission. The option not chosen
  was to accept the inputs that are still valid and report the rest.
- **Only what the request names.** An input the request does not name is never
  covered, including one from the same host that arrives later.
- **One decision, many rows.** Each covered input keeps its own immutable
  `safe_decision` record, and all of them carry the request's ID, so a safety
  read shows every covered input accepted under the same request.
- **A hard ceiling.** One request names at most 100 inputs; a larger one is
  refused whole. The host advertises the ceiling with the call, and a client
  without the offer keeps reviewing one input at a time.

Still forbidden: a session-wide clear, a review that spans hosts, and a verdict
inherited by later input. Inputs without verified host provenance (workspace
reads, shares, attachments, Gmail content, search results, unknown sources)
keep individual review; they get no group for now
([#5986](https://github.com/schlessera/brain-kit/issues/5986)).

## What still binds

Everything else in [session-safety-reviews.md](session-safety-reviews.md)
holds for this call: only a live password-mode human owner commits, with
authority rechecked on the commit's own transaction; the two-phase transport;
append-only decisions; stale-revision refusal; finalized exposure only; and
provider history unchanged ([provider-history.md](provider-history.md)). A
human verdict still accepts retained input and never proves it safe.

## Why

- **The panel groups by host, and the owner decides per host.** In the reported
  case one host appeared 26 times. Twenty-six confirmations of the same
  judgment add clicks, not care.
- **One recorded decision is honest about what happened.** Sending N individual
  verdicts from the client would record N decisions the owner never made one
  by one, and a lost connection halfway would leave some accepted and some not.
- **All or nothing keeps the shown list and the result the same.** If one input
  changed since the owner looked, the owner looks again; nothing is accepted
  that the owner did not see in that state.

## Alternatives rejected

- **Client-side sequencing of individual reviews (O1).** Rejected by the
  maintainer: N decisions for one act, and partial results on failure.
- **Accept the still-valid inputs and report the rest.** Rejected (ruling 5):
  the owner accepted a set, not a subset.
- **A selector-based clear ("everything from this host").** Rejected: it would
  cover input the owner never saw. The request names exact inputs.

## Where it lives

- The call: `commitHostSafetyReview` and `prepareHostSafetyReview`
  (`packages/ui-server/src/governance/safety-reviews.ts`), served by
  `createOwnerSafetyReviewRoutes` (`packages/ui-server/src/routes/owner-safety-review.ts`).
- The wire shapes: `safetyHostReviewBodySchema` (`packages/ui-sdk/src/safety.ts`).
- The contract: [wire](../integration-contract/wire.md#per-host-review-one-decision-for-one-hosts-inputs-5979)
  and [HTTP](../http-api.md#per-host-safety-review-5979).
