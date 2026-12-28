import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../../../src/root-context.js";
import { createBrainUiRoot } from "../../../../src/root.js";
import { registerUpdateHold } from "../../../../src/lib/update-holds.js";
import { useServiceWorkerUpdates } from "../../../../src/hooks/use-service-worker-updates.js";

function Guard() {
  useServiceWorkerUpdates({ isBusy: false });
  return <textarea aria-label="Draft" />;
}

sessionStorage.loads = String(Number(sessionStorage.loads ?? 0) + 1);
const root = createBrainUiRoot({ storage: null });
/** Work that is busy from the moment it opens, as LocalWorkDialog is. */
Object.assign(globalThis, {
  beginWork: () => registerUpdateHold(root, { busy: () => true, subscribe: () => () => {} }),
});
createRoot(document.getElementById("app")!).render(
  <BrainUiProvider root={root}>
    <Guard />
  </BrainUiProvider>,
);
