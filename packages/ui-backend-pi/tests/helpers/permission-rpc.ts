import { createTurnContext } from "../../src/turn-context.js";
import { createWorkerToolBindings, type WorkerRequest } from "../../src/worker-tools.js";
import { Agent } from "@earendil-works/pi-agent-core";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import { installPiToolSafety, type PiToolSafety } from "../../src/tool-safety.js";
import { createPiWorkerRpcDispatcher, type PiWorkerRpcContext } from "../../src/worker-rpc.js";

/** Run the installed Agent's production hook, including its input replacement. */
export function beforePiCall(permission: PiToolSafety["permission"]) {
  const agent = new Agent({
    streamFn() {
      throw new Error("No inference during admission");
    },
  });
  installPiToolSafety(
    agent,
    {
      permission,
      result: async () => {
        throw new Error("Unexpected result during admission");
      },
      stop() {},
    },
    () => false,
  );
  return async ({
    toolName,
    toolCallId,
    input,
  }: {
    toolName: string;
    toolCallId: string;
    input: unknown;
  }) =>
    (await agent.beforeToolCall!({
      toolCall: { name: toolName, id: toolCallId },
      args: input,
    } as never)) ?? undefined;
}

/** The worker and host have separate contexts. Permission and execution use the same RPC grants. */
export function permissionRpc(
  options: Pick<PiWorkerRpcContext, "turn" | "allowedTools" | "confirmPatterns">,
  profile: "governed" | "strict" = "governed",
) {
  let id = 0;
  const dispatch = createPiWorkerRpcDispatcher({
    ...options,
    workerSandbox: { profile },
    grants: new Map(),
    receipts: { applications: new Map(), persist() {} },
    executed: () => ({}),
    admitTool() {},
    live() {},
  } as unknown as PiWorkerRpcContext);
  const request: WorkerRequest = (method, toolName, toolCallId, input) =>
    dispatch({ type: "rpc", id: ++id, method, toolName, toolCallId, input });
  const worker = createWorkerToolBindings(request, {
    env: { autonomous: options.turn.autonomous },
  });
  const workerTurn = { ...createTurnContext(), signal: options.turn.signal, bridge: worker.bridge };
  const admit = beforePiCall(
    (toolName, toolCallId, input) =>
      request("permission", toolName, toolCallId, input) as Promise<PermissionDecision>,
  );
  return Object.assign(admit, { workerTurn, run: worker.run });
}
