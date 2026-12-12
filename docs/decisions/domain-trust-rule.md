# A trust rule for one domain, pinned when it is saved

**Maintainer rulings, 2026-12-12 ([#5976](https://github.com/schlessera/brain-kit/issues/5976),
[epic #5914, rulings 7 and 8](https://github.com/schlessera/brain-kit/issues/5914#issuecomment-7649382086)).**
Supersedes, for this one scope only, the sentence "Exact web origin, explicit
opaque tunnel, verified repository and verified current owner namespace are
separate selectors. No wildcard … follows." in
[session-safety-reviews.md](session-safety-reviews.md) ("Human authority and
policy publication"), as [host-any-port-trust-rule.md](host-any-port-trust-rule.md)
did for one host. Everything else in those records stands.

## Decision

**Trust rules gain a domain scope, computed from the Public Suffix List.** The
list ships inside `@schlessera/brain-ui-server` and is never fetched. Its source
is `tldts`, the repository's ruled source of the list
([design-kit/links.md](design-kit/links.md)), with private domains on, so the
panel's link cards and a trust rule agree on what one domain is.

The domain of a host is its public suffix plus one label, on the canonical
host (`canonicalTrustHost`, `packages/common/src/taint-trust.ts`). Both
sections of the list count: `telemachus.github.io` is its own domain, never
`github.io`. An IP literal, a single-label host and a host that is itself a
public suffix have no domain; the host says which, and the rule screen draws
the option disabled with that reason (`trustDomainOf`,
`packages/ui-server/src/brain/public-suffix.ts`).

**A rule is pinned at save time.** The host computes the domain once, from the
named input's own record and verified provenance, never from a request field.
The selector stores the literal domain and the list version it was computed
with: `{ kind: "domain", domain, listVersion }`. `tldts` exposes no list
version of its own, so the version is the exact `tldts` package version the
host resolved (`SHIPPED_SUFFIX_LIST`, same file). A newer list never changes
what a saved rule matches: matching reads the stored domain only.

A saved rule matches the domain itself and every name under it on a label
boundary, over the host scope's transports: a web origin over `http` or
`https` proved by `host_transport`, and an opaque tunnel proved by
`host_proxy`, on any port. A sibling domain, a longer name that merely ends in
the same characters, the bare suffix and an IP literal never match
(`matchTrustRules`, `packages/common/src/taint-trust.ts`).

**A rule whose stored domain the shipped list calls a public suffix needs
review.** It matches nothing, and Settings › Security shows it as needing
review until the owner removes it. The state is a function of the stored
domain and the shipped list, with no stored flag, so it clears by itself if a
later list stops saying so. No other rule and no other chat is affected.
Matching without the list's answer matches no domain rule. The cause is
recorded where the owner can see it: each trust refresh keeps one
`trust_rule_reviews` row per rule that needs review and writes one structured
log line when a cause is first seen or clears (`recordReviews`,
`packages/ui-server/src/brain/trust-settings.ts`). Matching never reads that
record back.

Every review that creates or removes such a rule names the literal domain and
says that it covers every name under it (`domainRuleCoverage`,
`packages/ui-server/src/brain/public-suffix.ts`). Recipient permission stays
off unless the owner's request turns it on. Rules stay prospective.

## How the scope is offered

The host advertises the scope only where origin admission enforces it:
`capabilities.domainRules` on the Settings read and
`server_hello.capabilities.sessionSafetyDomainRules`. For one input it reports
the domain it would save, or why there is none
(`POST /api/sessions/:id/safety/reviews/future/host/scope`). The rule-saving
operations accept `future.scope: "domain"` and compute the domain themselves;
the plain Settings create refuses a domain selector, because no request may
name one. A client sends the scope only to a host that offers it, and labels
the option with the domain the host reported.

## Alternatives rejected

- **No domain scope.** The rule screen's design draws three nested scopes, and
  a host per rule is tedious for a site that spreads across names.
- **A suffix the owner types.** It turns a review into free-text policy
  authoring and invites `example` or `github.io` by mistake.
- **Recomputing the domain from the current list on every match.** A list
  update would then widen or move saved trust without a review.
- **Never re-checking a saved rule.** A domain that becomes a shared suffix
  would keep trusting names with different owners.

## Compatibility

The selector is additive. A policy with only earlier selectors reads
unchanged. A host older than this ruling reads a policy that holds the new
selector as invalid and keeps its last valid policy, as for the host scope, so
downgrading needs the rule removed first; no older host reads it as wider
trust.
