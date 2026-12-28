import { createKeyedLock, type BrainApplicationResult } from "@schlessera/brain-ui-sdk/server";
import {
  createBrainApplication,
  inProcessPlanner,
  readBrainApplicationBase,
} from "../../../ui-server/src/brain/application.js";
import { createIndexBatch } from "../../../ui-server/src/brain/index-batch.js";
import { createBrainAccess } from "../../src/brain-access.js";
import { createBrainTools, toolLockFromKeyed } from "../../src/tools.js";
import { createTurnContext } from "../../src/turn-context.js";
import { makeMockBridge } from "../mock-bridge.js";

/** Connect the registered Pi tools to the server's Markdown writer and real index batch. */
export function applications(root: string) {
  const identity = { principalId: "odysseus", turnId: "voyage" };
  const lock = createKeyedLock();
  const indexBatch = createIndexBatch({
    index: (paths) => inProcessPlanner.index(root, undefined, paths),
  });
  const apply = createBrainApplication({
    ...identity,
    root,
    indexBatch,
    planner: inProcessPlanner,
    policy: { available: ["add", "update", "archive"], autoAllowed: ["add", "update"], lock },
    signal: new AbortController().signal,
    isAuthorized: () => true,
    approve: async () => true,
    record() {},
  });
  const turn = createTurnContext();
  turn.bridge = {
    ...makeMockBridge().bridge,
    applyBrain: (input) => apply({ ...identity, input }),
    readBrainBase: async (path) => readBrainApplicationBase(root, path),
  };
  const tools = createBrainTools({
    brain: createBrainAccess(root),
    turn,
    lock: toolLockFromKeyed(lock),
  });
  const run = (name: string, id: string, input: Record<string, unknown>) =>
    tools.find((tool) => tool.name === name)!.execute(id, input, undefined, undefined, {} as never);
  return async (name: string, id: string, input: Record<string, unknown>) => {
    if (input.path) await run("brain_read_base", "base-" + id, { path: input.path });
    const result = await run(name, id, input);
    await indexBatch.barrier();
    return result.details as BrainApplicationResult;
  };
}
