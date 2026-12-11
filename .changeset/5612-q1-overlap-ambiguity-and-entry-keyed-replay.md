---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

**A delayed failure never meets a later lone stop, and a failure record attaches only to the answer it was written for (#5612).**

- Once a failure of a forwarded request whose answer streamed beside another's is observed, every later failure in that turn that names no refusal keeps the provider's class. Before, each unrelated report spent one unit of that ambiguity, so a genuine upstream loss reported late could bind a later lone stop as `host_refused`. A refusal named by its identity still binds.
- The host's record of a live turn's failure is keyed, besides the answer's position and the transcript's normalized words, to the transcript entry that ended the answer (the Claude entry's `uuid`, the pi entry's `id`), so an edit or rebranch that writes the same words at the same position as a new entry keeps no record of the old answer. A record made before this change, or for a transcript that names no entry, keeps the position and words key. The entry's identity is host-only: no frame, route or provider request carries it. A history reader records it with `setNativeMessageIdentity`, a new `@experimental` backend-toolkit export of `@schlessera/brain-ui-sdk/server`.
