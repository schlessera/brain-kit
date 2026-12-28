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

/** Only the permission method is exercised here. The other RPCs require a running worker. */
export function permissionRpc(
  options: Pick<PiWorkerRpcContext, "turn" | "allowedTools" | "confirmPatterns">,
  profile: "governed" | "strict" = "governed",
) {
  let id = 0;
  const dispatch = createPiWorkerRpcDispatcher({
    ...options,
    workerSandbox: { profile },
    grants: new Map(),
    executed: () => ({}),
    admitTool() {},
    live() {},
  } as unknown as PiWorkerRpcContext);
  return beforePiCall(
    (toolName, toolCallId, input) =>
      dispatch({
        type: "rpc",
        id: ++id,
        method: "permission",
        toolName,
        toolCallId,
        input,
      }) as Promise<PermissionDecision>,
  );
}
