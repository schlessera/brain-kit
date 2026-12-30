---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

`@schlessera/brain-ui-sdk/server` exports `brainApplicationPolicyFor`, which builds a backend's application policy from `BRAIN_APPLICATION_TOOLS`. Both shipped backends use it and no longer keep their own lists of those tools, so an operation added to the table reaches both. It is experimental until 1.0. What each request may run is unchanged.
