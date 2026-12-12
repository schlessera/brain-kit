---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

Add a trust rule for one host on any port (#5980). The new selector
`{ kind: "host", host }` in `taint.trusted_sources` trusts one canonical host
over `http`, `https` and opaque tunnels, on any port, matched exactly with no
subdomain or suffix matching. The host enforces it for incoming content and,
when the owner turns it on, for sending while restricted. It advertises the
scope as `capabilities.hostRules` on the Settings read and
`server_hello.capabilities.sessionSafetyHostRules`; the combined review takes
an optional `future.scope: "host"` and still derives the host from the input's
own record. Every review of such a rule adds `review.coverage`, which says in
words that it covers web addresses over `https` and plain `http` and opaque
tunnels on any port. Settings › Security names the scope in words and lists
and removes such rules. Additive: a policy with only the existing selectors
reads unchanged.
