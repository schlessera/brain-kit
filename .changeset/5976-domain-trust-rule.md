---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

Add a trust rule for one domain, computed from the Public Suffix List and
pinned when it is saved (#5976). The new selector
`{ kind: "domain", domain, listVersion }` in `taint.trusted_sources` trusts the
stored domain and every name under it on a label boundary, over `http`, `https`
and opaque tunnels, on any port. `@schlessera/brain-ui-server` now depends on
`tldts` and ships its list; the host computes the domain from a reviewed
input's own record with private domains on and stores the exact `tldts`
version as the list version. Matching reads the stored domain only; a rule
whose domain the shipped list now calls a public suffix matches nothing, and
the Settings read lists it under `needsReview` until the owner removes it. The
host advertises the scope as `capabilities.domainRules` and
`server_hello.capabilities.sessionSafetyDomainRules`, takes
`future.scope: "domain"` on the combined reviews, and reports the domain it
would save for one input at `POST /api/sessions/:id/safety/reviews/future/host/scope`
(`safetyHostFutureScopeSchema`, `safetyHostFutureScopeResultSchema`). The plain
Settings create refuses a domain selector. The chat policy panel's rule screen
offers the domain the host reports, tagged Broad with its warning; Settings ›
Security names, lists, removes and flags such rules. Additive: a policy with
only the existing selectors reads unchanged.
