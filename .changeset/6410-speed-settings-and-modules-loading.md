---
"@schlessera/brain": patch
"@schlessera/brain-module-finance": patch
"@schlessera/brain-module-jobs": patch
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-server": patch
---

Speed up Settings and Modules loading across the server, CLI, and React UI (#6410):

- `packages/ui-server`: add a fail-closed, fingerprint-validated, single-flight module metadata cache (`createModuleMetadataCache`) backing `GET /api/modules`, `GET /api/modules/:name/settings`, and status content-renderer reads, with independent per-waiter `AbortSignal` cancellation and automatic invalidation on module writes and brain sync; avoid redundant `registry.getModelSource()` calls in `GET /api/models` and `POST /api/models/refresh`.
- `packages/core`, `packages/module-jobs`, `packages/module-finance`: lazy-load the TypeScript compiler only when rewriting an existing module settings JSON file, skip `git log` during module settings reads when no migration target or saved settings file exists, fast-path `brain --version`, and defer unneeded CLI provider and hygiene imports on `brain module` reads.
- `packages/ui-react`: add `.preload()` support to `lazyChunk()` and preload Settings tab chunks on open; persist module list and per-module settings snapshots plus other settings tabs in a root- and auth-epoch-scoped stale-while-revalidate cache (cleared on lock/logout or root change) while preserving dirty edits across background refreshes; coalesce duplicate in-flight client settings/module requests; and prefetch module list/card data on pointer hover without triggering network calls on keyboard focus traversal.
