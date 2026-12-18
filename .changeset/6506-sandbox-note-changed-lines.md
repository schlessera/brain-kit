---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-backend-claude": minor
---

A changed sandbox note is no longer resent whole (#6506). When any input to a Claude worker's sandbox note changes, the next user message's host context carries only the lines that changed: a statement that every other line of the last sandbox fact still applies, the withdrawn lines and the added or changed ones, always against the last acknowledged note. In the keyless capture a one-to-three-line change now resends 160–712 bytes instead of about 9.8 KB. The sandbox note also stops repeating the turn's hard timeout in minutes and names the `timeout` fact instead, so a budget change resends `timeout` alone.

`prepare` on the experimental `sessionPromptContext` store takes `byLine` in its third argument, naming the keys sent as their changed lines, and `WorkerNoteFacts` gains `hardTimeoutFact`. Pi passes neither and is unchanged.
