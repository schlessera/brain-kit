import { permissionRpc } from "./permission-rpc.js";
import { createFixtureMaintenanceHost } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
/** Actual offline fake-git effects behind the worker pipe and direct dispatcher. */
import { expect, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as worker from "@schlessera/brain-host-runtime/internal";
import type {
  BackendActivityEvent,
  PermissionDecision,
  PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { createPiBackend } from "../../src/backend";
import { createTurnContext } from "../../src/turn-context";
import { scriptedWorkerPeer, workerTools } from "./scripted-worker";
import { bashTool } from "../../src/file-tools";
import { createBrainToolKit } from "../../src/tool-kit";
import { createBrainAccess } from "../../src/brain-access";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { toolLockFromKeyed } from "../../src/tools";

/** Only the fixture executables are reachable even if a denial regresses. */
export async function executeFixtureBash(
  bin: string,
  signal: AbortSignal,
  tool: ReturnType<typeof bashTool>,
  id: string,
  input: { command: string },
) {
  const prior = Object.getOwnPropertyDescriptor(process.env, "PATH");
  try {
    process.env.PATH = bin;
    const result = await tool.execute(id, input, signal, undefined, {} as never);
    expect(result.details).toMatchObject({ exitCode: 0 });
  } finally {
    if (prior) Object.defineProperty(process.env, "PATH", prior);
    else delete process.env.PATH;
  }
}

const force = { pattern: "^git push (-f|--force)", reason: "No force pushes.", index: 1 };
type Rule = typeof force;
export async function probe(
  binding: "rpc" | "gate",
  options: {
    deny?: Rule[];
    confirm?: Rule[];
    command: string;
    decision?: PermissionDecision;
    allowedTools?: string[];
    repeats?: number;
    cancelOnApproval?: boolean;
    outwardAllow?: Array<{ command: string; remotes: string[]; index: number }>;
    voice?: boolean;
    taint?: { eventId: number; source: string };
  },
) {
  const cleanup: Array<() => void> = [];
  try {
    const root = mkdtempSync(join(tmpdir(), "odysseus-pi-policy-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    installGitIdentity(root);
    const bin = join(root, "bin"),
      marker = join(root, "executed");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${marker}'\n`, {
      mode: 0o755,
    });
    const maintenance = createFixtureMaintenanceHost(root);
    cleanup.push(() => maintenance.cleanup());
    const controller = new AbortController();
    for (const name of ["gh", "curl", "wget"])
      writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${marker}'\n`, {
        mode: 0o755,
      });
    const requests: PermissionRequest[] = [],
      events: BackendActivityEvent[] = [];
    const commandPolicy = {
      outwardAllow: options.outwardAllow ?? [],
      hash: "odysseus-policy",
      deny: options.deny ?? [],
      confirm: options.confirm ?? [],
      ...(options.taint ? { taint: () => options.taint! } : {}),
    };
    const bridge = {
      emit: () => {},
      activity: (event: BackendActivityEvent) => events.push(event),
      requestPermission: async (request: PermissionRequest) => {
        requests.push(request);
        if (options.cancelOnApproval) controller.abort();
        return options.decision ?? { behavior: "allow" as const };
      },
    };
    symlinkSync(Bun.which("bash")!, join(bin, "bash"));
    const signal = controller.signal;
    const allowedTools = options.allowedTools ?? ["bash"];
    if (binding === "gate") {
      const turn = {
        ...createTurnContext(),
        bridge,
        signal,
        commandPolicy,
        configurationRoot: root,
        maintenance,
        ...(options.voice
          ? { posture: "voice" as const, noGrantSurface: true, enforceAllowedTools: true }
          : {}),
      };
      const handler = permissionRpc({
        turn,
        allowedTools: new Set(allowedTools),
        confirmPatterns: [],
      });
      const tool = bashTool(
        createBrainToolKit({
          brain: createBrainAccess(root),
          turn: handler.workerTurn,
          exec: {},
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      for (let index = 0; index < (options.repeats ?? 1); index++) {
        const input = { command: options.command };
        const result = await handler({ toolName: "bash", input, toolCallId: `odysseus-${index}` });
        if (!result?.block) await executeFixtureBash(bin, signal, tool, `odysseus-${index}`, input);
      }
    } else {
      const prior = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = join(root, "agent");
      cleanup.push(() => {
        if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prior;
      });
      const host = spyOn(worker.workerHostBoundary, "probe").mockReturnValue({ ok: true });
      cleanup.push(() => host.mockRestore());
      let failure: unknown;
      const launch = spyOn(worker, "launchAgentWorkerAsync").mockImplementation(async () => {
        const child = scriptedWorkerPeer({
          async prompt(turn) {
            try {
              const { tools, admit } = workerTools(turn);
              const tool = tools.find((t) => t.name === "bash")!;
              for (let index = 0; index < (options.repeats ?? 1); index++) {
                const input = { command: options.command },
                  id = `odysseus-${index}`;
                const result = await admit({ toolName: "bash", input, toolCallId: id });
                if (!result?.block) await executeFixtureBash(bin, signal, tool, id, input);
              }
            } catch (error) {
              failure = error;
            }
          },
        });
        cleanup.push(() => child.kill());
        return Object.assign(child, { configurationRoot: join(root, "brain") });
      });
      cleanup.push(() => launch.mockRestore());
      const brain = join(root, "brain");
      mkdirSync(brain);
      installGitIdentity(brain);
      const brainMaintenance = createFixtureMaintenanceHost(brain);
      cleanup.push(() => brainMaintenance.cleanup());
      const start = createPiBackend({
        maintenance: brainMaintenance,
        brainPath: brain,
        sessionDir: join(root, "sessions"),
        allowedTools,
        confirmBashPatterns: [],
      }).startTurn({
        prompt: "Return to Ithaca",
        signal,
        bridge,
        workerSandbox: { ...worker.prepareWorkerSandbox(brain), commandPolicy },
        ...(options.voice
          ? { posture: "voice" as const, enforceAllowedTools: true, noGrantSurface: true }
          : {}),
      });
      if (options.voice) {
        await expect(start).rejects.toThrow("The pi backend declares no voice tool posture");
        expect(launch).not.toHaveBeenCalled();
      } else await start;
      if (options.cancelOnApproval) {
        expect(signal.aborted).toBe(true);
        expect(failure).toEqual(
          new Error("Pi worker RPC refused: turn is inactive, cancelled or revoked."),
        );
      } else if (failure) throw failure;
    }
    return {
      requests,
      events,
      executed: existsSync(marker),
      bytes: existsSync(marker) ? readFileSync(marker, "utf8") : null,
    };
  } finally {
    for (const close of cleanup.reverse()) close();
  }
}
function installGitIdentity(root: string) {
  for (const rel of [".git/objects", ".git/refs/heads"])
    mkdirSync(join(root, rel), { recursive: true });
  writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    join(root, ".git/config"),
    '[core]\n repositoryformatversion = 0\n bare = false\n[remote "origin"]\n url = https://github.com/odysseus/voyage.git\n',
  );
}
