import type { ReactNode } from "react";
import { useBrainUiRoot } from "../../root-context.js";
import { useStorageGuidance } from "../settings/storage/use-storage-guidance.js";
import { StorageIndicatorBody } from "./storage-indicator-body.js";

export function StorageIndicatorInner({ pending }: { pending: ReactNode }) {
  const root = useBrainUiRoot();
  const view = useStorageGuidance(root);
  if (view.error === "forbidden") return null;
  if (!view.guidance) {
    // The first render precedes the subscription that starts the read.
    return view.error === null && root.authLock.state.getState().phase === "active"
      ? pending
      : null;
  }
  return (
    <StorageIndicatorBody guidance={view.guidance} inventory={view.inventory} error={view.error} />
  );
}
