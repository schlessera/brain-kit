---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

**A relay refusal names itself, so a Claude or pi turn's failure is bound to the refusal of its own request (#5612).**

- Each answer the host inference relay refuses with ends its message with an opaque identity, `(brain-refusal-…)`, and its refusal event carries it; the cause stays host-only. The installed Claude runtime repeats the message in the failure it reports, and keeps it out of the conversation it sends the provider.
- A live Claude or pi turn's failure that repeats a refusal's identity is that refusal's `host_refused`, with its cause, even after a request answered beside it, a provider error the runtime recovered from, or later refusals for other causes. An identity the relay never answered, or one already spent, keeps the provider's classification and its authentication warning.
- A failure in the relay's words that names no refusal is still bound by order, and the turn's next forwarded request now retires a provider error's ambiguity. The relay reports a forwarded answer whose stream fails after its headers (`outcome: "failed"`), and such a failure keeps the provider's classification.
- pi binds by the same rule, which the relay now provides to both backends: a refusal is spent by the failure it explains, and a failure in the relay's words after a forwarded provider error keeps the provider's class.
