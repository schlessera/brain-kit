---
"@schlessera/brain-module-images": patch
---

An OpenAI image request with no stated quality steps down a tier when OpenAI rejects the quality itself (#3984): an HTTP 400 whose error names the `quality` parameter sends the same generation or edit again at `xhigh`, then `high`, at most three attempts. Every other field and every edit byte stays the same. The result's `note` names the tier used, and the cost comes from the successful call's own usage. A stated quality, `auto` and `max` included, and any other error keep their behaviour. A dry run still prices the `max` default.
