# Hosted unit worker concurrency: three workers per runner, two Chrome slots

**2026-12-17, maintainer ruling on [#6424](https://github.com/schlessera/brain-kit/issues/6424).**
This record supersedes the 2026-12-10 D3 keep-two ruling on
[#5808](https://github.com/schlessera/brain-kit/issues/5808) and one sentence of
[hosted-proof-topology.md](hosted-proof-topology.md), which stays as written:

- "Unit partitions keep two test processes each; D3 of #5808 measures a third
  first and changes nothing without a further ruling."

## Decision

- **Three unit workers per hosted 4-vCPU runner.**
  `HOSTED_UNIT_WORKERS` (`scripts/proof-shards.ts`) is `3`, and
  `categoryCommands` (`scripts/ci-proof.ts`) passes `--workers=3` to
  `scripts/unit-workers.ts` by default on hosted unit shards while keeping
  explicit `--workers=1` and `--workers=2` available for comparative
  measurement. Each worker keeps its own private overlay worktree, private
  dependency inodes, private maintenance temp ledger and offline network
  boundary (`runWorkers`, `scripts/unit-workers.ts`).
- **At most two concurrent Chrome-driving chunks.**
  `HOSTED_UNIT_MAX_CHROME_WORKERS` (`scripts/proof-shards.ts`) is `2`.
  `startWorkQueueServer` (`scripts/unit-queue-worker.ts`) tracks which sibling
  workers are actively running a browser chunk (identified by
  `runtimeBrowserSelection`, `scripts/runtime-test-builds.ts`). When two
  workers already hold Chrome chunks, the third worker is dispatched only
  ordinary chunks; once no ordinary chunks remain while two Chrome chunks are
  still in flight, the third worker receives `{ done: true }` and exits
  cleanly so its memory is released while the two active Chrome workers drain
  any remaining browser chunks sequentially as each finishes.
- **No weakening of isolation, coverage or deadlines.** Every discovered test
  file still runs exactly once under `BRAIN_REQUIRE_CHROME=1`, the offline
  network namespace, the per-chunk clean `HOME` check and the unchanged
  30-minute step budget. The dynamic queue completion check
  (`WorkQueueServer`, `scripts/unit-queue-worker.ts`) and merged report
  validation (`validateUnitReports`, `scripts/unit-proof-report.ts`) still
  refuse any omitted, duplicated or unexecuted file.

## Why

The earlier 2026-12-10 D3 trial on [#5808](https://github.com/schlessera/brain-kit/issues/5808)
(run [48598252005](https://github.com/schlessera/brain-kit/actions/runs/48598252005),
8 partitions × {2, 3} uncapped processes at `281b4ac939`) kept the cap at two:
across the four clean comparable partitions, mean partition time dropped 10%
(509 s → 456 s) while the slowest partition regressed 6% (560 s → 592 s) and
summed per-file time rose 29% (3,312 s → 4,257 s) because three uncapped
workers could launch three Chromium instances at once alongside unsplit
monolithic suites, and that ruling explicitly deferred revisiting three workers
until the heavy suites were split and balanced.

After splitting the monolithic suites, decoupling write-worker module graphs,
and introducing test-scoped SQLite/worker reuse, measurements across all 12
hosted `ubuntu-24.04` unit shards (4 vCPU, 16 GiB RAM) in schedule run
[49966492223](https://github.com/schlessera/brain-kit/actions/runs/49966492223)
(attempt 1, commit `5aeca06937ce911689855777e1576645dac7fc1f`) showed substantial
unused runner capacity under two workers:

| Metric across 12 hosted unit shards (2 workers)     | Observed range | Runner capacity |
| --------------------------------------------------- | -------------- | --------------- |
| Average VM CPU utilization during proof             | 49–68%         | 4 vCPU (100%)   |
| Sampled peak VM memory (`tmp/proof-resources.json`) | 2.3–4.0 GiB    | 16 GiB          |
| Per-worker ordinary chunk count                     | ~19 chunks     | —               |

- **Two workers left 32–51% of each runner's CPU and 12+ GiB of RAM idle.**
  Ordinary Bun unit tests spend substantial time awaiting SQLite fsyncs,
  loopback I/O and worker startups. Adding a third worker fills that idle
  headroom on the existing 4-vCPU runner without requesting more runners from
  GitHub Actions.
- **Chrome-driving runtime tests still contend if three launch at once.**
  Real headless Chromium processes spike multi-core CPU and compositor memory
  together (`*-runtime.test.ts`). Capping simultaneous browser chunks at two
  preserves the measured two-Chrome ceiling while letting the third worker
  retire ordinary Bun test chunks concurrently beside them.
- **Early exit on browser-only tail avoids polling and socket timeouts.**
  Because each worker executes chunks strictly sequentially, its next queue
  pull is an exact completion signal for its prior chunk. When two workers hold
  Chrome chunks and no ordinary chunks remain, returning `{ done: true }` to
  the third worker guarantees at least two live workers remain to drain every
  pending browser chunk without holding Unix sockets open past their 10-second
  timeout or busy-polling.

## Rejected alternatives

- **Three uncapped workers (allowing three simultaneous Chrome instances).**
  Three concurrent Chromium instances on 4 vCPU risk compositor and GPU-process
  contention, inflating `*-runtime.test.ts` durations and threatening
  fixed browser interaction watchdogs. The 2-slot cap captures the ordinary
  throughput win without adding a third concurrent Chrome.
- **Four workers per 4-vCPU runner.** Leaving zero CPU headroom for kernel
  overlayfs, SQLite write-worker threads, Chromium subprocesses and overlapped
  Docker-driving tests would trade throughput for tail latency spikes and
  timeout risk.
- **Static three-way partition instead of dynamic queue capping.** A static
  three-way file split cannot prevent three `*-runtime.test.ts` files from
  overlapping at the start of a shard, and amplifies skew whenever one file
  runs longer than its reviewed weight.
- **Adding more hosted unit shards instead of raising per-runner concurrency.**
  Each extra shard pays full checkout, `bun install`, runtime setup and
  prepared-tree overhead (~170 s of runner time per shard) and pushes closer to
  GitHub's job-inventory ceiling. Raising per-runner utilization extracts
  speedup from runners already provisioned.

## Known costs

- Each hosted unit shard mounts one additional private overlayfs worktree and
  copies its own worker metadata (~1–2 s setup), and peak VM memory rises from
  2.3–4.0 GiB toward ~3.5–5.5 GiB — still well inside the 16 GiB runner limit.
- Local `unit-workers.ts` invocations without `--workers` retain their existing
  local defaults (`localUnitWorkerCount`, `scripts/unit-workers.ts`) so
  developer laptops are not oversubscribed; only hosted proof defaults to
  `HOSTED_UNIT_WORKERS`.
