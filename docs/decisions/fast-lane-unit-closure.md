# Fast-lane admission follows affected core tests

**2026-11-30, maintainer ruling on [#5037](https://github.com/schlessera/brain-kit/issues/5037).**
Supersedes the qualification rule in
[Fast lane outside the core packages](ci-utility.md#fast-lane-outside-the-core-packages)
and the statement in
[Recorded independent review](ci-utility.md#recorded-independent-review-of-core-package-prs)
that the two gates use the same predicate.

## Why

[#5016](https://github.com/schlessera/brain-kit/pull/5016) changed SDK files
and a changeset. Two server tests used a shared SDK test helper that reads
source text. The path rule skipped ready confirmation and those tests failed
on main. Adding the SDK to a fixed list would still miss the next shared
helper in another package.

## Decision

A direct change under `packages/ui-react/`, `packages/ui-kit/`,
`packages/ui-server/` or `packages/core/` still requires both ready
confirmation and independent review. A change elsewhere under `packages/`
also requires confirmation when its affected unit tests reach those packages.
An SDK-only PR can therefore require confirmation without a review record.

- **Lane.** `mergeLane` in `scripts/merge/fast-lane.ts` uses the affected
  workspaces and file inputs from `planUnitChecks` in `scripts/ci-plan.ts`,
  plus the runnable tests that consume the changed files via
  `unitImportOwners` in `scripts/unit-test-consumers.ts`. Shared test helpers
  and their source reads count. Universal fallback tests remain in hosted
  proof for every package change. Their presence alone establishes no
  dependency on the changed files.
- **Root inputs.** Only package paths enter that calculation. Root paths
  such as `scripts/` and `tests/` trigger global proof on main. Including
  them in the lane calculation would make an otherwise isolated package
  change global too.
- **Review.** `reviewGate` in `scripts/merge/review-receipt.ts` still checks
  only direct touches with `touchesCorePackages` in `scripts/merge/fast-lane.ts`.

The server uses the trusted checkout. If main advanced past the dispatch
checkout, a real merge with package inputs requires confirmation because
the older graph cannot establish the absence of new consumers. The
[existing evidence requirements](../process/testing.md#required-proof-for-a-pr)
for each lane and the confirmation requirement for epic landings still apply.
