---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": patch
---

Keep answered questions when a chat loads a long saved reply. A reply over the history limit was cut to its first tool calls, and a question below them was lost with its answer on a fresh page. The host now sends the earliest complete questions and answers that fit before other tool calls, in their recorded order. If questions are left out, the notice also says how many. The limits and the protocol revision are unchanged.
