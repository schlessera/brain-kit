---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-server": patch
---

**Breaking:** HTTP payload types have one home. The new entry `@schlessera/brain-ui-sdk/http` declares what the server sends and `BrainApi` returns, and these names left `@schlessera/brain-ui-sdk/protocol`:

- `BrainStats` and `BrainSearchResult`: import them from `@schlessera/brain-ui-sdk/http`. They now include every field the routes send: `trends`, `byRelevance`, `embeddings`, `health` and `size`, and `tags` on a search result.
- `GraphNodePayload`, `GraphEdgePayload`, `GraphBrokenLink`, `GraphCommunityPayload`, `GraphMetaResponse`, `GraphSubgraphResponse`, `GraphMaintenanceResponse`, `FileEntry`, `FileTreeResponse`, `FileResolveResponse` and `WikilinkMapResponse`: no supported replacement. They describe internal routes; declare the fields you use.

`/http` also names `BrainSearchResponse`, `BrainStatsHistory` and the pricing, pi sign-in, skill and web-search types that `BrainApi` returns. No response changes.
