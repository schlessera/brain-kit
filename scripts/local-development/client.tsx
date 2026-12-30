/** The browser entry `scripts/local-development.ts` serves: the public shell with no host additions. */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  ActivityPage,
  AppShell,
  BrainUiProvider,
  ChatPage,
  ConnectionGate,
  createBrainUiRoot,
  GraphPage,
  useHashRoutes,
  useUIStore,
} from "@schlessera/brain-ui-react";

const root = createBrainUiRoot({
  config: { appName: "brain-kit local", pdfWorkerUrl: "/pdf.worker.js" },
});

function Host() {
  useHashRoutes();
  const view = useUIStore((state) => state.activeView);
  return (
    <ConnectionGate>
      <AppShell>
        <div className={view === "chat" ? "contents" : "hidden"}>
          <ChatPage />
        </div>
        {view === "graph" && <GraphPage />}
        {view === "activity" && <ActivityPage />}
      </AppShell>
    </ConnectionGate>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrainUiProvider root={root}>
      <Host />
    </BrainUiProvider>
  </StrictMode>,
);
