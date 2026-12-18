---
"@schlessera/brain-ui-react": patch
---

Fixes lazy-loading races introduced with code splitting in `@schlessera/brain-ui-react` (Refs #6459):

- Dictation (`useDictationCore`) starts loading deferred ASR clients in parallel with the voice session request without blocking registries that already have a client registered, awaiting the dynamic import only when `root.asr.create` reports an unregistered provider.
- Classified markdown blocks (`MarkdownContentView` / `LAZY_CHAT_SLOTS.BlockCard`) withhold `data-classified-block` until the lazy `BlockCard` chunk has loaded so consumers never observe an empty classified block wrapper.
- Lazy tool call rows (`LAZY_CHAT_SLOTS.ToolCallEntry`) preload their approval card chunk (`ToolPermissionCard`, `PolicyChangeCard`, or `GoogleReadApproval`) in parallel with `ToolCallEntry` instead of chaining a serial chunk waterfall.
- Shared storage guidance (`useStorageGuidance`) reuses active/loaded evidence when a deferred guidance-only subscriber mounts instead of issuing a redundant refresh, and commits guidance and history updates atomically.
