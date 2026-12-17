/**
 * One unreadable directory below the brain root skips that subtree in the
 * maintenance attribute walk instead of failing every maintenance launch
 * (#5700). The native checkpoint keeps the directory's mode, so the fixture
 * locks it in the prepared view the walk and the worker read.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as output from "../../host-runtime/src/server/worker-native-output.js";
import { prepareFixtureNativeWorkerOutput } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { git } from "../../core/tests/git-fixture";
import { brainCliCommand, createBrainClient, MIN_BRAIN_CLI_VERSION } from "../src/brain/client.js";
import { createRuntimeStatus } from "../src/activity/runtime-status.js";
import { startScratchPrune } from "../src/cron/scratch-prune.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { installFakeBrain } from "./helpers/fake-brain-cli.js";
import { installNativeHostFixtures } from "./helpers/native-host-fixture.js";
import * as sdk from "@schlessera/brain-host-runtime/internal";
import { nativeOutputFixture } from "../../host-runtime/tests/helpers/native-output-fixture.js";
import { prepareMaintenanceGit, unreadableSubtreesWarning } from "../src/brain/maintenance-git.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { createTestApp } from "./helpers/test-app.js";
import { lockPreparedOutput } from "./helpers/unreadable-view.js";
import type { SystemStatus } from "@schlessera/brain-ui-sdk/protocol";

const { createFixtureHostBoundary } = installNativeHostFixtures();
const asRoot = process.getuid?.() === 0;
const SEALED = "archive/sealed";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const remove of cleanup.splice(0).reverse()) remove();
});

function brainFixture(body?: string) {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-unreadable-"));
  cleanup.push(() => rmSync(brain, { recursive: true, force: true }));
  return populateBrain(brain, body);
}

function populateBrain(brain: string, body?: string) {
  git(brain, "init", "-q");
  mkdirSync(join(brain, "notes/voyage"), { recursive: true });
  mkdirSync(join(brain, SEALED), { recursive: true });
  writeFileSync(join(brain, ".gitattributes"), "*.md odysseus=ithaca\n");
  writeFileSync(join(brain, "notes/voyage/.gitattributes"), "*.md crew=twelve\n");
  writeFileSync(join(brain, `${SEALED}/.gitattributes`), "*.md odysseus=sealed crew=none\n");
  writeFileSync(join(brain, "harbor.md"), "Odysseus at the harbor.\n");
  writeFileSync(join(brain, "notes/voyage/raft.md"), "Odysseus builds a raft.\n");
  writeFileSync(join(brain, `${SEALED}/log.md`), "The Cyclops' cave.\n");
  writeFileSync(join(brain, ".gitignore"), "node_modules/\n");
  // A link loop the walk never follows (lstat): harmless before and after #5700.
  symlinkSync("loop", join(brain, "notes/loop"));
  git(brain, "add", "-A");
  git(brain, "commit", "-q", "-m", "Odysseus fixture");
  installFakeBrain(brain, body === undefined ? {} : { body });
  return brain;
}

/** Lock `relative` in every prepared maintenance view while `locked()` holds (`lockPreparedOutput`). */
function lockInPreparedViews(relative: string, locked: () => boolean, mode = 0) {
  const prepare = spyOn(output, "prepareNativeWorkerOutput").mockImplementation(
    async (brain, options) => {
      const prepared = await prepareFixtureNativeWorkerOutput(brain, options);
      return locked() ? lockPreparedOutput(prepared, relative, mode) : prepared;
    },
  );
  cleanup.push(() => prepare.mockRestore());
}

/**
 * `prepareMaintenanceGit` called directly over a prepared native output of
 * `brain`, its Git launches answered as a worker would: only the attribute
 * walk reads the tree. `lock` sets a directory's mode in the prepared view,
 * as a native checkpoint carries it. Returns every report the walk made.
 */
async function directWalk(
  make: (brain: string) => void,
  lock?: { relative: string; mode: number },
) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-unreadable-walk-")),
    brain = join(root, "brain");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(brain);
  make(brain);
  const fixture = await nativeOutputFixture(root, brain);
  const binary = Bun.which("git");
  const worker = spyOn(sdk, "runMaintenanceWorker").mockImplementation(async (input) => ({
    exitCode: 0,
    stdout: input.command[0] === binary ? "" : "a".repeat(40) + "\n",
    stderr: "",
    killed: false,
  }));
  const reports: (readonly unknown[])[] = [];
  try {
    if (lock) chmodSync(join(fixture.output.view.root, lock.relative), lock.mode);
    const result = await prepareMaintenanceGit(
      {
        brainPath: brain,
        command: [process.execPath, "--version"],
        env: {},
        credentials: true,
        readPaths: [],
      },
      {
        ...fixture.output,
        output: { ...fixture.output.output, target: "/tmp/brain-maintenance-output" },
      },
      undefined,
      undefined,
      (skipped) => reports.push(skipped),
    ).then(
      (spec) => ({ spec }),
      (error: unknown) => ({ error }),
    );
    return { ...result, reports };
  } finally {
    if (lock) chmodSync(join(fixture.output.view.root, lock.relative), 0o755);
    worker.mockRestore();
    await fixture.close();
  }
}

const program = `const fs=require("node:fs"),root=process.env.BRAIN_ROOT;
  const run=(...args)=>{const p=Bun.spawnSync(["git",...args],{stdout:"pipe",stderr:"pipe"});return {code:p.exitCode,out:p.stdout.toString()};};
  const attrs=run("check-attr","odysseus","crew","--","harbor.md","notes/voyage/raft.md","${SEALED}/log.md");
  const status=run("status","--porcelain=v1","--untracked-files=no");
  const sealed=fs.lstatSync(root+"/${SEALED}");
  process.stdout.write(JSON.stringify({attrs,status,mode:sealed.mode&0o777,dir:sealed.isDirectory()}));`;

test.skipIf(asRoot)(
  "an unreadable directory below the root skips its subtree; the launch runs, attributes and Git status are unchanged",
  async () => {
    const brain = brainFixture();
    let locked = true;
    const observability = createRecordingObservability();
    const runtime = createRuntimeStatus();
    const boundary = createFixtureHostBoundary({
      brainPath: brain,
      log: observability.logger("brain"),
      unreadableSubtrees: (skipped) => runtime.recordUnreadableSubtrees(skipped),
    });
    lockInPreparedViews(SEALED, () => locked);
    const version = await boundary
      .run({
        argv: [...brainCliCommand(brain), "--version"],
        env: {},
        credentials: false,
        gate: "shared",
        purpose: "Odysseus version probe",
      })
      .then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );
    expect(
      version instanceof Error ? version.message : "",
      "UNREADABLE_SUBTREE_DOES_NOT_FAIL_LAUNCH",
    ).not.toMatch(/EACCES.*scandir/);
    if (version instanceof Error) throw version;
    expect(version.exitCode, version.stderr).toBe(0);
    expect(version.stdout.trim(), "VERSION_PROBE_ANSWERED").toBe(MIN_BRAIN_CLI_VERSION);

    const result = await boundary.run({
      argv: [process.execPath, "--config=/dev/null", "--no-env-file", "-e", program],
      env: { PATH: "/usr/bin:/bin" },
      credentials: false,
      gate: "shared",
      purpose: "Odysseus attributes and status",
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const seen = JSON.parse(result.stdout) as {
      attrs: { code: number; out: string };
      status: { code: number; out: string };
      mode: number;
      dir: boolean;
    };
    expect(seen.attrs.code).toBe(0);
    expect(seen.attrs.out, "READABLE_ATTRIBUTES_KEPT_SEALED_ONES_ABSENT").toBe(
      "harbor.md: odysseus: ithaca\nharbor.md: crew: unspecified\n" +
        "notes/voyage/raft.md: odysseus: ithaca\nnotes/voyage/raft.md: crew: twelve\n" +
        `${SEALED}/log.md: odysseus: ithaca\n${SEALED}/log.md: crew: unspecified\n`,
    );
    expect(seen.status.code, "WORKER_GIT_STATUS_SUCCEEDS").toBe(0);
    expect(
      seen.status.out.split("\n").filter((line) => line.includes(SEALED)),
      "SKIPPED_SUBTREE_NOT_REPORTED_DELETED",
    ).toEqual([]);
    expect([seen.dir, seen.mode], "SKIPPED_SUBTREE_NOT_MASKED").toEqual([true, 0]);

    const warnings = observability.logs
      .records()
      .filter((row) => row.severity === "WARN")
      .map((row) => String(row.body))
      .filter((body) => body.includes(SEALED));
    expect(warnings, "ONE_WARN_PER_LAUNCH_NAMES_PATH").toHaveLength(2);
    expect(warnings[0]).toContain(`${SEALED} (EACCES)`);

    const status = runtime.snapshot().workerHost?.unreadableSubtrees;
    expect(status?.paths, "STATUS_ENTRY_ONCE_ACROSS_LAUNCHES").toEqual([
      { path: SEALED, code: "EACCES" },
    ]);
    expect(status?.more).toBe(0);

    locked = false;
    const readable = await boundary.run({
      argv: [...brainCliCommand(brain), "--version"],
      env: {},
      credentials: false,
      gate: "shared",
      purpose: "Odysseus version probe",
    });
    expect(readable.exitCode, readable.stderr).toBe(0);
    expect(runtime.snapshot().workerHost?.unreadableSubtrees, "READABLE_LAUNCH_CLEARS").toBe(
      undefined,
    );
  },
);

test.skipIf(asRoot)(
  "an unreadable root still refuses the whole launch with the existing error",
  async () => {
    const brain = brainFixture();
    const boundary = createFixtureHostBoundary({ brainPath: brain });
    lockInPreparedViews(".", () => true, 0o300);
    await expect(
      boundary.run({
        argv: [...brainCliCommand(brain), "--version"],
        env: {},
        credentials: false,
        gate: "shared",
        purpose: "Odysseus version probe",
      }),
    ).rejects.toThrow(/EACCES.*scandir/);
  },
);

test("the status names at most 20 skipped paths, counts the rest, and clears on an empty walk", () => {
  const runtime = createRuntimeStatus(() => new Date("2026-07-12T08:00:00Z"));
  const skipped = Array.from({ length: 23 }, (_, i) => ({
    path: `voyage/leg-${i}`,
    code: i % 2 ? ("EPERM" as const) : ("EACCES" as const),
  }));
  runtime.recordUnreadableSubtrees(skipped);
  expect(runtime.snapshot().workerHost?.unreadableSubtrees, "STATUS_BOUNDED_TO_20").toEqual({
    checkedAt: "2026-07-12T08:00:00.000Z",
    paths: skipped.slice(0, 20),
    more: 3,
  });
  runtime.recordUnreadableSubtrees([]);
  expect(runtime.snapshot().workerHost, "EMPTY_WALK_CLEARS_STATUS").toBeUndefined();
});

test.skipIf(asRoot)("the attribute walk itself still refuses an unreadable root", async () => {
  // The launch refuses an unreadable root earlier (its env-mask listing), so
  // only a direct call reaches the walk.
  const walked = await directWalk(populateBrain, { relative: ".", mode: 0o300 });
  expect("error" in walked ? String(walked.error) : "", "UNREADABLE_ROOT_REFUSED_BY_WALK").toMatch(
    /EACCES.*scandir/,
  );
  expect(walked.reports, "ROOT_NEVER_REPORTED_AS_SKIPPED").toEqual([]);
});

for (const code of ["ELOOP", "ENOENT"])
  test(`a ${code} below the root still refuses the walk`, async () => {
    const list = fs.readdirSync;
    const listing = spyOn(fs, "readdirSync").mockImplementation(((path: any, ...rest: any[]) => {
      if (String(path).endsWith("/notes/voyage"))
        throw Object.assign(new Error(`${code}: fixture, scandir '${String(path)}'`), { code });
      return Reflect.apply(list, fs, [path, ...rest]);
    }) as typeof fs.readdirSync);
    cleanup.push(() => listing.mockRestore());
    const walked = await directWalk(populateBrain);
    expect("error" in walked ? String(walked.error) : "", `${code}_REFUSED_BY_WALK`).toContain(
      `${code}: fixture`,
    );
    expect(walked.reports, `${code}_NEVER_REPORTED_AS_SKIPPED`).toEqual([]);
  });

test("a launch whose walk never runs leaves the last report alone", async () => {
  // Without Git metadata nothing is walked, so nothing is known about the tree.
  const walked = await directWalk((brain) =>
    writeFileSync(join(brain, "harbor.md"), "Odysseus at the harbor.\n"),
  );
  expect("spec" in walked ? walked.spec : walked.error).toBeUndefined();
  expect(walked.reports, "NO_WALK_NO_REPORT").toEqual([]);
});

test.skipIf(asRoot)(
  "a walk that skips a directory reports it, and a walk over a readable tree reports none",
  async () => {
    const locked = await directWalk(populateBrain, { relative: SEALED, mode: 0 });
    expect(locked.reports, "WALK_REPORTS_SKIPPED").toEqual([[{ path: SEALED, code: "EACCES" }]]);
    const readable = await directWalk(populateBrain);
    expect(readable.reports, "READABLE_WALK_REPORTS_EMPTY").toEqual([[]]);
  },
);

test.skipIf(asRoot)(
  "the scratch prune completes a pass over a brain with an unreadable directory",
  async () => {
    const brain = brainFixture(
      'if (args[0] === "scratch") console.log(JSON.stringify({ bytes: 0, pinned: { files: 0, bytes: 0 } }));',
    );
    const observability = createRecordingObservability();
    const boundary = createFixtureHostBoundary({ brainPath: brain });
    lockInPreparedViews(SEALED, () => true);
    const client = createBrainClient({ brainPath: brain, boundary });
    let answered = "";
    const pruner = startScratchPrune({
      every: () => () => {},
      log: observability.logger("cron"),
      brain: { scratchPrune: async (options) => (answered = await client.scratchPrune(options)) },
    });
    try {
      await pruner.tick();
    } finally {
      await pruner.close();
    }
    expect(
      observability.logs.records().map((row) => String(row.body)),
      "SCRATCH_PRUNE_PASS_COMPLETED",
    ).not.toContain("scratch prune failed; the next pass is in an hour");
    expect(JSON.parse(answered), "SCRATCH_PRUNE_ANSWERED").toEqual({
      bytes: 0,
      pinned: { files: 0, bytes: 0 },
    });
  },
);

test.skipIf(asRoot)(
  "/api/status carries the skipped subtree once across launches and drops it once the directory is readable",
  async () => {
    const t = await createTestApp({
      prepare: (brain) => void populateBrain(brain, 'if (args[0] === "stats") console.log("{}");'),
    });
    try {
      let locked = true;
      lockInPreparedViews(SEALED, () => locked);
      const unreadable = async () =>
        ((await (await t.fetch("/api/status")).json()) as SystemStatus).runtime?.workerHost
          ?.unreadableSubtrees;
      for (let launch = 0; launch < 2; launch++)
        expect((await t.fetch("/api/brain/stats")).status, "STATS_LAUNCH_RAN").toBe(200);
      const entry = await unreadable();
      expect(entry?.paths, "STATUS_NAMES_SKIPPED_PATH_ONCE").toEqual([
        { path: SEALED, code: "EACCES" },
      ]);
      expect(entry?.more).toBe(0);
      expect(Number.isNaN(Date.parse(entry!.checkedAt))).toBe(false);
      locked = false;
      expect((await t.fetch("/api/brain/stats")).status).toBe(200);
      expect(await unreadable(), "READABLE_LAUNCH_CLEARS_STATUS").toBeUndefined();
    } finally {
      await t.teardown();
    }
  },
);

test.skipIf(asRoot)(
  "a cron-process launch runs over an unreadable directory and logs the WARN on stderr",
  async () => {
    const brain = brainFixture();
    const state = mkdtempSync(join(tmpdir(), "odysseus-unreadable-cron-"));
    cleanup.push(() => rmSync(state, { recursive: true, force: true }));
    const native = createNativeAppFixture(brain);
    try {
      const proc = Bun.spawn(
        [
          process.execPath,
          "--config=/dev/null",
          "--no-env-file",
          "--preload",
          join(import.meta.dir, "fixtures/cron-unreadable-preload.ts"),
          join(import.meta.dir, "../src/bin/brain-ui-cron.ts"),
          "run",
          "odysseus-version",
          "--",
          ...brainCliCommand(brain),
          "--version",
        ],
        {
          cwd: "/",
          stdout: "pipe",
          stderr: "pipe",
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            BRAIN_PATH: brain,
            DB_PATH: join(state, "brain-ui.db"),
            ...native.env,
            ODYSSEUS_LOCKED_DIRECTORY: SEALED,
          },
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(code, `${stdout}\n${stderr}`).toBe(0);
      expect(stdout, "CRON_LAUNCH_RAN").toContain(MIN_BRAIN_CLI_VERSION);
      expect(
        stderr.split("\n").filter((line) => line.includes(`${SEALED} (EACCES)`)),
        "CRON_LOGS_ONE_WARN",
      ).toEqual([
        `[brain-ui-cron] ${unreadableSubtreesWarning([{ path: SEALED, code: "EACCES" }])}`,
      ]);
    } finally {
      await native.close();
    }
  },
);
