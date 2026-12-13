# One source's inputs from one turn are accepted as one decision

**2026-12-13, maintainer ruling on [#5986](https://github.com/schlessera/brain-kit/issues/5986)
([decision](https://github.com/schlessera/brain-kit/issues/5986#issuecomment-7668769828)):
inputs that are not network inputs are grouped by source per turn, and such a
group can be accepted as one recorded decision.
Implemented by [#6023](https://github.com/schlessera/brain-kit/issues/6023).**

It supersedes, for one (source, detector, turn) group's inputs only:

- [per-host-safety-review.md](per-host-safety-review.md), where its scope
  limits one decision to one host's inputs, and its "Inputs without verified
  host provenance (…) keep individual review; they get no group for now".

Nothing else in that record changes, and through it the scoped supersessions of
D59's "never offers 'accept all'" and session-safety-reviews.md's "range
verdict" now cover this group as well.

## Decision

- **A group is one host or one (source, detector, turn).** The grouped
  decision of per-host-safety-review.md gains a second group kind,
  `source_turn`: the named inputs of one source, recorded by one detector, in
  one turn. It is reviewed with the same two-phase call, prepare then commit,
  and the same body except that it names the group kind instead of a host.
- **The host server decides the group.** It derives each named input's source,
  detector and turn from its own record, the same fields the safety read
  reports. The request names no source, detector or turn. A request whose named
  inputs do not all share one source, one detector and one turn is refused
  whole.
- **All or nothing, only what is named, one decision.** Every rule of the
  per-host decision holds unchanged: every named input must belong to that
  session and history generation, be finalized, unresolved and not trusted at
  admission, or the whole request is refused and nothing is recorded; an input
  the request does not name is never covered, including a later one of the same
  group; each covered input keeps its own immutable `safe_decision` record, all
  with the request's ID.
- **The same ceiling.** One request names at most 100 inputs, the per-host
  ceiling.
- **Offered additively.** The host lists the kind in the per-host offer's
  `groupKinds`. A client draws "Accept N" for such a group only where the kind
  is listed; an older host never lists it and never receives the call, and an
  older client ignores the list.

Still forbidden: a session-wide clear, a group across turns or by source
alone, a group whose inputs differ in detector, and a verdict inherited by later
input.

## What still binds

Everything in [per-host-safety-review.md](per-host-safety-review.md) "What
still binds" holds for this call: live password-mode human owner authority,
rechecked on the commit's own transaction; the two-phase transport;
append-only decisions; stale-revision refusal; finalized exposure only; and
provider history unchanged ([provider-history.md](provider-history.md)). A
human verdict still accepts retained input and never proves it safe.

## Why

- **The rows were noisy.** A chat with 23 "Gmail content" rows and one with 269
  "Local search result" rows, none saying more than their source, were the
  evidence the 2026-12-12 ruling asked for. The panel now groups them by source
  per turn, and the owner decides per group.
- **The read already carries the key.** `source`, `detector` and `turnId` are
  in every occurrence the safety read returns, so the group needs no new
  field across the read boundary, and the host can check it from the records
  the read is built from.
- **The detector is part of the key.** One source recorded by two detectors is
  two kinds of evidence; keeping them apart keeps one decision about one kind.

## Alternatives rejected

- **Group by source alone, or across turns.** Not taken: the ruled key is
  source per turn, so an accepted group never reaches into another turn.
- **Let the request name the source, detector and turn.** Rejected: the host
  would then trust a request field for what it can derive itself, and a
  mismatch between the named and the recorded group would need its own rule.
- **Accept the inputs that share the first input's group and report the
  rest.** Rejected, as for hosts: the owner accepted a set, not a subset.

## Where it lives

- The call: `prepareGroupSafetyReview`, `commitGroupSafetyReview` and the
  shared check `hostEligible`
  (`packages/ui-server/src/governance/safety-reviews.ts`), served by
  `createOwnerSafetyReviewRoutes` (`packages/ui-server/src/routes/owner-safety-review.ts`).
- The wire shapes: `safetyGroupReviewBodySchema` and the offer's `groupKinds`
  on `safetyHostReviewOfferSchema` (`packages/ui-sdk/src/safety.ts`).
- The contract: [wire](../integration-contract/wire.md#source-turn-group-review-one-decision-for-one-sources-inputs-in-one-turn-6023)
  and [HTTP](../http-api.md#source-turn-group-safety-review-6023).
