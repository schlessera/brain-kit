---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-sdk": patch
---

The Claude runtime no longer adds budget reminders to the model's conversation (#5696).

The host no longer hands the Claude runtime a USD budget (`maxBudgetUsd`), so the runtime stops adding a `USD budget: …` reminder after every prompt and tool result. The host's own mid-turn block remains the turn's USD stop, recorded as a `budget_block` event with `stage: "mid_turn"`; brain-kit's host no longer produces `stage: "sdk_backstop"`. Runtime requests that never reach the turn's stream (compaction, side queries, the title helper) are accounted after the fact, as before. The Claude backend still forwards an explicit `StartTurnRequest.maxBudgetUsd`.

Every Claude session created from this release on, and every autonomous or handoff-preparation run, pins the runtime's `<total_tokens>` countdown off (`CLAUDE_CODE_TOTAL_TOKENS_REMINDER=off`, in the environment and the flag settings). The pin is retained with the session, so a session created earlier keeps the runtime's default and resumes with a byte-identical system prompt.
