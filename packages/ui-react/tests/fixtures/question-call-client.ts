import { bridgeToolOf } from "../../src/lib/tool-names";
import type { BrainStores } from "../../src/stores/create-stores";

// A host-raised card survives a name mismatch. Inspect the active buffer's
// calls independently, with the classification actually used by the UI.
export function questionProbe(stores: BrainStores) {
  return (requestId?: string) => {
    const { activeSessionId, backendIds, buffers } = stores.chat.getState();
    if (!activeSessionId) return null;
    const backendId = backendIds[activeSessionId];
    const owner = backendId === undefined ? undefined : stores.provider.getState().backends[backendId];
    const messages = buffers[activeSessionId]?.messages ?? [];
    // The parallel fixture opens one question in each new session.
    const id = requestId ?? messages.flatMap((m) => m.askUserExchanges ?? [])[0]?.requestId;
    return {
      backendId,
      prefix: owner?.bridgeToolPrefix,
      calls: messages.flatMap((message) =>
        message.toolCalls.filter((call) => call.id === id)
          .map((call) => ({ name: call.name, resolved: bridgeToolOf(call) })),
      ),
    };
  };
}
