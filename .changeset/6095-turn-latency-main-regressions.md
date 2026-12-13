---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

Fixes four post-merge regressions introduced by #6090 and #6091 (Refs #6095):

- Restores final-fence configuration/root recomputation in `packages/ui-backend-claude/src/permission-hooks.ts` (preserving the per-turn outward git-remote cache while turning recomputation failures into explicit denials) and removes the duplicate `classifyOutwardCall` import from `@schlessera/brain-ui-sdk/internal`.
- Removes the duplicate `bashCommand` import from `@schlessera/brain-ui-sdk/internal` in `packages/ui-backend-pi/src/tool-admission.ts` to satisfy the `ui-sdk` backend toolkit boundary.
- Performs targeted single-provider offline `runtime.refresh({ allowNetwork: false, providers: [declaredModel.provider] })` in `packages/ui-backend-pi/src/native-session-runtime.ts` so `isUsingSubscription()` and `hasConfiguredAuth()` stay populated for OAuth subscription models without scanning all built-in providers.
- Replaces bare `import { spawn } from "bun"` with `Bun.spawn` in `packages/ui-backend-pi/src/file-tools.ts` and keeps the dynamic `@schlessera/brain/internal` specifier in `packages/ui-backend-pi/src/brain-access.ts` opaque to `Bun.build` so packed Node/Bun consumer builds pass cleanly.
