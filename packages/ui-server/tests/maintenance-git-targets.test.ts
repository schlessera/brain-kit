import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as startup from "../../host-runtime/src/server/worker-startup-view.js";
import * as sandbox from "../../host-runtime/src/server/worker-sandbox.js";
import type { MaintenanceGitManifest } from "../../host-runtime/src/server/maintenance-git-input.js";
import { createHostBoundary, hostExecution } from "../src/brain/host-boundary.js";
import { prepareMaintenanceGitTargets } from "../src/brain/maintenance-git.js";
import { createTestApp } from "./helpers/test-app.js";
import { createRecordingObservability } from "../src/observability/index.js";
import * as sdk from "@schlessera/brain-host-runtime/internal";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { createActivityStore } from "../src/activity/store.js";
import { runJob } from "../src/cron/run-job.js";
import { createUiDb } from "../src/db/client.js";
import { runMirrorSync } from "../src/brain/sync-mirror.js";

// The fixtures are not Btrfs subvolumes. A test of the managed-root check itself restores this.
let managed: ReturnType<typeof spyOn<typeof startup, "isManagedBrainRoot">>;
beforeEach(() => {
  managed = spyOn(startup, "isManagedBrainRoot").mockReturnValue(true);
});
afterEach(() => managed.mockRestore());

/** Directory metadata with a config: the checkout that gets the Git adapter. */
function adapterRepository(brain: string): void {
  mkdirSync(join(brain, ".git"), { recursive: true });
  writeFileSync(join(brain, ".git/config"), "[core]\n\tbare = false\n");
}
const PREPARED = ["config", "hooks", "info", "modules"];

for (const operation of ["run", "launch", "sync-run"] as const)
  test(`maintenance ${operation} on a path that is not the managed brain creates no Git target`, async () => {
    managed.mockRestore();
    const root = mkdtempSync(join(tmpdir(), "odysseus-unmanaged-git-targets-")),
      // Never the managed shape, on any filesystem: the last segment is not "brain".
      brain = join(root, "stale-ithaca");
    adapterRepository(brain);
    try {
      const boundary = createHostBoundary({
        brainPath: brain,
        dbPath: join(root, "ui.db"),
        nativeManager: {} as never,
        workerHost: () => ({ ok: true }),
      });
      const command = {
        argv: [process.execPath, "--version"],
        env: {},
        credentials: false,
        gate: "none" as const,
        purpose: "Odysseus unmanaged path",
      };
      const failure = await (
        operation === "launch"
          ? boundary.launch(command)
          : boundary.run({ ...command, sync: operation === "sync-run" })
      ).then(
        () => undefined,
        (error: Error) => error,
      );
      expect(failure?.message, "UNMANAGED_PATH_IS_REFUSED").toContain(
        "require the configured native Btrfs managed brain",
      );
      expect(readdirSync(join(brain, ".git")), "UNMANAGED_PATH_GETS_NO_GIT_TARGET").toEqual([
        "config",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test("targets created under umask 0077 stay searchable by the worker identity", () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-umask-git-targets-")),
    metadata = join(brain, ".git"),
    names = ["hooks", "info", "modules"];
  expect(Bun.spawnSync(["git", "init", "-q", "--template=", brain]).exitCode).toBe(0);
  const before = process.umask(0o077);
  try {
    prepareMaintenanceGitTargets(brain);
  } finally {
    process.umask(before);
  }
  try {
    const modes = names.map((name) => (lstatSync(join(metadata, name)).mode & 0o7777).toString(8));
    // The worker runs as another UID, which this test cannot. Give this UID
    // exactly what "other" got, then collect as the worker does.
    for (const name of names) {
      const target = join(metadata, name);
      chmodSync(target, (lstatSync(target).mode & 0o7) << 6);
    }
    const info = lstatSync(brain);
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--config=/dev/null",
        "--no-env-file",
        join(import.meta.dir, "../src/brain/maintenance-git-source.ts"),
        Bun.which("git")!,
        String(1024 ** 2),
        `${info.dev}:${info.ino}`,
      ],
      { cwd: brain, env: { PATH: "/usr/bin:/bin", HOME: brain }, stdout: "pipe", stderr: "pipe" },
    );
    expect(
      [child.exitCode, child.stderr.toString()],
      "SOURCE_COLLECTION_READS_THE_NEW_TARGETS",
    ).toEqual([0, ""]);
    expect(modes, "NEW_GIT_TARGET_MODE_IGNORES_THE_UMASK").toEqual(["755", "755", "755"]);
  } finally {
    for (const name of names)
      if (existsSync(join(metadata, name))) chmodSync(join(metadata, name), 0o700);
    rmSync(brain, { recursive: true, force: true });
  }
});

for (const operation of ["run", "launch", "sync-run", "sync-launch"] as const)
  test(`maintenance ${operation} prepares missing fixed Git targets before checkpoint acquisition without a boot probe`, async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-git-targets-")),
      brain = join(root, "brain"),
      stage = join(root, "stage");
    adapterRepository(brain);
    mkdirSync(join(brain, ".git/hooks"));
    mkdirSync(join(brain, ".git/info"));
    mkdirSync(stage);
    const original = lstatSync(join(brain, ".git/hooks"));
    const captured = new Error("fixture checkpoint captured"),
      results: number[] = [],
      targets: string[][] = [];
    const acquire = spyOn(startup, "prepareNativeWorkerStartupView").mockImplementation(
      async (path) => {
        targets.push(readdirSync(join(path, ".git")).sort());
        cpSync(join(path, ".git"), join(stage, ".git"), { recursive: true });
        // A separate UID cannot create children in the retained server-owned 0755
        // metadata parent. Remove owner-write here to exercise the same denial
        // without privilege changes, namespaces or native proof on this host.
        chmodSync(join(stage, ".git"), 0o555);
        const input: MaintenanceGitManifest = {
          relative: `.brain-maintenance-git-${crypto.randomUUID()}`,
          maximum: 1024 ** 2,
          files: ["config.json", "empty-config", "bin/git"].map((path) => ({
            path,
            data: Buffer.from("Odysseus fixture").toString("base64"),
            executable: path === "bin/git",
          })),
          scaffolds: (["hooks", "info", "modules"] as const)
            .filter((name) => !existsSync(join(stage, ".git", name)))
            .map((name) => ({ name })),
        };
        const installed = Bun.spawnSync(
          [
            process.execPath,
            "--config=/dev/null",
            "--no-env-file",
            join(import.meta.dir, "../../host-runtime/src/server/maintenance-git-input.ts"),
            String(input.maximum),
          ],
          {
            env: { BRAIN_ROOT: stage },
            stdin: Buffer.from(JSON.stringify(input)),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        results.push(installed.exitCode);
        throw captured;
      },
    );
    try {
      const boundary = createHostBoundary({
        brainPath: brain,
        dbPath: join(root, "ui.db"),
        nativeManager: {} as never,
        workerHost: () => ({ ok: true }),
      });
      boundary.status();
      expect(existsSync(join(brain, ".git/modules")), "STATUS_DOES_NOT_PREPARE_GIT_TARGETS").toBe(
        false,
      );
      const command = {
        argv: [process.execPath, "--version"],
        env: {},
        credentials: false,
        gate: "none" as const,
        purpose: "Odysseus checkpoint control",
      };
      if (operation === "sync-launch") {
        const worker = await boundary.launch({ ...command, sync: true });
        const [code, , error] = await Promise.all([
          worker.exited,
          new Response(worker.stdout).text(),
          new Response(worker.stderr).text(),
        ]);
        expect(code).toBe(1);
        expect(error).toBe(captured.message);
      } else
        await expect(
          operation === "sync-run"
            ? boundary.run({ ...command, sync: true })
            : boundary[operation](command),
        ).rejects.toBe(captured);
      expect(targets, "MAINTENANCE_CHECKPOINT_INCLUDES_FIXED_GIT_TARGETS").toEqual([PREPARED]);
      expect(
        results,
        "MAINTENANCE_CHECKPOINT_HAS_FIXED_GIT_TARGETS_FOR_NONWRITABLE_PARENT",
      ).toEqual([0]);
      expect(readdirSync(join(brain, ".git")).sort()).toEqual(PREPARED);
      const retained = lstatSync(join(brain, ".git/hooks"));
      expect(
        [
          retained.ino,
          retained.mode,
          retained.uid,
          retained.gid,
          retained.mtimeMs,
          retained.ctimeMs,
        ],
        "EXISTING_GIT_TARGET_UNCHANGED",
      ).toEqual([
        original.ino,
        original.mode,
        original.uid,
        original.gid,
        original.mtimeMs,
        original.ctimeMs,
      ]);
    } finally {
      acquire.mockRestore();
      if (existsSync(join(stage, ".git"))) chmodSync(join(stage, ".git"), 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

test("sync prepares targets again immediately before its local adapter checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-sync-git-targets-")),
    brain = join(root, "brain");
  adapterRepository(brain);
  const captured = new Error("local sync checkpoint"),
    targets: boolean[] = [];
  const acquire = spyOn(startup, "prepareNativeWorkerStartupView").mockImplementation(
    async (path) => {
      targets.push(existsSync(join(path, ".git/modules")));
      if (targets.length === 2) throw captured;
      return createFixtureWorkerStartupView(path);
    },
  );
  const worker = spyOn(sdk, "runMaintenanceWorker").mockImplementation(async (input) => {
    expect(input.command.slice(-1), "SYNC_ORIGIN_PROBE_REACHED").toEqual(["remote.origin.url"]);
    // The local phase must prepare its own checkpoint, even if a target
    // disappears after the origin probe's immutable view was acquired.
    rmSync(join(brain, ".git/modules"), { recursive: true, force: true });
    return { exitCode: 1, killed: false, stdout: "", stderr: "" };
  });
  try {
    await expect(
      runMirrorSync({
        command: {
          brainPath: brain,
          command: [process.execPath, "--version"],
          env: {},
          credentials: false,
        },
        nativeManager: {} as never,
        mirror: join(root, "mirror.git"),
      }),
    ).rejects.toBe(captured);
    expect(targets, "EACH_SYNC_CHECKPOINT_PREPARES_ITS_OWN_GIT_TARGETS").toEqual([true, true]);
    expect(worker).toHaveBeenCalledTimes(1);
  } finally {
    acquire.mockRestore();
    worker.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

for (const alias of [".git", ".git/modules"] as const)
  test(`maintenance target preparation refuses linked ${alias} before checkpoint or external writes`, async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-git-target-link-")),
      brain = join(root, "brain"),
      foreign = join(root, "foreign");
    mkdirSync(brain);
    mkdirSync(foreign);
    if (alias !== ".git") adapterRepository(brain);
    symlinkSync(foreign, join(brain, alias));
    const captured = new Error("unexpected checkpoint"),
      acquire = spyOn(startup, "prepareNativeWorkerStartupView").mockRejectedValue(captured);
    try {
      const boundary = createHostBoundary({
        brainPath: brain,
        nativeManager: {} as never,
        workerHost: () => ({ ok: true }),
      });
      const command = {
        argv: [process.execPath, "--version"],
        env: {},
        credentials: false,
        gate: "none" as const,
        purpose: "Odysseus Git target control",
      };
      await expect(boundary.run(command)).rejects.toThrow();
      expect(acquire, "LINKED_GIT_TARGET_PARENT_REFUSED_BEFORE_CHECKPOINT").not.toHaveBeenCalled();
      expect(readdirSync(foreign), "LINKED_GIT_TARGET_PARENT_NEVER_WRITTEN").toEqual([]);
      unlinkSync(join(brain, alias));
      if (alias === ".git") adapterRepository(brain);
      await expect(boundary.run(command)).rejects.toBe(captured);
      expect(acquire, "REPAIRED_GIT_TARGET_RETRIES_WITHOUT_RESTART").toHaveBeenCalledTimes(1);
      expect(readdirSync(join(brain, ".git")).sort()).toEqual(PREPARED);
    } finally {
      acquire.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

test("a Git target that breaks after boot leaves the host healthy while the operation that needs it reports the refusal", async () => {
  const observability = createRecordingObservability();
  const probe = spyOn(sdk.workerHostBoundary, "probe").mockReturnValue({ ok: true });
  const maintenance = spyOn(hostExecution, "maintenanceProbe").mockImplementation(() =>
    Promise.resolve<sdk.WorkerHostProbe>({ ok: true }),
  );
  let app: Awaited<ReturnType<typeof createTestApp>> | undefined;
  try {
    app = await createTestApp({
      appOptions: { observability },
      prepare(brain) {
        adapterRepository(brain);
        mkdirSync(join(brain, "foreign"));
      },
    });
    const reasons = () =>
      observability.logs.records().map((row) => `${row.body} ${row.attributes?.reason ?? ""}`);
    expect(
      reasons().filter((row) => row.includes("mask target")),
      "BOOT_SAW_NO_TARGET_FAULT",
    ).toEqual([]);
    rmSync(join(app.brainPath, ".git/modules"), { recursive: true, force: true });
    symlinkSync("../foreign", join(app.brainPath, ".git/modules"));
    const operation = await app.fetch("/api/brain/index", {
      method: "POST",
      headers: {
        host: "localhost",
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(operation.status, "GIT_TARGET_REFUSES_ONLY_MAINTENANCE_OPERATION").toBe(500);
    expect(await operation.json(), "THE_REQUEST_NAMES_ITS_OWN_REFUSAL").toEqual({
      error: "Invalid maintenance Git mask target .git/modules",
    });
    expect((await app.fetch("/api/health")).status, "GIT_REFUSAL_LEAVES_HOST_HEALTHY").toBe(200);
    expect(readdirSync(join(app.brainPath, "foreign"))).toEqual([]);
  } finally {
    await app?.teardown();
    maintenance.mockRestore();
    probe.mockRestore();
  }
});

test("maintenance target preparation leaves absent Git metadata and unrelated paths absent", () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-without-git-"));
  try {
    prepareMaintenanceGitTargets(brain);
    expect(
      readdirSync(brain),
      "MAINTENANCE_DOES_NOT_CREATE_A_REPOSITORY_OR_POLICY_PARENTS",
    ).toEqual([]);
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

test("maintenance target preparation preserves existing private target modes", () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-private-git-targets-")),
    hooks = join(brain, ".git/hooks");
  adapterRepository(brain);
  mkdirSync(hooks);
  chmodSync(hooks, 0);
  const facts = () => {
    const { ino, mode, mtimeNs, ctimeNs } = lstatSync(hooks, { bigint: true });
    return { ino, mode, mtimeNs, ctimeNs };
  };
  const before = facts();
  try {
    prepareMaintenanceGitTargets(brain);
    expect(facts(), "EXISTING_GIT_TARGET_KEEPS_INODE_AND_TIMESTAMPS").toEqual(before);
    expect(lstatSync(hooks).mode & 0o7777, "EXISTING_PRIVATE_GIT_TARGET_NEVER_WIDENED").toBe(0);
    expect(readdirSync(join(brain, ".git")).sort()).toEqual(PREPARED);
  } finally {
    chmodSync(hooks, 0o700);
    rmSync(brain, { recursive: true, force: true });
  }
});

test("maintenance target preparation leaves foreign-owned metadata to its worker installer", () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-worker-git-targets-"));
  adapterRepository(brain);
  const identity = spyOn(process, "getuid").mockReturnValue(lstatSync(join(brain, ".git")).uid + 1);
  try {
    prepareMaintenanceGitTargets(brain);
    expect(
      readdirSync(join(brain, ".git")),
      "FOREIGN_GIT_METADATA_IS_NOT_PREPARED_AS_SERVER",
    ).toEqual(["config"]);
  } finally {
    identity.mockRestore();
    rmSync(brain, { recursive: true, force: true });
  }
});

test("maintenance target preparation refuses mounted metadata without writing through it", () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-mounted-git-targets-"));
  adapterRepository(brain);
  const mounts = spyOn(sandbox, "mountPointsUnder").mockReturnValue([join(brain, ".git")]);
  try {
    expect(() => prepareMaintenanceGitTargets(brain)).toThrow(
      "Maintenance Git targets contain a mount point",
    );
    expect(readdirSync(join(brain, ".git")), "MOUNTED_GIT_METADATA_NEVER_WRITTEN").toEqual([
      "config",
    ]);
    mounts.mockRestore();
    prepareMaintenanceGitTargets(brain);
    expect(
      readdirSync(join(brain, ".git")).sort(),
      "UNMOUNTED_GIT_METADATA_RECOVERS_WITHOUT_A_LATCH",
    ).toEqual(PREPARED);
  } finally {
    mounts.mockRestore();
    rmSync(brain, { recursive: true, force: true });
  }
});

for (const configured of [false, true])
  test(`an unwritable .git ${configured ? "with a config refuses the operation and names the target" : "without a config reaches the checkpoint and gains no target"}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-unwritable-git-")),
      brain = join(root, "brain"),
      metadata = join(brain, ".git");
    if (configured) adapterRepository(brain);
    else mkdirSync(metadata, { recursive: true });
    const captured = new Error("checkpoint reached"),
      acquire = spyOn(startup, "prepareNativeWorkerStartupView").mockRejectedValue(captured);
    chmodSync(metadata, 0o555);
    try {
      const boundary = createHostBoundary({
        brainPath: brain,
        nativeManager: {} as never,
        workerHost: () => ({ ok: true }),
      });
      for (const method of ["run", "launch"] as const) {
        const failure = await boundary[method]({
          argv: [process.execPath, "--version"],
          env: {},
          credentials: false,
          gate: "none",
          purpose: "Odysseus unwritable metadata",
        }).then(
          () => undefined,
          (error: Error) => error.message,
        );
        expect(failure, `ADAPTER_USE_DECIDES_THE_REFUSAL (${method})`).toBe(
          configured
            ? "Cannot create maintenance Git mask target .git/hooks (EACCES)"
            : captured.message,
        );
      }
      expect(acquire, "ONLY_THE_REFUSED_OPERATION_STOPS_EARLY").toHaveBeenCalledTimes(
        configured ? 0 : 2,
      );
      expect(readdirSync(metadata)).toEqual(configured ? ["config"] : []);
    } finally {
      acquire.mockRestore();
      chmodSync(metadata, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

test("a cron job refused for its Git target reports the reason in its own run", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-cron-git-target-")),
    brain = join(root, "brain"),
    dbPath = join(root, "ui.db");
  adapterRepository(brain);
  mkdirSync(join(root, "foreign"));
  symlinkSync(join(root, "foreign"), join(brain, ".git/modules"));
  let errors = "";
  try {
    const code = await runJob(
      {
        jobName: "tides",
        command: [process.execPath, "--version"],
        dbPath,
        childEnv: { PATH: process.env.PATH },
        exec: {},
        brainPath: brain,
        boundary: createHostBoundary({
          brainPath: brain,
          dbPath,
          nativeManager: {} as never,
          workerHost: () => ({ ok: true }),
        }),
        stdout: { write() {} },
        stderr: {
          write(text) {
            errors += text;
          },
        },
      },
      { sinkPath: join(root, "sink.jsonl") },
    );
    expect(code, errors).not.toBe(0);
    expect(errors, "CRON_STDERR_NAMES_THE_TARGET").toContain(
      "Invalid maintenance Git mask target .git/modules",
    );
    const db = createUiDb(dbPath);
    try {
      const ended = createActivityStore(db)
        .changesSince(0)
        .flatMap((change) =>
          change.kind === "span" && change.span.name === "cron tides" && change.span.outcome
            ? [change.span]
            : [],
        );
      expect(ended.at(-1)?.outcome, "CRON_RUN_ENDS_IN_ERROR").toBe("error");
      expect(JSON.stringify(ended), "CRON_ACTIVITY_NAMES_THE_TARGET").toContain(
        "Invalid maintenance Git mask target .git/modules",
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
