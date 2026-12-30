# Gemini background thinking is a separate live service

The maintainer chose [the provider and comparison](https://github.com/schlessera/brain-kit/issues/3976#issuecomment-6796860700)
on 2026-11-11 and [the controls](https://github.com/schlessera/brain-kit/issues/3976#issuecomment-6895312437)
on 2026-11-15. This accompanies the frozen [live conversation decision](live-conversation.md).

## Separate identity

An utterance can finish while the model continues reasoning. The extended
model also rejects the response scheduling the ordinary adapter uses.
Changing the existing service in place would silently change both the model
and those guarantees for a saved choice. Register the extended model
separately. Keep the existing service and its frames unchanged.

## An explicit level

Settings offers Low, Medium and High whenever the thinking service is
registered, even if a different service is the default. Start uses Medium
until the owner saves a preference. Show the effective level only for the
thinking service. A change at Start lasts for that conversation, including
reconnects. Changing to another service before Start drops the override.
The Start card never writes the preference.

## Delivery and evidence

Keep every function nonblocking and omit scheduling on this model. Compare
sending responses immediately with waiting for the provider’s idle signal.
An utterance boundary alone cannot release a held result. The host retains
authority over admission and what a result can disclose at delivery.
Allow thought summaries to be requested for comparison and discard them
before chat, journals or history.

The policy choice depends on a bounded comparison of both timings with
summaries on and off, including whether the provider emits a tool call for
the declared function. Only live evidence can select those defaults.
Direction approval also leaves the built controls for maintainer review.
Neither socket fixtures nor local browser checks settle those questions.
