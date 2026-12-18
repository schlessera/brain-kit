---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

A message sent just before the model asks a question that then defers now runs with its tools (#6498). The runtime hands such a message to the model after the deferral; the deferred-question guard used to refuse every tool the model called in reply. On Claude a deferral arms the guard only once every message sent into the turn was taken in; on pi a message delivered after the deferral stands the refusal down. A tool the model calls after a deferral on its own is still refused.
