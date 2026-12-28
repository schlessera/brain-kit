import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../../../src/root-context.js";
import { createBrainUiRoot } from "../../../../src/root.js";
import { useServiceWorkerUpdates } from "../../../../src/hooks/use-service-worker-updates.js";

function Guard() {
  useServiceWorkerUpdates({ isBusy: false });
  return <textarea aria-label="Draft" />;
}

sessionStorage.loads = String(Number(sessionStorage.loads ?? 0) + 1);
createRoot(document.getElementById("app")!).render(
  <BrainUiProvider root={createBrainUiRoot({ storage: null })}>
    <Guard />
  </BrainUiProvider>,
);
