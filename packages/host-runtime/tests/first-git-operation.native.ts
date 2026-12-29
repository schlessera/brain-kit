/**
 * The first Git-adapter `run` and `launch` on a template-free checkout (#1843,
 * #4466): mask targets are prepared before the checkpoint, never reported as
 * protected output, and a real protected write is still refused by name.
 */
import { expect } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createNativeBrainManagerClient } from "../src/server/native-brain-manager-client.js";
import { createHostBoundary } from "../../ui-server/src/brain/host-boundary.js";

const TARGETS = ["hooks", "info", "modules"] as const;

export async function captureFirstGitOperations(brain: string) {
  if (
    process.getuid?.() !== 21001 ||
    process.env.BRAIN_UI_WORKER_IDENTITY_HELPER !== "/usr/local/bin/identity-helper"
  )
    throw Error("FIRST_GIT_OPERATION_REQUIRES_DISPOSABLE_IDENTITY_FIXTURE");
  const targets = (root: string) =>
    TARGETS.filter((name) => lstatSync(`${root}/.git/${name}`, { throwIfNoEntry: false }));
  const strip = () => {
    for (const name of TARGETS) rmSync(`${brain}/.git/${name}`, { recursive: true, force: true });
  };
  // Later phases start from the checkout this phase found.
  const held = mkdtempSync("/identity-server-private/first-git-");
  const original = targets(brain);
  for (const name of original)
    cpSync(`${brain}/.git/${name}`, `${held}/${name}`, { recursive: true });

  const operation = async (
    kind: "run" | "launch",
    program: string,
  ): Promise<{ stdout: string; exitCode: number } | { error: unknown }> => {
    const client = createNativeBrainManagerClient({
      socketPath: "/native-runtime/server-ws-manager.sock",
    });
    const checkpoints: string[] = [],
      releasedCheckpoints: string[] = [],
      stages: string[] = [],
      releasedStages: string[] = [],
      sealed: string[][] = [];
    const nativeManager = {
      ...client,
      async checkpoint(...args: Parameters<typeof client.checkpoint>) {
        const view = await client.checkpoint(...args);
        checkpoints.push(view.path);
        sealed.push(targets(view.path));
        return view;
      },
      async release(...args: Parameters<typeof client.release>) {
        const result = await client.release(...args);
        releasedCheckpoints.push(args[0]);
        return result;
      },
      async prepareStage(...args: Parameters<typeof client.prepareStage>) {
        const stage = await client.prepareStage(...args);
        stages.push(stage.id);
        return stage;
      },
      async releaseStage(...args: Parameters<typeof client.releaseStage>) {
        const result = await client.releaseStage(...args);
        releasedStages.push(args[0]);
        return result;
      },
    };
    strip();
    // A new boundary with no status or admission call: only the operation can prepare the targets.
    const boundary = createHostBoundary({
      brainPath: brain,
      dbPath: `/identity-server-private/first-git-${kind}.db`,
      nativeManager,
    });
    expect(targets(brain), "FIRST_GIT_OPERATION_STARTS_TEMPLATE_FREE").toEqual([]);
    expect(existsSync(`${brain}/.git/config`), "FIRST_GIT_OPERATION_HAS_CONFIG").toBe(true);
    const execution = {
      argv: ["/bin/sh", "-c", program],
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      credentials: false,
      gate: "none" as const,
      purpose: `Odysseus first Git ${kind}`,
    };
    let outcome: { stdout: string; exitCode: number } | { error: unknown };
    try {
      if (kind === "run") outcome = await boundary.run(execution);
      else {
        const worker = await boundary.launch(execution);
        const [exit, stdout] = await Promise.allSettled([
          worker.exited,
          new Response(worker.stdout).text(),
          new Response(worker.stderr).text(),
        ]);
        await worker.settled;
        if (exit.status === "rejected") throw exit.reason;
        if (stdout.status === "rejected") throw stdout.reason;
        outcome = { stdout: stdout.value, exitCode: exit.value };
      }
    } catch (error) {
      outcome = { error };
    }
    expect(sealed.length, `FIRST_GIT_${kind.toUpperCase()}_USED_A_CHECKPOINT`).toBeGreaterThan(0);
    expect(sealed[0], "FIRST_GIT_CHECKPOINT_INCLUDES_PREPARED_TARGETS").toEqual([...TARGETS]);
    for (const name of TARGETS) {
      const info = lstatSync(`${brain}/.git/${name}`);
      expect(
        [info.isDirectory(), info.uid, info.mode & 0o7777, readdirSync(`${brain}/.git/${name}`)],
        `FIRST_GIT_TARGET_PREPARED_BY_THE_SERVER_${name}`,
      ).toEqual([true, 21001, 0o755, []]);
    }
    expect(stages.length, "FIRST_GIT_OPERATION_USED_A_STAGE").toBeGreaterThan(0);
    expect(
      stages.filter((id) => !releasedStages.includes(id)),
      "FIRST_GIT_STAGES_RELEASED",
    ).toEqual([]);
    expect(
      checkpoints.filter(
        (path) => existsSync(path) || !releasedCheckpoints.includes(path.split("/").at(-1)!),
      ),
      "FIRST_GIT_CHECKPOINTS_RELEASED",
    ).toEqual([]);
    return outcome;
  };

  try {
    for (const kind of ["run", "launch"] as const) {
      const first = await operation(kind, `printf 'Odysseus first ${kind}\\n'; exit 23`);
      expect(first, `FIRST_GIT_${kind.toUpperCase()}_KEEPS_OUTPUT_AND_EXIT`).toMatchObject({
        stdout: `Odysseus first ${kind}\n`,
        exitCode: 23,
      });
      const refused = await operation(
        kind,
        `printf '# Odysseus\\n' > "$BRAIN_ROOT/bunfig.toml" && exit 23; exit 24`,
      );
      if (!("error" in refused))
        throw Error(`FIRST_GIT_${kind.toUpperCase()}_PROTECTED_WRITE_ACCEPTED`);
      expect(
        refused.error,
        `FIRST_GIT_${kind.toUpperCase()}_PROTECTED_WRITE_REFUSED`,
      ).toMatchObject({ name: "ProtectedMaintenanceOutputError", paths: ["bunfig.toml"] });
      expect(existsSync(`${brain}/bunfig.toml`), "FIRST_GIT_PROTECTED_WRITE_UNPUBLISHED").toBe(
        false,
      );
      console.log(
        JSON.stringify({
          actualFirstGitOperation: {
            kind,
            exitCode: 23,
            preparedTargets: TARGETS,
            protectedWrite: String(refused.error),
            checkpointsAndStagesReleased: true,
          },
        }),
      );
    }
  } finally {
    strip();
    for (const name of original)
      cpSync(`${held}/${name}`, `${brain}/.git/${name}`, { recursive: true });
    rmSync(held, { recursive: true, force: true });
  }
}
