---
"@schlessera/brain-ui-server": patch
---

**The Google disconnect route's refusal of a body that is not JSON is `private, no-store` too (#5604).**

- `POST /api/google/disconnect` set `Cache-Control: private, no-store` only from its owner check on, so the 415 that `requireJson` answers before it carried no such header. The header is now set before `requireJson` runs, so every answer the two disconnect routes give themselves carries it, as the HTTP contract already states. A refusal the app gives before any route runs (its origin or authentication check) does not carry it yet.
