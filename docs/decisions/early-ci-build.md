# Main's workspace build starts with the run

**2026-12-10, maintainer decision D5 on [#5808](https://github.com/schlessera/brain-kit/issues/5808#issuecomment-7594116071).**
It amends [shared-ci-build.md](shared-ci-build.md) in one respect: on every
event but a pull request, the one workspace build no longer waits for the
metadata job. The rest of that record still binds: one build per run, the
unzipped archive, the consumers' fail-closed unpack, and a failed build
counting as `pack`'s failure.

## Decision

- **Two build jobs, one per run.** `build` keeps its pull-request shape: it
  needs `changeset` and runs only when `pack`, `browser`, `layout`,
  `endurance` or `browser_determinism` is selected. `build_early`, named
  `build (early)`, needs nothing and runs on main pushes, schedules and manual
  dispatches. Their conditions are complements
  (`github.event_name == 'pull_request'` and its negation), so a run never
  builds twice. Both run the same steps and upload the same
  `workspace-build.tar`.
- **The consumers need both builds and run on either.** Each of the five needs
  `[changeset, build, build_early]` and runs only when one of the two
  succeeded. A failed or skipped build still skips every selected consumer,
  and the proof aggregate refuses each one (`proofProblems`,
  `scripts/ci-proof.ts`).
- **A failed early build is still `pack`'s failure on main.** The red-main
  coordinator takes a job's category from the first word of its check name
  (`jobCategory`, `scripts/red-main/red-main-coordinator.ts`), so
  `build (early)` counts as `build`, which counts as `pack`.
- **A main push that selects no consumer still builds.** That unused job is
  the accepted cost. Its failure is recorded as `pack`'s like any failed
  build's: a main that does not build is red whatever the push selected.
- **Draft heavy feedback keeps the pull-request shape.** It plans a pull
  request only after admission has refused a stale, ready, closed or foreign
  head, so its build still waits for that plan. The guard compares its jobs
  with ci.yml's as a pull request runs them and refuses an early build there
  (`feedbackJob` and `heavyFeedbackWorkflowProblems`,
  `scripts/checks/check-ci-workflows.ts`).
- **The merge path expects the early build skipped.** A ready confirmation is
  a pull request, so its job inventory lists `build (early)` as skipped. A run
  in which it ran, is missing or appears twice is refused (`EARLY_BUILD`,
  `scripts/merge/integration-proof.ts`).
- **The workflow guard owns the shape.** `scripts/checks/check-ci-workflows.ts`
  refuses a build that runs outside pull requests, an early build that waits
  for anything, runs on a pull request, carries another name or differs from
  `build` in its steps or limit, and a consumer that does not need or accept
  both builds.

## Why

Main run [48556454996](https://github.com/schlessera/brain-kit/actions/runs/48556454996)
(`3a60e66e`, offsets from the run's creation):

| Job          | Start | End   |
| ------------ | ----- | ----- |
| `changeset`  | 4 s   | 66 s  |
| `build`      | 69 s  | 153 s |
| `endurance`  | 156 s | 841 s |
| `layout (1)` | 156 s | 975 s |

- **The build waited about a minute before it started.** On a main push it
  uses nothing from the metadata job but the selection, and schedules and
  manual dispatches always select `pack`, `browser`, `layout` and
  `endurance`. Started with the run, it would have ended at about 88 s, so
  the consumers start about 60 s earlier.
- **It is main's critical path once the hosted topology lands.** With eight
  unit partitions, four layout shards and a three-job `runtime_host`
  ([#5813](https://github.com/schlessera/brain-kit/pull/5813)), the longest
  chain is `changeset` → `build` → the fixed ten-minute endurance test. The
  layout, browser and pack paths start earlier by the same amount.
- **Pull requests keep waiting.** Drafts and ready synchronize runs select
  none of `pack`, `browser`, `layout` and `endurance`, and ready confirmation
  selects only `pack` among them (`proofSelections`, `scripts/ci-plan.ts`;
  `POST_MERGE_CATEGORIES`, `scripts/red-main/red-main.ts`). An early build on
  every pull-request push would mostly go unused, and it would start before
  the red-main gate and candidate admission in the metadata job.

## Rejected

- **One build job without `needs` on every event.** Every pull-request push
  would build, mostly for nothing, ahead of its red-main gate and admission.
- **An early build in draft heavy feedback.** It would check out and build the
  requested head before admission could refuse it, and hold a runner through
  admission's bounded yielding to ready confirmation.
