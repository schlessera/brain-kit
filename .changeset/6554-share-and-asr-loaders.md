---
"@schlessera/brain-ui-react": patch
---

The loaders the message share actions and the composer's first dictation take use for their on-demand modules are now named module exports (`loadRichText`, `loadShareDocument` in `src/components/chat/message-share.ts`, `defaultLoadAsrClients` in `src/voice/use-dictation-core.ts`), so browser tests can wait on the same load instead of meeting a cold module (#6554). Nothing loads earlier or differently: each module still loads on first use, exactly as before.
