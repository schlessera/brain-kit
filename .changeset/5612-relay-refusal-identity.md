---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
---

**A relay refusal names itself, so a Claude or pi turn's failure is bound to the refusal of its own request (#5612).**

- Each refusal message the host inference relay answers with keeps its fixed text and is now followed by ` (brain-refusal-<32 hex>)`, the refusal's opaque identity, for example `Inference network admission refused (brain-refusal-…)`. A client that matched a whole refusal message must match its fixed text as a prefix. The refusal's event carries the identity; the cause stays host-only. The installed Claude runtime repeats the message in the failure it reports, and keeps it out of the conversation it sends the provider.
- A live Claude or pi turn's failure that repeats a refusal's identity is that refusal's `host_refused`, with its cause, even after a request answered beside it, a provider error the runtime recovered from, or later refusals for other causes. An identity the relay never answered, one already spent, or one a request the relay sent carried to the provider (its body, query or headers, as sent or once decoded) keeps the provider's classification and its authentication warning, so a provider error that repeats an identity a tool's output carried upstream is not taken for the host's refusal.
- A failure in the relay's words that names no refusal is still bound by order: a provider error the relay forwarded keeps such a failure the provider's until one is reported, as before, whatever the relay forwards or refuses meanwhile. The relay reports a forwarded answer whose stream fails after its headers (`outcome: "failed"`), and such a failure keeps the provider's classification.
- Live turns and replay read the relay's words the same way in both backends: any of its refusal messages, with or without the identity, or its refusal body. A replayed refusal shows the reviewed host words, never the identity.
- pi binds by the same rule, which the relay now provides to both backends: a refusal is spent by the failure it explains, and a failure in the relay's words after a forwarded provider error keeps the provider's class.
