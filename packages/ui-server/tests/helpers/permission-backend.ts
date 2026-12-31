import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { until } from "../../../../tests/helpers/until";
import { createWsHandlers } from "../../src/ws/connection";
import type { ToolPermissions } from "../../src/ws/host";
import { makeFakeBackend, resultFrame } from "./fake-backend";
import { fakeClient } from "./fake-socket";
import { testPrincipal } from "./principal";
import { handleClientMessage, testHost } from "./test-host";

export interface TurnControl {
  request: (req: Omit<PermissionRequest, "toolUseId">, id: string) => Promise<PermissionDecision>;
  finish: () => void;
}

export function permissionBackend() {
  const controls: TurnControl[] = [];
  const backend = makeFakeBackend({
    id: "fake",
    capabilities: { permissions: true, thinking: true, attachments: true, costReporting: true },
    profiles: [{ id: "default", label: "Default" }],
    async startTurn(req) {
      const sessionId = req.sessionId ?? "s1";
      req.bridge.emit({ type: "session_info", sessionId, isNew: true, providerId: "default" });
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      controls.push({
        request: (r, id) => req.bridge.requestPermission({ ...r, toolUseId: id }),
        finish: () => {
          req.bridge.emit(resultFrame(sessionId));
          resolveDone();
        },
      });
      await done;
    },
  });
  return { backend, controls };
}

/** In-memory grants store mirroring the app's db-backed one. */
export function memoryGrants(initial: string[] = []) {
  const set = new Set(initial);
  const tp: ToolPermissions = {
    isAutoAllowed: (name) => set.has(name),
    add: (name) => {
      set.add(name);
    },
  };
  return { tp, set };
}

export async function startPermissionTurn(controls: TurnControl[]) {
  const host = testHost();
  const handlers = createWsHandlers(host, testPrincipal());
  const client = fakeClient();
  await handlers.onOpen({} as Event, client.ws);
  await handleClientMessage(client.ws, { type: "chat_message", text: "hi" });
  await until(() => controls.length === 1);
  return { host, client };
}
