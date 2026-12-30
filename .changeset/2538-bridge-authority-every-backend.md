---
"@schlessera/brain-ui-server": minor
---

Security: the server now applies its live authority check, the voice limits and the Google note rule to every backend. Before, a third-party backend that a host passed in through `CreateAppOptions.registry` kept its approval cards, questions, location, activity queries and scratch pruning after its principal was revoked, and could raise cards from a voice turn. The two shipped backends keep their checks. A question, location or mask they request after the turn limit ran out is now refused with "Turn timed out", not as lost authority.

Breaking for an embedder that builds `WsHost` itself with a backend of its own: pass `isPrincipalAuthorized`, as the shipped backends already needed. Without it that backend's cards, questions and record reads are now refused. `createApp` passes it for you.
