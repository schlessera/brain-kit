---
"@schlessera/brain-apify": patch
"@schlessera/brain-common": patch
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": patch
---

Optimize web app loading and rendering across initial bundle size, HTTP transport, schema construction, markdown rendering, and chat/page render paths:

- **Lazy schema construction and tree-shaking**: defer Zod schema allocation behind `lazySchema` proxies in `@schlessera/brain-common`, `@schlessera/brain-apify`, and `@schlessera/brain-ui-sdk`, split wire-only Google/GitHub/bridge/block contracts from heavy server catalogs, and replace `ui-kit` barrel imports with direct icon/module paths so unused icons and heavy components tree-shake out of the initial chat shell.
- **Route, overlay, and renderer code-splitting**: split secondary pages, modals/sheets (`MaskEditor`, `DesktopPalette`, `SearchPanel`, `HandoffSheet`, `ShareIntakeGate`, `DigestCard`), heavy tool renderer packs (`brain-ui`, `apify`, `github`, `gmail`, `calendar`), ask-user exchange cards, `ToolCallEntry`, and `DiagnosticReview` into lazy chunks, cutting the production shell initial JS by ~50% across raw, gzip, and brotli.
- **Dynamic gzip compression in `@schlessera/brain-ui-server`**: add `compressMiddleware` for compressible HTTP responses between 1 KiB and 4 MiB when the client advertises `gzip`, appending `Vary: Accept-Encoding` while skipping strong `ETag` (`If-Match` concurrency), `Accept-Ranges` byte-rangeable transfers, >4 MiB bodies (streaming unknown-length bodies through with cancellation propagation), SSE, binary, pre-compressed, `no-transform`, `HEAD`, and `206` responses.
- **Fast rendering paths**: add a safe, fallback-guarded `renderFastMarkdown` fast path before `react-markdown`, memoize chat/transcript rows and selectors, optimize `GraphView` separation with a flat spatial grid, and fix touch `onPointerLeave` in `SpokenTurn` so touch taps do not dismiss hover-revealed details before click dispatch.
