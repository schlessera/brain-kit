---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-server": patch
---

A Claude relay refusal explains only the failure of the request it refused (#5612). A live Claude turn's failure is `host_refused` only with a refusal the turn's relay binds to that failure: a refusal observed after the newest forwarded request, spent by the one failure it explains. A later request the relay forwarded, whose provider answered in the relay's words, keeps the provider's classification and its authentication warning; so does a failure reported while a refusal and a provider's error answer were both possible, as with two requests at once.
