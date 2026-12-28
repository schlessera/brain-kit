import { PI_PIPE_MAX_BYTES } from "../src/worker-protocol";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import * as crypto from "node:crypto";
import { spyOn } from "bun:test";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import {
  emptyUsage,
  scriptedWorkers,
  textDelta,
  workerTools,
  type WorkerScript,
} from "./helpers/scripted-worker";
import {
  API_FAILURE_DETAIL,
  runBackendContract,
  runBackendModuleContract,
  type BackendContractHarness,
  type PermissionProbe,
  type PermissionScenario,
  type TurnScript,
} from "@schlessera/brain-ui-sdk/testing";

import { createPiBackend } from "../src/backend";
import { backendModule } from "../src/module";

const worker = scriptedWorkers();

const temps: string[] = [];
function tempBrain(): string {
  const dir = mkdtempSync(join(tmpdir(), "backend-contract-"));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

let identity: ReturnType<typeof spyOn> | undefined;
afterEach(() => identity?.mockRestore());

function scripted(script: WorkerScript, id?: string): AgentBackend {
  const backend = createPiBackend({
    ...worker(tempBrain(), script),
    profiles: [{ id: "sonnet", label: "Sonnet", vendor: "anthropic", model: "claude-sonnet-4-6" }],
  });
  // Pi mints the session id on the host. Pin the draw for the shared
  // contract's exact identity assertions, before it crosses the pipe.
  if (id?.length === 36)
    identity = spyOn(crypto, "randomUUID").mockReturnValueOnce(
      id as ReturnType<typeof crypto.randomUUID>,
    );
  return backend;
}

function piEventBackend(script: TurnScript, before?: (emit: (event: unknown) => void) => void) {
  return scripted(
    {
      async prompt({ event }) {
        before?.(event);
        for (const text of script.textDeltas) event(textDelta(text));
        return 0.01;
      },
    },
    script.sessionId,
  );
}

const failedAnswer = (errorMessage: string) => ({
  type: "message_end",
  message: {
    role: "assistant",
    model: "m",
    content: [],
    stopReason: "error",
    errorMessage,
    usage: emptyUsage,
  },
});

const harness: BackendContractHarness = {
  name: "pi",
  permission: piPermissionProbe,
  scripted: piEventBackend,
  hanging: () =>
    scripted({
      async prompt({ snapshot, signal }) {
        snapshot();
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    }),
  failing: () =>
    scripted({
      prompt() {
        throw new Error("provider exploded");
      },
    }),
  apiFailure: (script) =>
    piEventBackend(script, (emit) =>
      emit(failedAnswer(`400 {"type":"error","error":{"message":"${API_FAILURE_DETAIL}"}}`)),
    ),
  retrying: (script) =>
    piEventBackend(script, (emit) => {
      emit(failedAnswer("429 rate limited"));
      emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 1000,
        errorMessage: "429 rate limited",
      });
      emit({
        type: "message_end",
        message: {
          role: "assistant",
          model: "m",
          content: [],
          stopReason: "stop",
          usage: emptyUsage,
        },
      });
    }),
  retriedFailure: (script) =>
    piEventBackend(script, (emit) => {
      for (const attempt of [1, 2]) {
        emit(failedAnswer("429 rate limited"));
        emit({
          type: "auto_retry_start",
          attempt,
          maxAttempts: 3,
          delayMs: 1000,
          errorMessage: "429 rate limited",
        });
      }
      emit(failedAnswer("429 rate limited"));
    }),
  unknownProfileId: "no-such-profile",
};

runBackendContract(harness, { describe, test, expect });

function piPermissionProbe(scenario: PermissionScenario): PermissionProbe {
  const brainPath = tempBrain();
  const witness = join(brainPath, "tool-body-ran");
  // The actual curated Bash body writes the witness. The destructive
  // case is confined to this empty brain, behind the normal command card.
  const toolName = "bash";
  const input = {
    command:
      scenario === "command"
        ? "rm -rf notes/old && touch tool-body-ran"
        : scenario === "mutation"
          ? "printf Ithaca > tool-body-ran"
          : "touch tool-body-ran",
  };
  let starts = 0,
    attempts = 0;
  const backend = createPiBackend({
    ...worker(brainPath, {
      ready() {
        starts++;
      },
      async prompt(turn) {
        const { tools, admit } = workerTools(turn);
        const tool = tools.find((t) => t.name === toolName)!;
        const toolCallId = "probe-tool";
        attempts++;
        const refusal = await admit({ toolName, toolCallId, input });
        const result = refusal?.block
          ? { content: [{ type: "text", text: refusal.reason }] }
          : await tool.execute(toolCallId, input, turn.signal, undefined, {} as never);
        turn.event({
          type: "tool_execution_end",
          toolCallId,
          toolName,
          isError: Boolean(refusal?.block),
          result,
        });
      },
    }),
    allowedTools: scenario === "command" ? [toolName] : [],
    loadExtensions: false,
    profiles: [
      { id: "contract", label: "Contract", vendor: "anthropic", model: "claude-sonnet-4-6" },
    ],
  });
  return {
    backend,
    toolName,
    toolUseId: "probe-tool",
    starts: () => starts,
    attempts: () => attempts,
    effects: () => (existsSync(witness) ? 1 : 0),
  };
}

test("pi executes approved restricted turns instead of rejecting them", async () => {
  const probe = piPermissionProbe("mutation");
  await probe.backend.startTurn({
    prompt: "write",
    signal: new AbortController().signal,
    enforceAllowedTools: true,
    bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
  });
  expect(probe.starts()).toBe(1);
  expect(probe.effects()).toBe(1);
});

runBackendModuleContract(
  {
    name: "pi",
    module: backendModule,
    validProfilesJson: JSON.stringify([
      {
        id: "contract-profile",
        label: "Contract profile",
        vendor: "anthropic",
        model: "contract-model",
      },
    ]),
    profileIds: ["contract-profile"],
    context: () => ({
      brainPath: tempBrain(),
      config: {},
      confirmBashPatterns: null,
      settings: {},
    }),
  },
  { describe, test, expect },
);

for (const scenario of ["mutation", "shortcut", "command"] as const) {
  test("pi: no-grant " + scenario + " is enforced rather than rejected", async () => {
    const probe = piPermissionProbe(scenario);
    let cards = 0;
    await probe.backend.startTurn({
      prompt: "exercise tool",
      signal: new AbortController().signal,
      enforceAllowedTools: true,
      noGrantSurface: true,
      bridge: {
        emit: () => {},
        requestPermission: async () => {
          cards++;
          return { behavior: "allow" };
        },
      },
    });
    expect(probe.starts()).toBe(1);
    expect(probe.attempts()).toBe(1);
    expect(probe.effects()).toBe(0);
    expect(cards).toBe(0);
  });
}

test("the contract adapter reports the production autonomous and state-room capabilities", () => {
  const backend = harness.scripted({ sessionId: "capabilities", textDeltas: [] });
  expect(backend.capabilities).toMatchObject({ autonomous: true, restrictedAutonomous: true });
  expect(backend.stateRoomAllowanceBytes).toBe(PI_PIPE_MAX_BYTES);
});
