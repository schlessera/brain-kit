import { createRoot } from "react-dom/client";
import {
  AppErrorBoundary,
  AppShell,
  BrainUiProvider,
  ChatPage,
  ConnectionGate,
  GraphPage,
  createBrainUiRoot,
  useHashRoutes,
  useUIStore,
} from "@schlessera/brain-ui-react";

const root = createBrainUiRoot({
  storagePrefix: "odysseus",
  config: { appName: "Odysseus’s notebook", assistantName: "Brain" },
});

function Host() {
  useHashRoutes();
  const view = useUIStore((state) => state.activeView);
  return (
    <AppErrorBoundary>
      <ConnectionGate>
        <AppShell>
          <div style={{ display: view === "chat" ? "contents" : "none" }}>
            <ChatPage />
          </div>
          {view === "graph" && <GraphPage />}
        </AppShell>
      </ConnectionGate>
    </AppErrorBoundary>
  );
}

createRoot(document.getElementById("app")!).render(
  <BrainUiProvider root={root}>
    <Host />
  </BrainUiProvider>,
);
window.addEventListener("pagehide", () => root.dispose(), { once: true });
