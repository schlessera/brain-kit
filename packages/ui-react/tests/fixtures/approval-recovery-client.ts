import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { BrainUiProvider, ChatPage, createBrainUiRoot } from "@schlessera/brain-ui-react";

// A stable storage prefix, so a reload is the same root coming back with
// the session it had selected (#964).
const root = createBrainUiRoot({ storagePrefix: "odysseus-recovery", config: { appName: "Odysseus’s notebook", assistantName: "Brain" } });
const mount = document.getElementById("app");
if (!mount) throw new Error("Approval recovery fixture mount is missing");
createRoot(mount).render(createElement(BrainUiProvider, { root, children: createElement(ChatPage) }));
Object.assign(window, {
  __recoveryFixture: {
    connected: () => root.stores.connection.getState().wsStatus === "connected",
    calls: (name: string) => {
      const { activeSessionId, buffers } = root.stores.chat.getState();
      return (buffers[activeSessionId ?? ""]?.messages ?? []).flatMap((m) =>
        m.toolCalls.filter((t) => t.name === name).map((t) => [t.status, t.output ?? null]),
      );
    },
    // No replay is open: the host's status after the history has arrived.
    settled: () => {
      const { activeSessionId, historyReplaying } = root.stores.chat.getState();
      return !!activeSessionId && !historyReplaying[activeSessionId];
    },
    streaming: () => {
      const { activeSessionId, buffers } = root.stores.chat.getState();
      return (buffers[activeSessionId ?? ""]?.messages ?? []).filter((m) => m.isStreaming).length;
    },
    activeSessionId: () => root.stores.chat.getState().activeSessionId,
  },
});
window.addEventListener("pagehide", () => root.dispose(), { once: true });
