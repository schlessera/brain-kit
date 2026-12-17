# Content-addressed caching for the native runtime proof image

**2026-12-17, maintainer ruling.** Amends [hosted-proof-topology.md](hosted-proof-topology.md)
for `runtime_host` setup without adding a CI job or changing the native proof
inventory, and extends [shared-ci-build.md](shared-ci-build.md) so `runtime`
and `captures` consume the run's shared workspace build archive.

## Decision

- **Cache `brain-kit-native-runtime:1` by exact Dockerfile content digest.**
  Every `runtime_host` shard restores `tmp/native-runtime-image-cache` through
  the pinned `actions/cache@v5` step in the shared local composite action
  (`.github/actions/native-runtime-image/action.yml`), keyed strictly by
  `native-runtime-image-v1-<platform>-<arch>-<sha256>` computed from
  `scripts/native-proof/Dockerfile` (`nativeImageInputs`,
  `scripts/native-image-cache.ts`). No `restore-keys` prefix fallback is
  permitted: any change to the Dockerfile misses and rebuilds.
- **Refuse unpinned or context-copying Dockerfiles before caching.**
  `nativeImageInputs` (`scripts/native-image-cache.ts`) verifies that
  `scripts/native-proof/Dockerfile` starts from an `@sha256:`-pinned base image
  and contains no `COPY` or `ADD` instructions whose inputs would sit outside
  the key.
- **Verify before loading and fail closed to a local rebuild.** On a cache hit,
  `prepareNativeImage` (`scripts/native-image-cache.ts`) checks the restored
  `manifest.json` (`version`, `image`, `platform`, `arch`, `dockerfileSha256`,
  `key`, `imageId`, `tarBytes`, `tarSha256`), streams `image.tar.gz` through
  SHA-256, runs `docker load`, and verifies that `docker image inspect` matches
  the recorded `imageId`. Any mismatch or load error deletes the rejected cache
  files, logs the cause, and falls through to a clean `docker build` from
  `scripts/native-proof/Dockerfile`, then atomically writes a verified archive
  and manifest for the post-job cache save.
- **Keep host setup overlapped and inside the existing 12-minute setup budget.**
  `runtime_host` launches host package installation (`bubblewrap`, `iproute2`,
  `poppler-utils`, `btrfs-progs`, `build-essential`, plus `apparmor` when
  active) in one `apt-get` pass via `scripts/ci-runtime-setup.sh --start --native-host`
  immediately after installation, overlapping with `plan`, `actions/cache`
  restore, and `prepareNativeImage`. Joining via
  `scripts/ci-runtime-setup.sh --wait --native-image-cache tmp/native-runtime-image-cache`
  preserves the separate 12-minute setup cap and fails closed if either host
  setup or image preparation exits non-zero.
- **Remove `--native` from `runtime` and consume `workspace-build.tar` in
  `runtime` and `captures`.** `runtime` never invokes Btrfs, loop devices, or
  `brain-kit-native-runtime:1`; it starts the standard non-native runtime setup
  beside planning, unpacks `workspace-build.tar`, and runs its four independent
  runtime proof commands concurrently (`executeProofCommands`,
  `scripts/ci-proof.ts`). `captures` unpacks `workspace-build.tar`, verifies
  freshness (`verifyPrebuiltWorkspace`, `scripts/captures/prebuilt.ts`), and
  skips rebuilding inside Docker.
- **Stay read-only and fork-safe without adding a CI job.** Caching lives
  inside `runtime_host` under the existing `{ contents: read, actions: read }`
  workflow token. Fork pull requests read the default branch's cache cleanly on
  hit and build locally on miss without needing cache write access. Keeping the
  exact job set of `.github/workflows/ci.yml` preserves merge-queue verification
  (`HANDLED_WORKFLOW_JOBS`, `scripts/merge/integration-proof.ts`).
- **The workflow guard owns the contract.** `workflowProblems`
  (`scripts/checks/check-ci-workflows.ts`) requires exact-key cache restore
  without `restore-keys` in `runtime_host`, rejects `--native` in `runtime`,
  and enforces parity with `.github/workflows/heavy-feedback.yml`.

## Why

After `runtime_host` split into three matrix shards
([hosted-proof-topology.md](hosted-proof-topology.md)), every shard spent
77–93 s rebuilding the same `brain-kit-native-runtime:1` image (~55–65 s) and
running three separate `apt-get install` invocations on host (~20–30 s), while
`runtime` also ran `--native` (33–77 s) despite never using the native image or
Btrfs tools. Overlapping host `apt-get` with planning and loading the verified
cached archive reduces `runtime_host` setup from ~77–93 s to ~18–25 s per shard
on cache hit (~60–75 s saved per shard) and eliminates the redundant `apt-get`
and Docker build in `runtime`.

### Rejected alternatives

- **A dedicated `native_image` build job uploading a Docker tar artifact.**
  Adds a new workflow job that `scripts/merge/integration-proof.ts` on `main`
  would reject as an unexpected job during merge verification, and still
  rebuilds the unchanged Dockerfile on every run rather than reusing across
  runs.
- **Publishing `brain-kit-native-runtime:1` to an external container registry
  (GHCR/Docker Hub).** Introduces external registry credentials, push
  permissions on CI workflows, and remote tag trust outside the repository's
  read-only contribution model ([github-actions-ci.md](github-actions-ci.md)).
- **`actions/cache` with `restore-keys` prefix fallback or Buildx unverified
  layer reuse.** A prefix fallback could restore an archive built from an older
  Dockerfile when an apt package list changes; strict exact-key matching plus
  manifest and SHA-256 verification eliminates stale reuse.

## Proportionate containment checklist

Answers the checklist in
[proportionate-containment.md](proportionate-containment.md#checklist-for-a-new-or-changed-guard):

1. **Uncertain scope:** One runner's restored `tmp/native-runtime-image-cache`
   archive for `brain-kit-native-runtime:1`.
2. **Restricted fallback before refusal:** Any missing, stale, truncated,
   tampered, or unloadable cache entry is discarded and replaced by a clean
   local `docker build` from `scripts/native-proof/Dockerfile` inside the same
   12-minute setup budget; proof is refused only if the clean local build itself
   fails.
3. **Automatic recovery:** Self-healing on the next run — a rejected cache
   entry is deleted locally before rebuilding and replaced with a freshly
   verified archive and manifest.
4. **Boot/startup behaviour:** Never blocks unrelated jobs (`unit`, `runtime`,
   `verify`, `pack`, `browser`, `layout`, `captures`, `endurance`).
5. **Durable cause:** Every cache hit, miss, and rejected-cache fallback emits
   a structured `BRAIN_NATIVE_IMAGE_CACHE` receipt naming `outcome`,
   `fallbackReason`, `dockerfileSha256`, `imageId`, `tarBytes`, and
   `elapsedSeconds`.
