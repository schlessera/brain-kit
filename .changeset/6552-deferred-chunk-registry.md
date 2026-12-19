---
"@schlessera/brain-ui-react": patch
---

Every surface built with `eagerLazyChunk` now registers itself in a realm-wide list (`registeredLazyChunks`, `preloadLazyChunks` in `src/lib/lazy-chunk.ts`), so browser tests and the Storybook loaders can load every deferred surface before a wait meets a cold chunk (#6552, #6547). The product never reads the list: each surface still loads on first use, exactly as before.
