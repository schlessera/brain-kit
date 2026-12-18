---
"@schlessera/brain-backend-pi": minor
---

**Breaking in 0.46.0 (#6511):** a new pi chat lists the external compute, Apify, host GitHub and Gmail with Calendar tools, and their briefs, only for the capabilities the deployment configured when the chat started (`StartTurnRequest.configuredCapabilities`), as a Claude chat does since #6503. Before, every interactive pi chat listed all four and an unconfigured one refused each call. A pi chat keeps the set it started with: a capability configured later reaches new chats only, and a chat started before 0.46.0 keeps all four. pi's permission decision refuses a tool outside the chat's set, and the per-turn capabilities fact no longer names one as available.
