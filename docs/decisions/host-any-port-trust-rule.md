# A trust rule for one host on any port

**Maintainer ruling, 2026-12-12 ([#5980](https://github.com/schlessera/brain-kit/issues/5980),
[epic #5914, ruling 1](https://github.com/schlessera/brain-kit/issues/5914#issuecomment-7649382086)).**
Supersedes, for this one scope only, the sentence "Exact web origin, explicit
opaque tunnel, verified repository and verified current owner namespace are
separate selectors. No wildcard … follows." in
[session-safety-reviews.md](session-safety-reviews.md) ("Human authority and
policy publication"). Everything else in that record stands.

## Decision

A trust rule may name one canonical host and nothing else: the selector
`{ kind: "host", host }`. It matches every input whose host-verified provenance
names that host, whatever the transport and port:

- a web origin over `http` or `https`, proved by the host's own transport
  (`host_transport`);
- an opaque tunnel authority, proved by the host's proxy (`host_proxy`).

The host is compared exactly after canonicalisation (`canonicalTrustHost`,
`packages/common/src/taint-trust.ts`). A subdomain, a parent domain, a longer
name that ends in the rule's host and an IP literal for a DNS name never match.
Those belong to the domain scope, which is its own ruling (#5976). A claimed
provenance without the host's verifier, a display URL or a request field never
matches (`matchTrustRules`, `packages/common/src/taint-trust.ts`).

The ruling accepts two consequences, and every review of such a rule says both
in words:

- a rule saved while reviewing an `https` input also trusts plain `http` from
  that host;
- a rule trusts every service on that host, on every port.

The host writes those words (`hostRuleCoverage`,
`packages/ui-server/src/brain/trust-settings.ts`) into the review of every
operation that creates, edits or removes such a rule, in Settings and in the
combined review.

Source trust and recipient permission stay separate. A host rule grants
recipient permission only when the owner's request turns it on. Rules stay
prospective: saving one clears no past input.

## How the scope is offered

The host advertises the scope only where its origin admission enforces it:
`capabilities.hostRules` on the Settings read and
`server_hello.capabilities.sessionSafetyHostRules` beside the existing
future-rule offer. The combined review accepts the scope from the owner's
request (`future.scope: "host"`) and still derives the host from the input's
own record. A client sends that field only to a host that offers it, and never
sends it for the exact address, so an older host's strict body still parses.

## Alternatives rejected

- **One rule per transport** (web origins and opaque tunnels saved
  separately). The panel groups both kinds under one host, and the owner's
  decision is about the host. Two rules would ask the same question twice and
  let the row and the rule disagree.
- **Suffix or subdomain matching.** That is the domain scope, which needs the
  Public Suffix List to decide what one domain is (#5976).

## Compatibility

The selector is additive: a new value of an existing tagged field. A policy
file with only today's selectors reads unchanged. A host older than this ruling
reads a policy that holds the new selector as invalid, exactly as it reads any
policy with a field it does not know, and a running host keeps its last valid
policy. Downgrading after saving such a rule therefore needs the rule removed
first; no older host ever reads it as wider trust.
