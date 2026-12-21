# @schlessera/brain-apify

## 0.46.0

### Patch Changes

- 1b82ed3: Optimize web app loading and rendering across initial bundle size, HTTP transport, schema construction, markdown rendering, and chat/page render paths:

  - **Lazy schema construction and tree-shaking**: defer Zod schema allocation behind `lazySchema` proxies in `@schlessera/brain-common`, `@schlessera/brain-apify`, and `@schlessera/brain-ui-sdk`, split wire-only Google/GitHub/bridge/block contracts from heavy server catalogs, and replace `ui-kit` barrel imports with direct icon/module paths so unused icons and heavy components tree-shake out of the initial chat shell.
  - **Route, overlay, and renderer code-splitting**: split secondary pages, modals/sheets (`MaskEditor`, `DesktopPalette`, `SearchPanel`, `HandoffSheet`, `ShareIntakeGate`, `DigestCard`), heavy tool renderer packs (`brain-ui`, `apify`, `github`, `gmail`, `calendar`), ask-user exchange cards, `ToolCallEntry`, and `DiagnosticReview` into lazy chunks, cutting the production shell initial JS by ~50% across raw, gzip, and brotli.
  - **Dynamic gzip compression in `@schlessera/brain-ui-server`**: add `compressMiddleware` for compressible HTTP responses between 1 KiB and 4 MiB when the client advertises `gzip`, appending `Vary: Accept-Encoding` while skipping strong `ETag` (`If-Match` concurrency), `Accept-Ranges` byte-rangeable transfers, >4 MiB bodies (streaming unknown-length bodies through with cancellation propagation), SSE, binary, pre-compressed, `no-transform`, `HEAD`, and `206` responses.
  - **Fast rendering paths**: add a safe, fallback-guarded `renderFastMarkdown` fast path before `react-markdown`, memoize chat/transcript rows and selectors, optimize `GraphView` separation with a flat spatial grid, and fix touch `onPointerLeave` in `SpokenTurn` so touch taps do not dismiss hover-revealed details before click dispatch.

- 7c04dcf: Clean up internal package exports, React ref/effect patterns, and workspace manifest metadata without changing any public API surface or runtime contract:

  - Remove unused internal exports and dead declarations across all 22 workspace packages and enroll every package in the unused-exports gate.
  - Resolve all grandfathered `react/refs` and `react/set-state-in-effect` diagnostics in `@schlessera/brain-ui-kit` and `@schlessera/brain-ui-react` (burning the React ratchet baseline to zero and enabling both rules in `.oxlintrc.json`) while keeping public component signatures unchanged.
  - Normalize package manifests (`keywords`, `engines`) and align drifted `@types/bun`, `@modelcontextprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `@types/react`, and `micromark-util-decode-string` dependency ranges.

- Updated dependencies [233edda]
- Updated dependencies [f883a43]
- Updated dependencies [986b110]
- Updated dependencies [67b7f27]
- Updated dependencies [5b91bd7]
- Updated dependencies [5f97231]
- Updated dependencies [fc2ef46]
- Updated dependencies [e721cd1]
- Updated dependencies [7cd4954]
- Updated dependencies [ef4c73e]
- Updated dependencies [5a7208d]
- Updated dependencies [6e2db28]
- Updated dependencies [661bac4]
- Updated dependencies [e77f5d7]
- Updated dependencies [7c0a91b]
- Updated dependencies [0235153]
- Updated dependencies [bb0fff5]
- Updated dependencies [5aeca06]
- Updated dependencies [ad722f4]
- Updated dependencies [742c065]
- Updated dependencies [803eafe]
- Updated dependencies [ea3f4f0]
- Updated dependencies [d2bf23e]
- Updated dependencies [f0eba57]
- Updated dependencies [f242a00]
- Updated dependencies [ec47761]
- Updated dependencies [8474b69]
- Updated dependencies [8474b69]
- Updated dependencies [64a1c3d]
- Updated dependencies [600c760]
- Updated dependencies [7aeb196]
- Updated dependencies [656a969]
- Updated dependencies [6001a8e]
- Updated dependencies [78ba8e4]
- Updated dependencies [f16f40f]
- Updated dependencies [65fecee]
- Updated dependencies [bb81b86]
- Updated dependencies [d9f72c8]
- Updated dependencies [9649357]
- Updated dependencies [ef5decc]
- Updated dependencies [b1f930a]
- Updated dependencies [65fecee]
- Updated dependencies [ef5decc]
- Updated dependencies [65fecee]
- Updated dependencies [5327c8b]
- Updated dependencies [ce63667]
- Updated dependencies [1f042b1]
- Updated dependencies [1b82ed3]
- Updated dependencies [7c04dcf]
  - @schlessera/brain-common@0.46.0

## 0.45.1

### Patch Changes

- @schlessera/brain-common@0.45.1

## 0.45.0

### Minor Changes

- ad56343: The Apify control plane moves out of `@schlessera/brain-common` into the new internal lockstep package `@schlessera/brain-apify` (#5256, maintainer Re-ruling 7). `@schlessera/brain-common/internal/apify` is now `@schlessera/brain-apify/internal`, and `@schlessera/brain-common/internal/apify-operations` is now `@schlessera/brain-apify/internal/catalog`; both were `/internal` entry points with no compatibility promise. Core, the SDK and the UI server depend on the new package. Apify behaviour, the `brain apify` CLI, the `brain_apify_*` tools and the SDK's re-exported tool contracts are unchanged.

### Patch Changes

- 65bb1e4: Apply mechanical formatting to workspace source files.
- Updated dependencies [86003b2]
- Updated dependencies [ee55de1]
- Updated dependencies [141c243]
- Updated dependencies [8688349]
- Updated dependencies [8f56a3e]
- Updated dependencies [c5b1e88]
- Updated dependencies [b26ba78]
- Updated dependencies [82b4117]
- Updated dependencies [ad56343]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [4e6a2d8]
- Updated dependencies [d6da8bf]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [c2b42d7]
- Updated dependencies [a3395c4]
- Updated dependencies [e40cd41]
- Updated dependencies [70970e4]
  - @schlessera/brain-common@0.45.0
