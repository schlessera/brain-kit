/** The mask over a checkout whose changes could not be captured, in real worker namespaces (#4504). */
import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKER_AREA_ROOT } from "../../host-runtime/src/server/worker-sandbox.js";
import { workerSandboxNote } from "@schlessera/brain-host-runtime/internal";
import { workerCommand } from "../../host-runtime/src/server/worker-launcher.js";
import {
  createFixtureWorkerStartupView,
  launchFixtureAgentWorker,
  prepareFixtureWorkerSandbox,
} from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import {
  restrictFailedCheckouts,
  withRestrictedCheckouts,
} from "../src/brain/checkout-restrictions.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Profile = "governed" | "strict";
const FAILED = "workspaces/zeus";

/** Two checkouts: `zeus` failed its capture, `argo` did not. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-failed-checkout-")));
  roots.push(root);
  const brain = join(root, "brain");
  for (const name of ["zeus", "argo"]) {
    mkdirSync(join(brain, "workspaces", name, "log"), { recursive: true });
    writeFileSync(join(brain, "workspaces", name, "chart.md"), "Ithaca\n");
    writeFileSync(join(brain, "workspaces", name, "log/day.md"), "Ogygia\n");
  }
  mkdirSync(join(brain, ".brain-index"));
  return { root, brain };
}

function prepare(brain: string, profile: Profile, folders: readonly string[] = []) {
  return prepareFixtureWorkerSandbox(brain, {
    profile,
    codeChanges: true,
    areas: ["workspaces"],
    ...(folders.length ? { folderPaths: folders } : {}),
  });
}

/** What a worker of this sandbox can still do in each checkout. */
async function reach(
  f: ReturnType<typeof fixture>,
  sandbox: ReturnType<typeof prepare>,
): Promise<{ zeus: string[]; wroteZeus: boolean; wroteArgo: boolean }> {
  const strict = sandbox.profile === "strict",
    area = strict ? join(WORKER_AREA_ROOT, "workspaces") : join(f.brain, "workspaces");
  const program = `
    const { readdirSync, writeFileSync } = require("node:fs");
    const wrote = (path) => { try { writeFileSync(path, "Scheria\\n"); return true; } catch { return false; } };
    console.log(JSON.stringify({
      zeus: readdirSync(${JSON.stringify(join(area, "zeus"))}),
      wroteZeus: wrote(${JSON.stringify(join(area, "zeus/chart.md"))}),
      wroteArgo: wrote(${JSON.stringify(join(area, "argo/chart.md"))}),
    }));`;
  const command = [process.execPath, "--no-env-file", "-e", program];
  if (strict) {
    // The real mount plan over an owned copy of the writable area.
    const view = createFixtureWorkerStartupView(f.brain),
      stage = join(f.root, "stage");
    cpSync(join(view.root, "workspaces"), join(stage, "workspaces"), { recursive: true });
    try {
      const worker = Bun.spawnSync(
        workerCommand({
          brainPath: f.brain,
          startupView: view,
          sandbox,
          areaOutput: { source: stage },
          env: {},
          command,
        }),
        { env: {}, stdout: "pipe", stderr: "pipe" },
      );
      expect(worker.exitCode, `WORKER_LAUNCHES: ${worker.stderr}`).toBe(0);
      return JSON.parse(worker.stdout.toString());
    } finally {
      await view.cleanup();
    }
  }
  const worker = launchFixtureAgentWorker({ brainPath: f.brain, sandbox, env: {}, command });
  worker.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    worker.exited,
    new Response(worker.stdout as unknown as ReadableStream).text(),
    new Response(worker.stderr as unknown as ReadableStream).text(),
  ]);
  expect(code, `WORKER_LAUNCHES: ${stderr}`).toBe(0);
  return JSON.parse(stdout);
}
const MASKED = { zeus: [], wroteZeus: false, wroteArgo: true };

test("a strict turn with a linked root .env still runs, with only the failed checkout masked", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "outside.env"), "ODYSSEUS=1\n");
  symlinkSync(join(f.root, "outside.env"), join(f.brain, ".env"));
  const sandbox = prepare(f.brain, "governed");
  expect(sandbox.profile, "A_LINKED_ENV_FALLS_BACK_TO_STRICT").toBe("strict");
  expect(
    () => restrictFailedCheckouts(sandbox, [FAILED]),
    "STRICT_MASKS_RUN_NO_GOVERNED_CHECK",
  ).not.toThrow();
  expect(await reach(f, sandbox), "ONLY_THE_FAILED_CHECKOUT_IS_MASKED").toEqual(MASKED);
});

test("a strict turn whose root .env leads into the failed checkout launches", async () => {
  const f = fixture();
  writeFileSync(join(f.brain, FAILED, "keys"), "ODYSSEUS=1\n");
  symlinkSync(`${FAILED}/keys`, join(f.brain, ".env"));
  const sandbox = prepare(f.brain, "strict");
  restrictFailedCheckouts(sandbox, [FAILED]);
  expect(await reach(f, sandbox), "NESTED_ENV_MASK_LAUNCHES").toEqual(MASKED);
});

test("the owner's status names a running turn's failed checkout, and leaves other entries alone", () => {
  const appeared = {
      path: "context/policies",
      mode: "mask_directory" as const,
      reason: "appeared during an active turn; awaiting quarantine",
    },
    before = { profile: "governed" as const, protectedPaths: [appeared] };
  expect(withRestrictedCheckouts(before, []), "NOTHING_RESTRICTED_CHANGES_NOTHING").toBe(before);
  expect(withRestrictedCheckouts(before, [FAILED]), "STATUS_NAMES_THE_FAILED_CAPTURE").toEqual({
    profile: "governed",
    protectedPaths: [
      appeared,
      {
        path: FAILED,
        mode: "mask_directory",
        reason: expect.stringContaining("could not be captured"),
      },
    ],
  });
});

test("a path that appeared during a turn keeps its own reason beside a failed checkout", () => {
  const f = fixture();
  mkdirSync(join(f.brain, "context/policies"), { recursive: true });
  const sandbox = prepare(f.brain, "governed");
  Object.assign(sandbox, {
    protection: {
      ...sandbox.protection!,
      paths: sandbox.protection!.paths.map((entry) =>
        entry.rel === "context/policies" ? { ...entry, mode: "mask_directory" } : entry,
      ),
    },
  });
  restrictFailedCheckouts(sandbox, [FAILED]);
  const note = workerSandboxNote(sandbox).split("\n");
  expect(
    note.find((line) => line.includes("`context/policies`")),
    "APPEARED_KEEPS_ITS_REASON",
  ).toContain("appeared during an active turn; awaiting quarantine");
});

for (const profile of ["governed", "strict"] as const) {
  test(`${profile}: a failed checkout that is a link or a file refuses`, () => {
    for (const make of [
      (path: string) => symlinkSync("argo", path),
      (path: string) => writeFileSync(path, "not a checkout"),
    ]) {
      const f = fixture();
      rmSync(join(f.brain, FAILED), { recursive: true });
      make(join(f.brain, FAILED));
      const sandbox = prepare(f.brain, profile);
      expect(() => restrictFailedCheckouts(sandbox, [FAILED]), "NOT_A_DIRECTORY_REFUSES").toThrow(
        "Checkout write restriction could not be prepared",
      );
    }
  });

  test(`${profile}: a denied provider folder inside a failed checkout launches`, async () => {
    const f = fixture(),
      folders = [`${FAILED}/log`],
      index = join(f.root, "index");
    mkdirSync(index);
    const sandbox = prepare(f.brain, profile, folders);
    Object.assign(sandbox, { providerMasks: { folders, index } });
    restrictFailedCheckouts(sandbox, [FAILED]);
    expect(await reach(f, sandbox), "NESTED_PROVIDER_MASK_LAUNCHES").toEqual(MASKED);
  });

  test(`${profile}: a failed checkout inside another failed checkout launches`, async () => {
    const f = fixture();
    const sandbox = prepare(f.brain, profile);
    restrictFailedCheckouts(sandbox, [FAILED, `${FAILED}/log`]);
    expect(await reach(f, sandbox), "NESTED_CHECKOUT_MASK_LAUNCHES").toEqual(MASKED);
  });

  test(`${profile}: the worker is told why a failed checkout is empty`, () => {
    const f = fixture();
    const sandbox = prepare(f.brain, profile);
    restrictFailedCheckouts(sandbox, [FAILED]);
    const note = workerSandboxNote(sandbox)
      .split("\n")
      .filter((line) => line.includes(FAILED));
    expect(note, "ONE_NOTE_LINE_NAMES_THE_CHECKOUT").toHaveLength(1);
    expect(note[0], "THE_NOTE_NAMES_THE_FAILED_CAPTURE").toContain("could not be captured");
  });
}
