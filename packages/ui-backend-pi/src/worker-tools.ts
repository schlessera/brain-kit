/** Worker side of a tool call. All privileged decisions stay at the other end of the pipe. */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createKeyedLock,
  type BackendBridge,
  type BrainApplicationResult,
} from "@schlessera/brain-ui-sdk/server";
import { toolLockFromKeyed, type ToolLock } from "./tools.js";
import type { SessionCaps, SessionToolkit } from "./backend-options.js";
import { piBridgeToolNames } from "./bridge-tools.js";
import type { PiWorkerRpc } from "./worker-rpc.js";

export type WorkerRequest = (
  method: PiWorkerRpc["method"],
  name: string,
  id: string,
  input: PiWorkerRpc["input"],
) => Promise<unknown>;

export function createWorkerToolBindings(
  rpc: WorkerRequest,
  init: {
    sharedLock?: boolean;
    governed?: boolean;
    env: { autonomous?: unknown };
  },
) {
  const toolScope = new AsyncLocalStorage<{ id: string; name: string }>();
  const lock: ToolLock = init.sharedLock
    ? {
        async withKey(key, fn) {
          if (key === null) return fn();
          const scope = toolScope.getStore();
          if (!scope) throw new Error("A shared lock needs the active tool call");
          const { lockId } = (await rpc("lock", scope.name, scope.id, { key })) as {
            lockId: string;
          };
          try {
            return await fn();
          } finally {
            await rpc("unlock", scope.name, scope.id, { lockId });
          }
        },
      }
    : toolLockFromKeyed(createKeyedLock());
  const bridge: BackendBridge = {
    emit() {
      throw new Error("Workers cannot emit privileged bridge frames");
    },
    requestPermission() {
      throw new Error("Use the server permission RPC");
    },
    commitToolAdmission: async (id, name, input) => {
      await rpc("admission", name, id, input);
    },
    applyBrain: (input) =>
      rpc(
        "apply",
        toolScope.getStore()?.name ?? "",
        toolScope.getStore()?.id ?? "",
        input as unknown as Record<string, unknown>,
      ) as Promise<BrainApplicationResult>,
    readBrainBase: (path) =>
      rpc("readBase", "brain_read_base", toolScope.getStore()?.id ?? "", { path }) as ReturnType<
        NonNullable<BackendBridge["readBrainBase"]>
      >,
  };
  function run<T>(id: string, name: string, body: () => T) {
    return toolScope.run({ id, name }, body);
  }

  /** Attach the host-only executors and scope every local call to the same worker pipe. */
  function attach(
    turn: SessionToolkit,
    caps: SessionCaps,
    signal: AbortSignal,
    pressure?: () => string | undefined,
  ) {
    const bridgeNames = piBridgeToolNames(caps);
    turn.tools = turn.tools.map((tool) =>
      bridgeNames.has(tool.name)
        ? {
            ...tool,
            execute: (id, input) =>
              rpc("bridge", tool.name, id, input as Record<string, unknown>) as ReturnType<
                typeof tool.execute
              >,
          }
        : tool,
    );
    turn.tools = turn.tools.map((tool) => ({
      ...tool,
      execute: async (id, input, signal, update, context) => {
        let result: Awaited<ReturnType<typeof tool.execute>>;
        try {
          result = await run(id, tool.name, () => tool.execute(id, input, signal, update, context));
        } catch (error) {
          const message = pressure?.();
          if (message)
            throw new Error(
              `${error instanceof Error ? error.message : String(error)}\n\n${message}`,
            );
          throw error;
        }
        const message = pressure?.();
        return message
          ? {
              ...result,
              content: [...(result.content ?? []), { type: "text" as const, text: message }],
            }
          : result;
      },
    }));
    turn.turnContext.signal = signal;
    turn.turnContext.bridge = bridge;
    return turn;
  }
  return {
    bridge,
    run,
    attach,
    resources: {
      lock,
      directWrites: init.governed,
      ...(init.governed && !init.env.autonomous
        ? {
            nativeFileObservation: async (phase: string, path: string, id: string) => {
              const scope = toolScope.getStore();
              if (!scope || scope.id !== id)
                throw new Error("A file observation needs the active native tool call");
              await rpc("fileObservation", scope.name, id, { phase, path });
            },
          }
        : {}),
    },
  };
}
