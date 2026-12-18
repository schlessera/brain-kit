# Browser proof shards and tiered endurance cadence

**2026-12-17, maintainer rulings on
[#6425](https://github.com/schlessera/brain-kit/issues/6425) on hosted browser
shard count and recording endurance cadence.**

This record supersedes two sentences of frozen records, which stay as written:

- "Main and exhaustive runs now use eight unit partitions and every run four
  layout shards; browser keeps three."
  ([hosted-proof-topology.md](hosted-proof-topology.md)). Browser now runs in
  four shards, matching layout.
- "Native endurance retains its original 650,000 ms timeout and <605,000 ms
  wall assertion, so a broken audio limit cannot pass via the later backstop."
  ([design-kit/offline-continuity.md](design-kit/offline-continuity.md#recording-clocks-2026-11-01-3225)).
  The full ten-minute real-time soak with that timeout and wall assertion now
  runs on nightly scheduled runs and manual `BRAIN_ENDURANCE_FULL=1`
  invocations, while `main` pushes and draft heavy feedback run a tiered
  endurance proof. Endurance is a post-merge category, so pull-request
  confirmation does not run it. Every product recording limit in `packages/ui-react/src/` stays
  unchanged.

## Decision

### Ruling A: tiered endurance cadence

- **Default cadence (`main` pushes and draft heavy feedback).**
  `packages/ui-react/tests/browser/recordings.endurance.tsx` runs two
  consecutive proofs inside the pinned offline Chromium container:
  1. A **2.5-minute (150 s) real-time `MediaRecorder` capture** at a 250 ms
     timeslice (at least 450 real sequential IndexedDB chunk commits; 508 and
     523 observed), proving live
     encoding, quota accounting, fresh-store IndexedDB recovery, full WebM/Opus
     concatenation, SHA-256 integrity, `AudioContext.decodeAudioData` duration
     agreement, lock release and microphone teardown.
  2. A **fast synthetic 10-minute (600 s, 2,400-chunk) WebM/Opus stress test**
     (`extractWebmOpus` and `buildSyntheticWebmChunks`,
     `packages/ui-react/tests/browser/offline/webm-opus-stress.ts`) constructed
     from the real EBML/Segment/Tracks prefix and real Chromium-encoded Opus
     packets captured in part 1. It drives every chunk through production
     packet accounting (`createEncodedDurationMeter`,
     `packages/ui-react/src/voice/encoded-duration.ts`) and 2,400 sequential
     IndexedDB commits in `createRecordingStore`, verifies the exact 600,000 ms
     boundary rejects the overflow chunk with `limit`, hashes the full
     concatenated stream and decodes all 600 seconds via `decodeAudioData`.
- **Full ten-minute cadence (nightly `schedule` and manual
  `BRAIN_ENDURANCE_FULL=1`).** The nightly `schedule` run of
  `.github/workflows/ci.yml` is the only hosted path: its endurance job sets
  `BRAIN_ENDURANCE_FULL=1`, and `scripts/ci-proof.ts` also sets it whenever
  `GITHUB_EVENT_NAME === "schedule"`. `.github/workflows/heavy-feedback.yml`
  mirrors that job's expression but has no `schedule` trigger, so draft
  feedback always runs the default tier. A manual full run is local:
  `BRAIN_ENDURANCE_FULL=1 node scripts/visual.mjs --project=ui-react-endurance`,
  which forwards the variable into the pinned container. When it is set,
  `recordings.endurance.tsx` runs the original
  ten-minute real-time `AUDIO_FIXTURES` (`packages/ui-react/tests/browser/offline/audio-fixtures.ts`)
  `note10m05s` soak with its unchanged 650,000 ms timeout and `< 605,000 ms`
  wall assertion against `RECORDING_MAX_MS`
  (`packages/ui-react/src/lib/recordings.ts`).
- **Product timings never move.** The 600,000 ms audio limit, 540,000 ms
  warning, 100 MiB aggregate storage cap and 660,000 ms monotonic wall backstop
  in `packages/ui-react/src/` remain untouched; controlled-timer and boundary
  proofs in `packages/ui-react/tests/browser/recording-limits.offline.tsx`
  continue to assert those exact values on every layout run.
- **Dedicated endurance config and closure.** `ui-react-endurance` runs from
  its own minimal config (`packages/ui-kit/vitest.endurance.config.ts`) rather
  than `packages/ui-kit/vitest.config.ts`, so `discoverBrowserClosures`
  (`scripts/browser-input-closure.ts`) resolves endurance with zero unresolved
  edges instead of falling back to broad selection on unrelated server or core
  changes.

### Ruling B: four browser shards

- **`PROOF_SHARDS.browser` rises from three to four.** `PROOF_SHARDS`
  (`scripts/proof-shards.ts`) sets `{ browser: 4, layout: 4 }`. Both
  `.github/workflows/ci.yml` and `.github/workflows/heavy-feedback.yml` run
  `browser` with `matrix.shard: [1, 2, 3, 4]` and `--shard=${{ matrix.shard }}/4`.
- **Single source of truth and workflow guard.** The workflow guard
  (`workflowProblems`, `scripts/checks/check-ci-workflows.ts`) refuses any
  matrix or divisor that disagrees with `PROOF_SHARDS`, and the merge path
  (`verifyIntegrationProof`, `scripts/merge/integration-proof.ts`) requires all
  four browser shards by name whenever `browser` is selected.
- **Co-located diagram export and minimal producer closure.**
  `balanceBrowserSpecs` (`scripts/browser-shards.mjs`) co-locates all
  `diagrams-*` `diagrams-export.layout.tsx` specs onto one shard so only one of
  the four shards runs the native Chromium diagram producer while the other
  three skip producer setup via `selectDiagramExportProjects`
  (`scripts/diagram-export-producer.mjs`). That one producer copies only the
  resolved runtime dependency closure (`diagramRuntimePackages`,
  `scripts/diagram-export-installation.mjs`) instead of the full workspace
  `node_modules/`.
- **Parallel layout sub-projects stay on four shards.** `LAYOUT_PROJECTS`
  (`scripts/proof-shards.ts`) splits `ui-react-layout` into two complementary
  Vitest projects (`ui-react-layout-a` and `ui-react-layout-b`) so each of the
  four layout shards drives two Chromium contexts concurrently while preserving
  `--browser.fileParallelism=false`.

## Why

On hosted `ubuntu-24.04` runners (4 vCPU, 16 GiB RAM):

- **Browser memory and wall-clock headroom.** With three browser shards, peak
  RSS reached 12.2 GiB on 16 GiB runners and monolithic files (`subjects`,
  `navigation-reach.desktop`, `phone-navigation`) pinned shard wall time while
  duplicating the 1.44 GB native diagram producer setup across two shards.
  Splitting those specs, co-locating the diagram-export pair onto one shard and
  raising `PROOF_SHARDS.browser` from three to four lowers peak per-shard RAM
  to ~9 GiB and spreads browser work across four runners matching `layout`.
- **Endurance feedback time and false selection.** Before this change,
  `discoverBrowserClosures` pulled `packages/ui-kit/vitest.config.ts` into
  `endurance`, producing 1,221 unresolved edges across 1,953 files and forcing
  the ~682-second endurance job to run on almost every unrelated commit.
  Isolating `vitest.endurance.config.ts` drops endurance to 0 unresolved edges
  (422 files) so unrelated server/core commits skip it, and tiering the default
  cadence cuts selected `main`/PR endurance runs from ~682 s to ~160–190 s
  (-70%) while retaining the full ten-minute real-time soak on nightly
  schedules and on-demand `BRAIN_ENDURANCE_FULL=1` runs.

## Alternatives rejected

- **Dropping the real-time soak from default endurance altogether.** Rejected.
  Synthetic chunks alone do not exercise live Chromium `MediaRecorder`
  encoding, real WebAudio microphone streams or sustained asynchronous
  IndexedDB writes. Running 150 s at a 250 ms timeslice commits at least 450
  real chunks (508 and 523 observed) — the commit scale of the 10-minute 1 s
  run, whose test asserts more than 500 — in a quarter of the wall time.
- **Lowering `RECORDING_MAX_MS` in production or under a test flag.** Rejected.
  Test speedups must not alter product limits or introduce test-only branches
  into shipped recording code (`docs/process/testing.md`).
- **Enabling `--browser.fileParallelism=true` globally instead of splitting
  layout into two projects and browser into four shards.** Rejected. Vitest 4's
  browser pool ignores root `maxWorkers` (#853), overcommitting CPU and RAM on
  16 GiB runners. Two complementary layout projects cap per-runner layout
  concurrency deterministically at two while four browser shards give browser
  clean memory headroom.
- **Raising `PROOF_SHARDS.browser` beyond four.** Rejected. Four shards match
  `PROOF_SHARDS.layout`, align with the split `subjects` and `navigation-reach`
  files and avoid diminishing returns from container startup overhead on each
  additional runner.
