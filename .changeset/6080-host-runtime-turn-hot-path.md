---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-sdk": patch
---

Speeds up per-turn and per-tool hot paths in `@schlessera/brain-host-runtime` and `@schlessera/brain-ui-sdk` (#6080):

- Replaces per-launch `/usr/bin/mkfifo` subprocesses in `worker-pipes.ts` and `worker-status.ts` with direct libc `mkfifo(2)` + `chmodSync` on Linux/Bun (preserving binary fallback).
- Replaces per-request `/usr/bin/flock` subprocesses in `acquireHostCredentialExclusion` with direct libc `flock(2)` on Linux/Bun (preserving binary fallback).
- Reads only ELF header and program-header bytes in `isStaticNativeElf` instead of loading the full binary into memory on every Bash tool call.
- Skips the redundant `rtk --version` subprocess in `rewriteInstalledRtk` while keeping `rtkRewriteCommand` unchanged.
- Coalesces concurrent `NativeFileVersions` mutations into a single atomic `saveNativeObservations` commit per microtask batch while preserving fail-closed durability per caller.
- Accelerates `parseNativeBrainDelta` CRC32C with a 256-entry lookup table, adds a zero-copy fast path and `indexOf` tail-prefix scan to `keyScrubber`, parses provider-relay JSON request bodies once per request, reads cgroup `memory.events` once per sample, and bounds compiled regex caches in `outward-policy.ts`.
