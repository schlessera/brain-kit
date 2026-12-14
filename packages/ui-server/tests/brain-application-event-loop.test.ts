// #5597: prepare-phase temp-file I/O and post-commit directory fsync run off
// the server's main event loop, while #1445's synchronous commit burst keeps
// zero awaits between final validation, linkSync/renameSync/unlinkSync, and
// turnTree.commit.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createKeyedLock,
  type BrainApplicationInput,
  type BrainApplicationResult,
} from "@schlessera/brain-ui-sdk/server";
import { contentHash, createBrainApplication, inProcessPlanner } from "../src/brain/application.js";
import { installSlowFsyncFault } from "./fixtures/brain-application-slow-fsync.js";

const path = "notes/raft.md";
const raw = "---\ntitle: Raft\ntype: note\nstatus: active\n---\nOdysseus repairs the raft.\n";

let root: string;

function openFdsUnder(dir: string): string[] {
  const realRoot = realpathSync(dir);
  const open: string[] = [];
  for (const entry of readdirSync("/proc/self/fd")) {
    try {
      const target = readlinkSync(`/proc/self/fd/${entry}`);
      if (target === realRoot || target.startsWith(`${realRoot}/`)) {
        open.push(`${entry}->${target}`);
      }
    } catch {
      // The /proc/self/fd descriptor itself closes between readdir and readlink.
    }
  }
  return open;
}

function listTempFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith(".brain-apply"));
}

async function waitForTicks(ticks: () => number, count: number): Promise<number> {
  const start = ticks();
  while (ticks() - start < count) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  return ticks() - start;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brain-application-loop-"));
  mkdirSync(join(root, "notes"), { recursive: true });
  mkdirSync(join(root, "projects/active"), { recursive: true });
  mkdirSync(join(root, "projects/archive"), { recursive: true });
  writeFileSync(join(root, path), raw);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("brain application event-loop responsiveness (#5597)", () => {
  test("prepare file fsync and post-commit directory fsync leave the event loop free while preserving #1445 commit-burst atomicity and durability", async () => {
    const fileEntered = Promise.withResolvers<void>();
    const fileRelease = Promise.withResolvers<void>();
    const dirEntered = Promise.withResolvers<void>();
    const dirRelease = Promise.withResolvers<void>();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    const healthUrl = `http://127.0.0.1:${server.port}/health`;
    const lock = createKeyedLock();
    const fault = await installSlowFsyncFault({
      syncStallMs: 60,
      onAsyncFsync: async ({ kind, index }) => {
        if (kind === "file" && index === 1) {
          fileEntered.resolve();
          await fileRelease.promise;
        } else if (kind === "dir" && index === 1) {
          dirEntered.resolve();
          await dirRelease.promise;
        }
      },
    });

    const receipts: BrainApplicationResult[] = [];
    const turnTreeBatches: Array<
      readonly { path: string; content: string | null; base: string | null; from?: string }[]
    > = [];
    let microtaskRan = false;
    const microtaskRanBeforeTurnTreeCommit: boolean[] = [];

    const apply = createBrainApplication({
      root,
      planner: inProcessPlanner,
      principalId: "odysseus",
      turnId: "turn-raft",
      signal: new AbortController().signal,
      isAuthorized: () => true,
      policy: {
        available: ["write", "archive", "staged"],
        autoAllowed: ["write", "archive", "staged"],
        lock,
      },
      approve: async () => true,
      record: (result) => receipts.push(result),
      beforeCommit: () => {
        microtaskRan = false;
        queueMicrotask(() => {
          microtaskRan = true;
        });
      },
      turnTree: {
        commit: (effects) => {
          if (effects.length) {
            microtaskRanBeforeTurnTreeCommit.push(microtaskRan);
            turnTreeBatches.push(effects.map((effect) => ({ ...effect })));
          }
        },
        barrier: async () => {},
      },
    });

    let applySettled = false;
    let secondEnteredPrepare = false;
    const secondWrite = async () =>
      apply({
        principalId: "odysseus",
        turnId: "turn-raft",
        input: {
          operation: "write",
          path: "notes/sail.md",
          expectedBaseHash: null,
          content: "Athena inspects the sail.\n",
        },
      });

    let firstHealthDuringPrepare = false;
    let firstHealthDuringDirSync = false;
    let settledBeforeDirSync = false;
    let tempsDuringDirSync: string[] = [];
    let nlinkDuringDirSync = 0;
    let turnTreeCountAtDirSync = 0;
    let secondSettledDuringDirSync = false;

    try {
      const pending = apply({
        principalId: "odysseus",
        turnId: "turn-raft",
        input: {
          operation: "write",
          path: "notes/new-oar.md",
          expectedBaseHash: null,
          content: "Odysseus carves a new oar.\n",
        },
      }).finally(() => {
        applySettled = true;
      });

      const firstStage = await Promise.race([
        fileEntered.promise.then(() => "file" as const),
        dirEntered.promise.then(() => "dir" as const),
        pending.then(() => "done" as const),
      ]);

      if (firstStage === "file") {
        await waitForTicks(fault.ticks, 2);
        const health = await fetch(healthUrl);
        firstHealthDuringPrepare = health.status === 200 && (await health.text()) === "ok";
        expect(applySettled, "APPLY_WAITS_FOR_PREPARE_FSYNC").toBe(false);
        fileRelease.resolve();
      } else {
        fileRelease.resolve();
      }

      const secondStage =
        firstStage === "dir"
          ? ("dir" as const)
          : await Promise.race([
              dirEntered.promise.then(() => "dir" as const),
              pending.then(() => "done" as const),
            ]);

      let secondPending: Promise<BrainApplicationResult> | undefined;
      if (secondStage === "dir") {
        // Commit burst already finished synchronously before dir fsync started.
        turnTreeCountAtDirSync = turnTreeBatches.length;
        tempsDuringDirSync = listTempFiles(join(root, "notes"));
        nlinkDuringDirSync = statSync(join(root, "notes/new-oar.md")).nlink;

        // Start a second application on the shared brain lock; it must wait until dir fsync settles.
        let secondSettled = false;
        secondPending = secondWrite().finally(() => {
          secondSettled = true;
        });

        await waitForTicks(fault.ticks, 2);
        const health = await fetch(healthUrl);
        firstHealthDuringDirSync = health.status === 200 && (await health.text()) === "ok";
        // Yield a macrotask so any premature resolution or lock release would show up.
        await new Promise<void>((resolve) => setImmediate(resolve));
        settledBeforeDirSync = applySettled;
        secondSettledDuringDirSync = secondSettled;
        secondEnteredPrepare = fault.records.filter((r) => r.kind === "file").length > 1;
        dirRelease.resolve();
      } else {
        dirRelease.resolve();
      }

      const result = await pending;
      const secondResult = secondPending ? await secondPending : undefined;

      expect(result.ok, result.message).toBe(true);
      expect(readFileSync(join(root, "notes/new-oar.md"), "utf8")).toBe(
        "Odysseus carves a new oar.\n",
      );
      if (secondResult) {
        expect(secondResult.ok, secondResult.message).toBe(true);
        expect(readFileSync(join(root, "notes/sail.md"), "utf8")).toBe(
          "Athena inspects the sail.\n",
        );
      }

      const firstFileSync = fault.records.find((r) => r.kind === "file");
      const firstDirSync = fault.records.find((r) => r.kind === "dir");
      expect(
        {
          blocking: firstFileSync?.blocking,
          ticks: (firstFileSync?.ticksDuring ?? 0) > 0,
          health: firstHealthDuringPrepare,
        },
        "PREPARE_FILE_FSYNC_LEAVES_EVENT_LOOP_FREE",
      ).toEqual({ blocking: false, ticks: true, health: true });

      expect(
        {
          blocking: firstDirSync?.blocking,
          ticks: (firstDirSync?.ticksDuring ?? 0) > 0,
          health: firstHealthDuringDirSync,
        },
        "POST_COMMIT_DIR_FSYNC_LEAVES_EVENT_LOOP_FREE",
      ).toEqual({ blocking: false, ticks: true, health: true });

      const blockingCalls = fault.records.filter((r) => r.blocking);
      expect(blockingCalls, "BRAIN_APPLICATION_NEVER_CALLS_FSYNC_SYNC").toEqual([]);

      expect(settledBeforeDirSync, "APPLY_WAITS_FOR_POST_COMMIT_DIR_FSYNC").toBe(false);
      expect(secondSettledDuringDirSync, "BRAIN_LOCK_HELD_UNTIL_DIR_FSYNC_SETTLES").toBe(false);
      expect(secondEnteredPrepare, "BRAIN_LOCK_BLOCKS_PEER_DURING_DIR_FSYNC").toBe(false);
      expect(microtaskRanBeforeTurnTreeCommit, "COMMIT_BURST_HAS_ZERO_AWAITS").toEqual([
        false,
        false,
      ]);
      expect(turnTreeCountAtDirSync, "TURN_TREE_COMMITTED_BEFORE_DIR_FSYNC").toBe(1);
      expect(tempsDuringDirSync, "TEMP_UNLINKED_BEFORE_DIR_FSYNC").toEqual([]);
      expect(nlinkDuringDirSync, "NEW_FILE_SINGLE_LINK_DURING_DIR_FSYNC").toBe(1);
      expect(openFdsUnder(root), "NO_FD_LEAKS_AFTER_SUCCESS").toEqual([]);
      expect(listTempFiles(join(root, "notes")), "NO_TEMP_LEAKS_AFTER_SUCCESS").toEqual([]);
      expect(receipts.length).toBeGreaterThanOrEqual(1);
    } finally {
      fileRelease.resolve();
      dirRelease.resolve();
      fault.restore();
      server.stop(true);
    }
  });

  test("real-time slowed fsync on both prepare and directory flush yields to concurrent timers during an archive move", async () => {
    const source = "projects/active/harbor.md";
    const content =
      "---\ntitle: Harbor\ntype: project\nstatus: active\n---\nOdysseus prepares the harbor.\n";
    writeFileSync(join(root, source), content);
    // Group-writable mode 0o664 is stripped to 0o644 under umask 0022 unless fchmod runs.
    chmodSync(join(root, source), 0o664);

    // Kept real time: the 40 ms fsync delay is the stimulus itself so a 1 ms timer
    // gets real wall-time turns during native IO (tmpfs fsync returns immediately).
    const fault = await installSlowFsyncFault({
      syncStallMs: 40,
      onAsyncFsync: async () => {
        await Bun.sleep(40);
      },
    });

    try {
      const apply = createBrainApplication({
        root,
        planner: inProcessPlanner,
        principalId: "odysseus",
        turnId: "turn-harbor",
        signal: new AbortController().signal,
        isAuthorized: () => true,
        policy: { available: ["archive"], autoAllowed: ["archive"], lock: createKeyedLock() },
        approve: async () => true,
        record() {},
      });

      const result = await apply({
        principalId: "odysseus",
        turnId: "turn-harbor",
        input: {
          operation: "archive",
          path: source,
          expectedBaseHash: contentHash(content),
        } as BrainApplicationInput,
      });

      expect(result.ok, result.message).toBe(true);
      expect(existsSync(join(root, source))).toBe(false);
      expect(statSync(join(root, "projects/archive/harbor.md")).mode & 0o7777).toBe(0o664);

      const fileSyncs = fault.records.filter((r) => r.kind === "file");
      const dirSyncs = fault.records.filter((r) => r.kind === "dir");
      expect(fileSyncs).toHaveLength(1);
      // Archive moves unlink source and link destination across two directories: both must sync.
      expect(dirSyncs).toHaveLength(2);
      expect(
        fileSyncs.every((r) => !r.blocking && r.ticksDuring > 0),
        "ARCHIVE_PREPARE_FSYNC_OFF_EVENT_LOOP",
      ).toBe(true);
      expect(
        dirSyncs.every((r) => !r.blocking && r.ticksDuring > 0),
        "ARCHIVE_DIR_FSYNC_OFF_EVENT_LOOP",
      ).toBe(true);
      expect(openFdsUnder(root), "NO_FD_LEAKS_AFTER_ARCHIVE").toEqual([]);
      expect(listTempFiles(join(root, "projects/active"))).toEqual([]);
      expect(listTempFiles(join(root, "projects/archive"))).toEqual([]);
    } finally {
      fault.restore();
    }
  });

  test("failing prepare fsync cleans temp files, empty directories, and fds with no leaks", async () => {
    const fault = await installSlowFsyncFault({
      onAsyncFsync: async ({ kind, index }) => {
        if (kind === "file" && index === 2) {
          throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
        }
      },
      onSyncFsync: ({ kind, index }) => {
        if (kind === "file" && index === 2) {
          throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
        }
      },
    });

    let turnTreeCommits = 0;
    try {
      const apply = createBrainApplication({
        root,
        planner: inProcessPlanner,
        principalId: "odysseus",
        turnId: "turn-prepare-fail",
        signal: new AbortController().signal,
        isAuthorized: () => true,
        policy: { available: ["staged"], autoAllowed: ["staged"], lock: createKeyedLock() },
        approve: async () => true,
        record() {},
        turnTree: {
          commit: (effects) => {
            if (effects.length) turnTreeCommits++;
          },
          barrier: async () => {},
        },
      });

      const result = await apply({
        principalId: "odysseus",
        turnId: "turn-prepare-fail",
        input: {
          operation: "staged",
          files: [
            {
              path: "new-voyage/first.md",
              expectedBaseHash: null,
              content: "Odysseus logs day one.\n",
            },
            {
              path,
              expectedBaseHash: contentHash(raw),
              content: "Odysseus replaces the raft.\n",
            },
          ],
        },
      });

      expect(result.ok).toBe(false);
      expect(result.code).toBe("application_failed");
      expect(result.message).toContain("EIO");
      expect(result.changes).toEqual([]);
      expect(turnTreeCommits, "PREPARE_FAILURE_NEVER_COMMITS_TURN_TREE").toBe(0);
      expect(readFileSync(join(root, path), "utf8")).toBe(raw);
      expect(existsSync(join(root, "new-voyage")), "EMPTY_CREATED_DIR_REMOVED").toBe(false);
      expect(listTempFiles(join(root, "notes")), "NO_TEMP_LEAKS_ON_PREPARE_FAIL").toEqual([]);
      expect(openFdsUnder(root), "NO_FD_LEAKS_ON_PREPARE_FAIL").toEqual([]);
    } finally {
      fault.restore();
    }
  });

  test("failing post-commit directory fsync closes all fds without leaking temps or corrupting turnTree", async () => {
    const source = "projects/active/harbor.md";
    const content =
      "---\ntitle: Harbor\ntype: project\nstatus: active\n---\nOdysseus prepares the harbor.\n";
    writeFileSync(join(root, source), content);

    const fault = await installSlowFsyncFault({
      onAsyncFsync: async ({ kind, index }) => {
        if (kind === "dir" && index === 2) {
          throw Object.assign(new Error("EIO: directory fsync failed"), { code: "EIO" });
        }
      },
      onSyncFsync: ({ kind, index }) => {
        if (kind === "dir" && index === 2) {
          throw Object.assign(new Error("EIO: directory fsync failed"), { code: "EIO" });
        }
      },
    });

    const turnTreeCalls: number[] = [];
    const receipts: BrainApplicationResult[] = [];
    const indexQueued: string[][] = [];

    try {
      const apply = createBrainApplication({
        root,
        planner: {
          planAdd: inProcessPlanner.planAdd,
          index: async (_root, _signal, paths) => {
            indexQueued.push([...(paths ?? [])]);
          },
        },
        principalId: "odysseus",
        turnId: "turn-dir-fail",
        signal: new AbortController().signal,
        isAuthorized: () => true,
        policy: { available: ["archive"], autoAllowed: ["archive"], lock: createKeyedLock() },
        approve: async () => true,
        record: (result) => receipts.push(result),
        turnTree: {
          commit: (effects) => {
            if (effects.length) turnTreeCalls.push(effects.length);
          },
          barrier: async () => {},
        },
      });

      const result = await apply({
        principalId: "odysseus",
        turnId: "turn-dir-fail",
        input: {
          operation: "archive",
          path: source,
          expectedBaseHash: contentHash(content),
        },
      });

      expect(result.ok).toBe(false);
      expect(result.code).toBe("application_failed");
      expect(result.message).toContain("directory fsync failed");
      // Both rename/link and unlink committed before dir fsync failed, so changes reflect reality.
      expect(result.changes.map((c) => c.path)).toEqual(["projects/archive/harbor.md", source]);
      expect(receipts).toEqual([result]);
      expect(turnTreeCalls, "TURN_TREE_COMMITTED_EXACTLY_ONCE_ON_DIR_FSYNC_FAIL").toEqual([2]);
      expect(existsSync(join(root, "projects/archive/harbor.md"))).toBe(true);
      expect(existsSync(join(root, source))).toBe(false);
      expect(listTempFiles(join(root, "projects/active"))).toEqual([]);
      expect(listTempFiles(join(root, "projects/archive"))).toEqual([]);
      expect(openFdsUnder(root), "NO_FD_LEAKS_ON_DIR_FSYNC_FAIL").toEqual([]);

      // Committed Markdown is still queued for indexing despite dir fsync failure.
      await apply.indexBatch.barrier();
      expect(indexQueued).toEqual([[source, "projects/archive/harbor.md"]]);
    } finally {
      fault.restore();
    }
  });

  test("abort during prepare fsync refuses cleanly; abort during post-commit dir fsync still finishes durability and returns committed", async () => {
    // 1. Abort during prepare-phase fsync: refuses as cancelled with zero effect or leaks.
    {
      const controller = new AbortController();
      const fault = await installSlowFsyncFault({
        onAsyncFsync: async ({ kind }) => {
          if (kind === "file") {
            controller.abort();
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        },
      });
      try {
        const apply = createBrainApplication({
          root,
          planner: inProcessPlanner,
          principalId: "odysseus",
          turnId: "turn-abort-prepare",
          signal: controller.signal,
          isAuthorized: () => true,
          policy: { available: ["write"], autoAllowed: ["write"], lock: createKeyedLock() },
          approve: async () => true,
          record() {},
        });
        const result = await apply({
          principalId: "odysseus",
          turnId: "turn-abort-prepare",
          input: {
            operation: "write",
            path,
            expectedBaseHash: contentHash(raw),
            content: "Odysseus aborts during prepare.\n",
          },
        });
        expect(result.ok, "ABORT_DURING_PREPARE_REFUSES").toBe(false);
        expect(result.code).toBe("cancelled");
        expect(result.changes).toEqual([]);
        expect(readFileSync(join(root, path), "utf8")).toBe(raw);
        expect(listTempFiles(join(root, "notes"))).toEqual([]);
        expect(openFdsUnder(root), "NO_FD_LEAKS_ON_PREPARE_ABORT").toEqual([]);
      } finally {
        fault.restore();
      }
    }

    // 2. Abort during post-commit directory fsync: commit already landed, so dir fsync completes and reports ok.
    {
      const controller = new AbortController();
      const fault = await installSlowFsyncFault({
        onAsyncFsync: async ({ kind }) => {
          if (kind === "dir") {
            controller.abort();
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        },
      });
      try {
        const apply = createBrainApplication({
          root,
          planner: inProcessPlanner,
          principalId: "odysseus",
          turnId: "turn-abort-dir",
          signal: controller.signal,
          isAuthorized: () => true,
          policy: { available: ["write"], autoAllowed: ["write"], lock: createKeyedLock() },
          approve: async () => true,
          record() {},
        });
        const result = await apply({
          principalId: "odysseus",
          turnId: "turn-abort-dir",
          input: {
            operation: "write",
            path,
            expectedBaseHash: contentHash(raw),
            content: "Odysseus reaches Ithaca.\n",
          },
        });
        expect(controller.signal.aborted).toBe(true);
        expect(result.ok, "ABORT_DURING_DIR_FSYNC_STILL_COMMITS").toBe(true);
        expect(result.changes).toEqual([
          { path, contentHash: contentHash("Odysseus reaches Ithaca.\n") },
        ]);
        expect(readFileSync(join(root, path), "utf8")).toBe("Odysseus reaches Ithaca.\n");
        expect(listTempFiles(join(root, "notes"))).toEqual([]);
        expect(openFdsUnder(root), "NO_FD_LEAKS_ON_DIR_ABORT").toEqual([]);
      } finally {
        fault.restore();
      }
    }
  });
});
