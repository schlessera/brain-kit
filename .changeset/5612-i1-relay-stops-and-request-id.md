---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-ui-server": minor
---

**The relay's own stop of a stream, a refusal a managed `apiKeyHelper` rewords, and a restricted pi turn's refusals are each classified as the host's (#5612).**

- Each relay refusal answer now also carries its identity as its `request-id` header. On a host whose managed Claude settings name an `apiKeyHelper` that fails, the installed Claude runtime rewords a relay refusal and keeps neither its words nor its identity in the text, but reports that header as the failure's request identifier; a live Claude turn binds the failure by it, so it is `host_refused` with its cause instead of the provider's.
- A forwarded answer whose stream the relay ends itself (its byte budget, its recording or its admission) is reported as a `failed` event that names a refusal identity and its host cause. The installed Claude runtime reads only a broken connection, retries and reports a lost connection; a live Claude turn whose failure is that lost connection, after a stream the relay stopped, is `host_refused` with the stop's cause. A stream that failed upstream keeps the provider's class.
- A restricted (autonomous) pi turn's relay keeps the same refusal evidence as a relayed pi turn's, so its refusals bind the turn's failures by identity, and a request it sends retires the identities it carries.
- Replay keeps the host's recorded live classification: a failure a live turn kept as the provider's while its text is a relay refusal's no longer replays as the host's refusal. A turn with no record still replays the text alone.
