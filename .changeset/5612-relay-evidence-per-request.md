---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-server": patch
---

**A Claude relay refusal explains only the failure of the request it refused, the lent web model's refusal names why, and a failed replay history read keeps no text in a chat that holds Google results (#5612).**

- A live Claude turn's failure is `host_refused` only with a refusal the turn's relay binds to that failure: a refusal observed after the newest forwarded request, spent by the one failure it explains. A later request the relay forwarded, whose provider answered in the relay's words, keeps the provider's classification and its authentication warning; so does a failure reported while a refusal and a provider's error answer were both possible, as with two requests at once.
- A request from the model lent to pi's web search that the turn's Google check refuses now names the check's reason code, such as `training_unconfirmed`, on its egress record, its relay's refusal event and pi's WARN, as the turn's own requests do, instead of `call_not_admitted` or `google_retained_history`.
- In a chat that holds Google results (a mark that cannot be read counts as one), a turn's history read for its failure replay that fails is logged with the failure's class and no text.
