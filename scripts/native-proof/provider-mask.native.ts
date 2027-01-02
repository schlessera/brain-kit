/** Absent provider folders under a strict worker's masks, on a real Btrfs checkpoint and overlay stage (#4353). */
import { expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { createNativeBrainManagerClient } from "../../packages/host-runtime/src/server/native-brain-manager-client.js";
import { launchAgentWorkerAsync } from "../../packages/host-runtime/src/server/worker-launcher.js";
import { prepareNativeWorkerOutput } from "../../packages/host-runtime/src/server/worker-native-output.js";
import { WORKER_AREA_ROOT } from "../../packages/host-runtime/src/server/worker-sandbox.js";
import { prepareNativeWorkerStartupView } from "../../packages/host-runtime/src/server/worker-startup-view.js";

type Manager = Pick<
  ReturnType<typeof createNativeBrainManagerClient>,
  "checkpoint" | "release" | "prepareStage" | "inspectStage" | "releaseStage"
>;
const MIB = 1024 ** 2;
const ALIAS = `${WORKER_AREA_ROOT}/workspaces`;
const tree = (directory: string, prefix = ""): string[] =>
  readdirSync(join(directory, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = prefix + entry.name;
      return entry.isDirectory() ? [`${rel}/`, ...tree(directory, `${rel}/`)] : [rel];
    })
    .sort();

export async function proveNativeProviderMasks(brain: string, manager: Manager): Promise<void> {
  // This case owns these inputs and removes them before the other phases continue.
  for (const rel of ["workspaces", ".brain-index"])
    expect(existsSync(join(brain, rel)), `NATIVE_PROVIDER_MASK_FIXTURE_OWNS_${rel}`).toBe(false);
  const index = mkdtempSync(join(tmpdir(), "brain-provider-mask-index-"));
  chmodSync(index, 0o2770);
  /** One strict worker with writable `workspaces/` under `folder`'s mask, then its publication. */
  async function run(folder: string, script: string) {
    const staged = new Set<string>();
    // What the overlay holds, read from the manager's own inspection of the real stage.
    const observed = {
      ...manager,
      async inspectStage(...input: Parameters<Manager["inspectStage"]>) {
        const inspection = await manager.inspectStage(...input);
        return {
          ...inspection,
          changes: (async function* () {
            for await (const change of inspection.changes) {
              staged.add(Buffer.from(change.pathHex, "hex").toString("utf8"));
              yield change;
            }
          })(),
        };
      },
    } as Manager;
    const before = tree(join(brain, "workspaces"));
    const view = await prepareNativeWorkerStartupView(brain, observed);
    try {
      const prepared = await prepareNativeWorkerOutput(brain, {
        startupView: view,
        areas: ["workspaces"],
      });
      try {
        const worker = await launchAgentWorkerAsync({
          brainPath: brain,
          startupView: prepared.view,
          preparedOutput: prepared,
          sandbox: {
            brain,
            profile: "strict",
            restricted: false,
            areas: [
              {
                name: "workspaces",
                rel: "workspaces",
                mount: { writable: true, path: join(brain, "workspaces") },
              },
            ],
            scratchAliasesRemoved: [],
            providerMasks: { folders: [folder], index },
          },
          stateBytes: MIB,
          turnTempBytes: MIB,
          env: {},
          command: ["/bin/sh", "-c", script],
        });
        worker.stdin.end();
        const output = Promise.all([text(worker.stdout), text(worker.stderr)]);
        const outcome = await worker.exited
          .then(
            (code) => ({ code, refused: "" }),
            (error: unknown) => ({ code: -1, refused: String(error) }),
          )
          .finally(() => {
            worker.state?.close();
            worker.turnTemp?.close();
          });
        const [, stderr] = await output;
        return { ...outcome, stderr, staged, before, after: tree(join(brain, "workspaces")) };
      } finally {
        await prepared.cleanup();
      }
    } finally {
      await view.cleanup();
    }
  }
  try {
    for (const rel of ["workspaces", "workspaces/ithaca", ".brain-index"]) {
      mkdirSync(join(brain, rel));
      chmodSync(join(brain, rel), 0o2770);
    }
    writeFileSync(join(brain, "workspaces/ithaca/public.md"), "Odysseus inspects.\n");
    for (const folder of ["workspaces/private", "workspaces/scheria/harbour/private"]) {
      const result = await run(folder, "exec /bin/true");
      expect(result.code, result.stderr + result.refused).toBe(0);
      expect([...result.staged], "NATIVE_MASK_CREATES_ITS_MOUNT_POINT_ON_THE_OVERLAY").toContain(
        folder,
      );
      expect(result.after, "NATIVE_ABSENT_MASKED_FOLDER_STAYS_ABSENT").toEqual(result.before);
    }
    const refused = await run(
      "workspaces/scheria/private",
      `echo leak > ${ALIAS}/scheria/private/note.md && exit 7; echo kept > ${ALIAS}/scheria/public.md`,
    );
    expect(refused.code, refused.stderr + refused.refused).toBe(0);
    expect(refused.stderr, "NATIVE_STAGED_MASK_IS_READ_ONLY").toContain("Read-only file system");
    expect(refused.after, "NATIVE_ONLY_THE_SIBLING_IS_PUBLISHED").toEqual(
      [...refused.before, "scheria/", "scheria/public.md"].sort(),
    );
    expect(readFileSync(join(brain, "workspaces/scheria/public.md"), "utf8")).toBe("kept\n");
    // A renamed parent takes its mask with it; the name written again beside it is refused whole.
    const moved = await run(
      "workspaces/ogygia/private",
      `mv ${ALIAS}/ogygia ${ALIAS}/moved && mkdir -p ${ALIAS}/ogygia/private && echo leak > ${ALIAS}/ogygia/private/note.md`,
    );
    expect(
      moved.staged.size,
      "NATIVE_CONTROL_THE_MOVED_PARENT_REACHED_THE_OVERLAY",
    ).toBeGreaterThan(0);
    expect(moved.after, "NATIVE_WRITE_BESIDE_A_MOVED_MASK_PUBLISHES_NOTHING").toEqual(moved.before);
    console.log(
      JSON.stringify({
        nativeProviderMask: "pass",
        absentFolders: ["workspaces/private", "workspaces/scheria/harbour/private"],
        siblingPublished: "workspaces/scheria/public.md",
        movedParent: moved.refused ? "publication-refused" : `worker-exit-${moved.code}`,
      }),
    );
  } finally {
    for (const rel of ["workspaces", ".brain-index"])
      rmSync(join(brain, rel), { recursive: true, force: true });
    rmSync(index, { recursive: true, force: true });
  }
}
