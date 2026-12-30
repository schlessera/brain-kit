import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyedLock, type BrainApplicationResult } from "@schlessera/brain-ui-sdk/server";
import { inProcessPlanner } from "../../../ui-server/src/brain/application.js";
import { createIndexBatch } from "../../../ui-server/src/brain/index-batch.js";
import { createApplication } from "../../../ui-server/src/ws/bridge-capabilities/application.js";
import { createBridgeContext } from "../../../ui-server/src/ws/bridge-capabilities/context.js";
import { createPiBackend } from "../../src/backend.js";
import { createBrainAccess } from "../../src/brain-access.js";
import { DEFAULT_PI_ALLOWED_TOOLS, createBrainTools, toolLockFromKeyed } from "../../src/tools.js";
import { createTurnContext } from "../../src/turn-context.js";
import { resultText } from "../helpers.js";
import { makeMockBridge } from "../mock-bridge.js";
import { permissionRpc } from "./permission-rpc.js";

function interactivePolicy(brainPath: string) {
  const sessionDir = mkdtempSync(join(tmpdir(), "ithaca-sessions-"));
  try {
    return createPiBackend({ brainPath, sessionDir }).brainApplicationPolicy!({});
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
}

/** One interactive turn. The server sees the exact proposal, including its
 * real read receipt. Only the user's answer to its card is scripted. */
export function applications(root: string, mock = makeMockBridge()) {
  const principalId = "odysseus";
  const indexBatch = createIndexBatch({
    index: (paths) => inProcessPlanner.index(root, undefined, paths),
  });
  const ctx = createBridgeContext(
    {
      brainPath: root,
      applicationPlanner: inProcessPlanner,
      indexBatch,
      isPrincipalAuthorized: (id: string) => id === principalId,
    } as unknown as Parameters<typeof createBridgeContext>[0],
    {
      turnId: "voyage",
      principalId,
      authorization: { valid: true, expiresAt: Number.MAX_SAFE_INTEGER },
      startedAt: 1,
      abortController: new AbortController(),
    } as unknown as Parameters<typeof createBridgeContext>[1],
    { backendId: "pi", bridgeToolPrefix: "", promptText: "Return to Ithaca" },
  );
  const { bridge } = mock;
  Object.assign(
    bridge,
    createApplication(ctx, () => bridge, root, interactivePolicy(root), {}).slice,
  );
  const admit = permissionRpc(
    {
      turn: { ...createTurnContext(), bridge, signal: ctx.signal, turnId: ctx.turnId },
      allowedTools: new Set(DEFAULT_PI_ALLOWED_TOOLS),
      confirmPatterns: [],
    },
    "strict",
  );
  const tools = createBrainTools({
    brain: createBrainAccess(root),
    turn: admit.workerTurn,
    lock: toolLockFromKeyed(createKeyedLock()),
  });
  const run = async (name: string, id: string, input: Record<string, unknown>) => {
    const refusal = await admit({ toolName: name, toolCallId: id, input });
    if (refusal?.block) throw new Error(refusal.reason);
    const tool = tools.find((t) => t.name === name)!;
    return admit.run(id, name, () => tool.execute(id, input, ctx.signal, undefined, {} as never));
  };
  return {
    async apply(name: string, id: string, input: Record<string, unknown>) {
      if (input.path) await run("brain_read_base", "base-" + id, { path: input.path });
      const result = await run(name, id, input);
      await indexBatch.barrier();
      // Assert the model's receipt first. The writer and internal details
      // can both be correct even when the response loses its text.
      const text = resultText(result);
      expect(text, `${name} must return its receipt to the model`).toBe(
        JSON.stringify(result.details),
      );
      return JSON.parse(text) as BrainApplicationResult;
    },
    search: (query: string) => run("brain_search", "search", { query }),
    permissionCalls: mock.permissionCalls,
  };
}
