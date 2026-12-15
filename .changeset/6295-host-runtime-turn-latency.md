---
"@schlessera/brain-host-runtime": patch
---

Optimize host-runtime turn startup and relay hot paths: `WeakMap`-indexed mountinfo lookups (`resolveMount` / `mountRowById`), single-snapshot host mountinfo reuse during namespace qualification, single-spawn parent-repo scratch gitignore check, hoisted `runtimeMaskOverlays`/`maintenanceMounts` resolution, zero-spawn `legacyWorkspaceNote` reuse when already resolved or missing, reduced-allocation `mountPointsUnder`/`scanForOutsideLinks`/`resolveWorkerProtection` walks, stat-verified `isStaticNativeElf` caching and single-pass mountinfo scan in `worker-rtk`, reusable scratch buffer and single-`realpath` atomic save in native observations, and single-pass header byte accounting plus zero-copy single-chunk body forwarding in the inference relay.
