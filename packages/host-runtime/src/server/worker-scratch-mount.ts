/**
 * The scratch area's own check (#1626): whether `<brain>/.brain/scratch` may be
 * bound read-write for this worker. It asks git through a maintenance worker,
 * so it sits above the launcher and the maintenance worker, which never import
 * it; the fixed paths and the sandbox note stay in `worker-sandbox.ts` below
 * them (#2530).
 */
import { closeSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { BRAIN_SCRATCH_DIR } from "@schlessera/brain-common/internal/worker-areas";
import {
  at,
  openDirectory,
  type MaintenanceHost,
  type WorkerMount,
} from "@schlessera/brain-ui-sdk/internal";
import { brainGitSteps } from "./maintenance-worker.js";
import { MaintenanceTempBusyError } from "./maintenance-temp-budget.js";
import { runWorkerStepsSync, workerStep, type WorkerSteps } from "./worker-steps.js";
import {
  mountPointsUnder,
  realBrainDirectory,
  scanForOutsideLinks,
  WORKER_MOUNT_SCAN_LIMIT,
  type ScannedAlias,
} from "./worker-mount-scan.js";

/**
 * Unlinks the scanned alias below `dir` only if it is still the regular file
 * the walk saw. Every directory on the way is opened through its parent's
 * descriptor with `O_NOFOLLOW`, and the unlink goes through the last one, so
 * a symlink swapped in mid-way cannot redirect it out of `dir`.
 */
function unlinkScanned(dir: string, alias: ScannedAlias): void {
  const segments = [...alias.segments];
  const name = segments.pop()!;
  let fd = openDirectory(dir);
  try {
    for (const segment of segments) {
      const next = openDirectory(at(fd, segment));
      closeSync(fd);
      fd = next;
    }
    const info = lstatSync(at(fd, name), { bigint: true });
    if (!info.isFile() || `${info.dev}:${info.ino}` !== alias.inode) {
      throw Object.assign(new Error(`${alias.rel} changed after the walk`), { code: "ECHANGED" });
    }
    unlinkSync(at(fd, name));
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether git excludes the scratch directory, asked of git itself as core's
 * `scratchIgnored` does, and in the same cases: the brain has its own `.git`
 * or sits inside a parent repository (`isGitRepo`). A brain in no repository
 * has nothing to commit it into; core still refuses its own scratch writes
 * until it is ignored. Git reads the brain's configuration, so it runs in a
 * credential-free maintenance worker (#1648), which names the brain a safe
 * directory itself; a worker that cannot run leaves scratch read-only.
 */
function hasAncestorGit(brain: string): boolean {
  for (let dir = dirname(brain); ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
  }
}

function* scratchIgnoredByGit(
  brain: string,
  maintenance?: MaintenanceHost,
): WorkerSteps<true | { refused: string }> {
  const git = Bun.which("git");
  const own = Boolean(lstatSync(join(brain, ".git"), { throwIfNoEntry: false }));
  const deadline = Date.now() + (maintenance?.admissionWaitMs ?? SCRATCH_ADMISSION_WAIT_MS);
  if (!git) {
    return own
      ? { refused: "git is not available to confirm .brain/scratch/ is gitignored" }
      : true;
  }
  // Query check-ignore directly first: inside either an own repo or a parent
  // repo, exit 0 (ignored) and exit 1 (not ignored) settle in one maintenance
  // worker instead of running rev-parse first. Only exit 128 without a local
  // `.git` needs parent-repo disambiguation.
  const exitCode = yield* admittedGitSteps(
    brain,
    ["check-ignore", "-q", "--no-index", "--", BRAIN_SCRATCH_DIR],
    deadline,
    maintenance,
  );
  if (exitCode === 0) return true;
  if (exitCode === 1) {
    return {
      refused:
        ".brain/scratch/ is not gitignored, so a file written there could be committed; run `brain doctor --fix` outside a hosted turn",
    };
  }
  if (exitCode === 127) {
    return {
      refused: own
        ? "git could not confirm .brain/scratch/ is gitignored"
        : "git could not run to confirm .brain/scratch/ is gitignored",
    };
  }
  if (!own && exitCode === 128) {
    if (!hasAncestorGit(brain)) return true;
    const inRepo = yield* admittedGitSteps(
      brain,
      ["rev-parse", "--git-dir"],
      deadline,
      maintenance,
    );
    if (inRepo === 127)
      return { refused: "git could not run to confirm .brain/scratch/ is gitignored" };
    if (inRepo !== 0) return true;
  }
  return { refused: "git could not confirm .brain/scratch/ is gitignored" };
}

/**
 * How long an awaited scratch check waits for a busy maintenance budget
 * (#4079). A turn's own short maintenance commands, such as a reference
 * resolution or another turn's check, finish well inside it; a long holder,
 * such as an index, still leaves scratch read-only after it rather than
 * holding the turn's start.
 */
const SCRATCH_ADMISSION_WAIT_MS = 3_000;

/**
 * One scratch-check Git query, admitted by `deadline`. An awaited runner
 * waits for the budget to free and tries again; a synchronous one refuses
 * at once, as before.
 */
function* admittedGitSteps(
  brain: string,
  args: readonly string[],
  deadline: number,
  maintenance?: MaintenanceHost,
): WorkerSteps<number> {
  const { admissionWaitMs: _wait, ...host } = maintenance ?? {};
  for (;;) {
    try {
      return yield* brainGitSteps(brain, args, { ...host, tempKind: "scratch_query" });
    } catch (error) {
      if (!(error instanceof MaintenanceTempBusyError) || Date.now() >= deadline) throw error;
      const freed = yield* workerStep<boolean>(
        () => {
          throw error;
        },
        () => error.freedWithin(deadline - Date.now()),
      );
      if (!freed) throw error;
    }
  }
}

/**
 * `<brain>/.brain/scratch`, created when missing and bound read-write when it
 * is a real, gitignored directory with no mount below it. A scratch name whose
 * file also has a name outside scratch is unlinked first: scratch is
 * disposable, and the other name keeps its data.
 */
export function resolveScratchMount(
  brain: string,
  maintenance?: MaintenanceHost,
): { mount: WorkerMount; removed: string[] } {
  return runWorkerStepsSync(resolveScratchMountSteps(brain, maintenance));
}

/** `resolveScratchMount` as steps: its git check runs in a worker a caller can await (#2416). */
export function* resolveScratchMountSteps(
  brain: string,
  maintenance?: MaintenanceHost,
): WorkerSteps<{ mount: WorkerMount; removed: string[] }> {
  const dir = realBrainDirectory(brain, BRAIN_SCRATCH_DIR, true);
  if (dir === null || typeof dir === "object")
    return { mount: { writable: false, reason: dir?.refused ?? "missing" }, removed: [] };
  if (mountPointsUnder(dir).length)
    return {
      mount: { writable: false, reason: ".brain/scratch/ is or contains a mount point" },
      removed: [],
    };
  const scan = scanForOutsideLinks(brain, dir);
  if (scan.overLimit)
    return {
      mount: {
        writable: false,
        reason: `.brain/scratch/ holds more than ${WORKER_MOUNT_SCAN_LIMIT} entries; run \`brain scratch prune\``,
      },
      removed: [],
    };
  if (scan.unverified)
    return {
      mount: {
        writable: false,
        reason: `.brain/scratch/ could not be verified: ${scan.unverified}`,
      },
      removed: [],
    };
  if (scan.brainInside)
    return {
      mount: { writable: false, reason: ".brain/scratch/ contains the brain itself" },
      removed: [],
    };
  const removed: string[] = [];
  for (const alias of scan.aliases) {
    const rel = alias.rel;
    try {
      unlinkScanned(dir, alias);
      removed.push(rel);
    } catch (error) {
      return {
        mount: {
          writable: false,
          reason: `the scratch alias ${rel} could not be removed (${(error as NodeJS.ErrnoException).code ?? error})`,
        },
        removed,
      };
    }
  }
  const ignored = yield* scratchIgnoredByGit(brain, maintenance);
  if (ignored !== true) return { mount: { writable: false, reason: ignored.refused }, removed };
  return { mount: { writable: true, path: dir }, removed };
}
