---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-backend-claude": patch
---

`@schlessera/brain-ui-sdk/server` exports `bashCommand`, which returns the command a Bash tool call will run, exactly as sent, or null when there is none. Both the shared policy checks and the Claude backend read a Bash input with it, and a third-party backend can too. It is experimental until 1.0. Behavior is unchanged.
