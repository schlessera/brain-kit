import { createRoot } from "react-dom/client";
import { AppShell, BrainUiProvider, ChatPage, ConnectionGate, createBrainUiRoot } from "../../src/index.ts";
import { connectionMetrics, outageCopy, totalsCopy } from "../../src/lib/connection-metrics.ts";
import { connectionLogOf } from "../../src/ws-client/connection-log.ts";

// The whole app as a hosting shell composes it, for the connection evidence
// (#577). The probe reads what the page logged; only `hide` changes the page,
// through the document's own visibility property and event, and `freeze`,
// through the page lifecycle events: headless Chrome fires neither on demand.
const root = createBrainUiRoot({
  storagePrefix: "odysseus-diagnostics",
  config: { appName: "Odysseus’s notebook", assistantName: "Brain", sourceCommit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678" },
});
createRoot(document.getElementById("app")!).render(
  <BrainUiProvider root={root}>
    <ConnectionGate>
      <AppShell><ChatPage /></AppShell>
    </ConnectionGate>
  </BrainUiProvider>,
);

const own = Object.getOwnPropertyDescriptor(document, "visibilityState");
const log = connectionLogOf(root);
Object.assign(window, {
  __diagnostics: {
    log: () => log.store.getState(),
    metrics() {
      const metrics = connectionMetrics(log.store.getState(), performance.now());
      const clock = (at: number) => new Date(at).toISOString().slice(11, 19);
      return { metrics, totals: totalsCopy(metrics), outages: metrics.outages.map((o) => outageCopy(o, clock)) };
    },
    clear: log.clear,
    select: (sessionId: string) => root.connection.send({ type: "session_resume", sessionId }),
    activate: (sessionId: string) => root.stores.chat.getState().setActiveSession(sessionId),
    messages: () => root.stores.chat.getState().buffers[root.stores.chat.getState().activeSessionId ?? ""]?.messages.length ?? 0,
    /** The sent messages the host still keeps a draft copy of, as the page read them. */
    copies: () => Object.values(root.stores.drafts.getState().drafts).flatMap((d) => (d.snapshots ?? []).map((s) => s.text)),
    settings: (tab: "devices" | "appearance" = "devices") => root.stores.ui.getState().openSettings(tab),
    dispose: () => root.dispose(),
    freeze: (frozen: boolean) => document.dispatchEvent(new Event(frozen ? "freeze" : "resume")),
    hide(hidden: boolean) {
      if (hidden) Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      else if (own) Object.defineProperty(document, "visibilityState", own);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
    },
  },
});
window.addEventListener("pagehide", () => root.dispose(), { once: true });
