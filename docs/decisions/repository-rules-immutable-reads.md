# Repository rules apply to immutable reads only

**Implementation ruling, 2026-12-14 ([#3615](https://github.com/schlessera/brain-kit/issues/3615),
epic [#3598](https://github.com/schlessera/brain-kit/issues/3598)).** It applies
the repository half of [session-safety-reviews.md](session-safety-reviews.md)
under that record's breaking-before-1.0 G6 ruling. It supersedes, for the
immutable read tool only, the sentence "Every read still produces workspace
input; standing-rule enforcement and review targets remain separately
qualified work." in [reference-source-acquisition.md](reference-source-acquisition.md)
("Approved-owner resolution for immutable reads"). Everything else in both
records stands.

## Decision

A saved GitHub repository or owner rule trusts the incoming content of one
input only: a `reference_read` whose bytes the host itself read from a sealed
managed acquisition. Such a read records a `tool_file_input` occurrence with
`github_read` provenance and a trusted admission naming the rule, its policy
hash and trust revision. It creates no unresolved trigger. Every other read of
repository content stays workspace input with today's restrictions: a managed
worktree, a reference source view, a shell or file tool, a nested checkout, a
copied file and a symlink. The qualification for writable worktrees (#3614)
found no read-bound content identity to build on, so this stays immutable-only.

## Who decides, and when

The read service records the input occurrence itself, after its bytes, range
digest and fresh transport identity are recorded and before it returns a byte
(`referenceReadAdmission`, `packages/ui-server/src/brain/reference-read-trust.ts`;
`createReferenceReads`, `packages/ui-server/src/brain/reference-read.ts`). The
turn's collector stops recording that read's generic signal at `begin()` only
when the turn's reference access carries this recorder
(`referenceInputRecorder`, `packages/ui-server/src/governance/safety-collector.ts`).
A read the host never recorded, because it refused or failed, is still recorded
as ordinary workspace input when its result arrives.

The decision fails closed at each step. It needs:

- the writer's recorded owner resolution and a fresh resolution, both
  `available` with `policyError === null`, the same bindings, and the live
  trust revision and policy hash. Settings keeps the last valid rules for an
  invalid, unreadable or symlinked policy; those retained bindings are history
  and trust nothing. A fresh valid policy recovers trust on the next read,
  with no rule edit and no restart (#4403);
- a rule matched by `matchTrustRules` against the fresh stable identity, the
  rule's own approved owner and its same-owner rename evidence. A transfer,
  repository name reuse or a reused owner namespace matches nothing, and
  missing metadata refuses the read;
- an unchanged live policy after the record commits. A rule removed between
  the decision and the return refuses the bytes.

Trust is admitted on the prepared bytes. A result that is not exactly those
bytes (altered, mixed, unfinished or contradicted by a later report) records a
new untrusted occurrence.

## Trust this repository

The design's Mark-as-safe chooser offers **Trust this repository** "only with
host-verified repository identity", and keeps organization-wide trust in
Settings ([reviewable-session-safety.md](https://github.com/schlessera/brain-kit/blob/801259f5d90fe8f2a13ca81484e013240da05639/docs/plans/reviewable-session-safety.md#mark-as-safe-resolve-one-event-optionally-trust-future-operations)).
An untrusted immutable read therefore still records its `github_read`
provenance, and its own row in the chat policy panel offers "Always allow…"
for that repository. The combined review (`scope: "repository"`) takes the
repository from that input's record, verifies its identity again at review,
saves an incoming-only `github_repository` rule and accepts only that input
(`repositoryOf`, `packages/ui-server/src/governance/combined-safety-reviews.ts`).
No other input can name a repository, an owner rule is never offered there,
and a repository rule is never a recipient.

## What stays independent

A rule grants no private access: a private repository still needs the reader's
live grant, and revoking it refuses later reads. It grants no recipient
permission, no Git write, no byte allowance and no exemption from deny rules.
Removing a rule affects only later reads; earlier occurrences keep the rule ID,
policy hash and trust revision they were admitted under. Unrelated triggers
stay unresolved.

## Compatibility

Settings advertises `capabilities.repositoryRules` only on a host whose
immutable reads apply the rules. `server_hello.safetyCapabilities` keeps its
legacy `repositoryRules: false` encoding. History sends `github_read`
provenance, and a trusted admission on a file input, only to a reader that
asks for it (`includeRepositoryProvenance`, or `repositories=1` over HTTP)
after the host advertises `sessionSafetyRepositoryProvenance`. Any other reader
receives null provenance and no admission for that record, so it shows the
input for review rather than refusing the page.
