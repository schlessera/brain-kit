# "Save rule" binds one host's decision, or saves the rule alone

**2026-12-12, maintainer rulings 2 and 3 on [#5914](https://github.com/schlessera/brain-kit/issues/5914)
([decision](https://github.com/schlessera/brain-kit/issues/5914#issuecomment-7649382086)),
recorded on [#5985](https://github.com/schlessera/brain-kit/issues/5985), which implements them.**

It supersedes, for one host's "Save rule" only, this sentence of
[session-safety-reviews.md](session-safety-reviews.md#human-authority-and-policy-publication):
"Combined rule-plus-verdict first publishes/proves the exact rule, then commits
only the selected finalized verdict." Here the operation commits one per-host
decision ([per-host-safety-review.md](per-host-safety-review.md)), or no
verdict when nothing can be accepted. The rest of that record still binds, and
the single-input combined operation is unchanged.

## Decision

- **The combined operation is extended (O1).** Its per-host prepare binds the
  per-host review request of #5979 in place of a single one. It names the
  session, the host, the inputs to accept, the expected evidence revision, the
  `future` flags and `ruleOccurrenceId`, the input whose own record gives the
  rule's selector.
- **The order is unchanged.** The rule is published and its publication proved
  first; only then does the per-host decision commit. A refused or unknown
  publication accepts nothing. A decision failure after a proved publication
  reports `partial` and resumes only the original handle; nothing is replayed
  blindly or published twice. A per-host handle a "Save rule" bound cannot
  commit through the per-host route before that proof either.
- **The rule alone when nothing can be accepted.** With no input named, the
  operation saves the rule and records no verdict, and its receipt says so
  (`rule_saved`). The host's other inputs stay as they were.
- **The selector stays the host's.** It is derived from the host's own record
  of `ruleOccurrenceId`: a transport-verified web origin or a proxy-labelled
  tunnel of the named host, in that session and generation. That input may be
  unconfirmed or blocked; it is never accepted by this. No request field names
  a selector; the owner only picks the scope the single-input operation offers
  (the exact address, or the host on any port of
  [host-any-port-trust-rule.md](host-any-port-trust-rule.md)).
- **The panel draws no policy diff** (ruling 3). The commit stays bound to the
  reviewed bytes (`reviewedBytesHash`), so what is committed is what was
  prepared; what the panel draws is #5987's.

Every refusal of the per-host review applies unchanged when inputs are named:
another session or generation, another host, a stale revision, an input not
finalized, already decided or trusted at admission.

## Why

- **One owner act, one durable operation.** "Save rule" on the rule screen
  states both effects ("Saving also accepts this host's 4 inputs"); two
  operations sequenced by the client could save the rule and lose the accept
  on a dropped connection with no record tying them.
- **A blocked host still needs a standing fix.** Its inputs can never be
  accepted, yet the owner can trust the host's future input; refusing the rule
  because no verdict is possible would leave no fix where it is needed most.

## Alternatives rejected

- **Two existing operations sequenced by the client** (the option not chosen
  in ruling 2): no durable binding between rule and decision, no single
  recovery state.
- **A rule from a request-supplied selector:** a browser field would decide
  what the host trusts. Rejected, as for the single-input operation.

## Where it lives

`hostPrepare`, `hostCommit` and `hostStatus` on `CombinedSafetyReviews`
(`packages/ui-server/src/governance/combined-safety-reviews.ts`);
`hostRuleSource` and the publication fence in `commitHostSafetyReview`
(`packages/ui-server/src/governance/safety-reviews.ts`); the wire shapes in
`safetyHostFuturePrepareSchema` (`packages/ui-sdk/src/safety.ts`). Contract:
[wire](../integration-contract/wire.md#per-host-save-rule-5985) and
[HTTP](../http-api.md#per-host-save-rule-5985).
