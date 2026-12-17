---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-backend-claude": minor
---

A long or long-idle chat offers to continue in a new conversation before it gets expensive to resume (#5695). Beside the composer, a notice states how many tokens the chat re-reads with every message and the size a new conversation starts from, and its `Continue in a new conversation` opens the handoff review with the source profile selected. It shows once the chat's last request reaches its own first request's size + 100K tokens, and again at each doubling of that excess (+200K, +400K, …). When the provider's cache for such a chat has expired (the lifetime the provider reported, or 5 minutes), it says so on open, before the next message rebuilds it. `Not now` lasts for that chat, across reloads, until the next step. When the saved-state warning is also due, one notice shows and mentions it. Nothing is sent, archived or compacted by itself, and admission is unchanged.

`result` and the first replacing `session_history` frame add the optional `contextSize` (`ContextSizeObservation`: `promptTokens`, `baselineTokens`, `observedAt`, `cacheLifetimeMs?`, and `ageMs?`, the observation's age on the host's clock as the frame is sent), recorded by the host after each settled turn from the turn's final main-thread request and kept out of the provider-facing conversation. The baseline is the chat's first main-thread request, whichever turn makes it. A chat that predates this release, and every Pi chat, stays unknown and shows no notice. `@schlessera/brain-ui-sdk/protocol` exports the rules and copy (`longChatStep`, `longChatIdle`, `longChatNotice`, `longChatCopy`, `approximateTokens`, `LONG_CHAT_STEP_TOKENS`, `CACHE_LIFETIME_FALLBACK_MS`), `@schlessera/brain-ui-sdk/schemas` adds `contextSizeObservationSchema`, and `BackendActivityEvent` adds `main_request_context`, which the Claude backend reports for each main-thread request. `SessionCatalog` adds optional `recordContextSize`, `readContextSize`, `markContextBaselinePending` and `contextBaselinePending`.

`@schlessera/brain-ui-kit` adds `LongChatNotice`.
