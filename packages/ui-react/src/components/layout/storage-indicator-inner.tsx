import { useBrainUiRoot } from "../../root-context.js";
import { useStorageGuidance } from "../settings/storage/use-storage-guidance.js";
import { StorageIndicatorBody } from "./storage-indicator-body.js";

export function StorageIndicatorInner() {
  const root = useBrainUiRoot();
  const view = useStorageGuidance(root);
  if (!view.guidance || view.error === "forbidden") return null;
  return (
    <StorageIndicatorBody guidance={view.guidance} inventory={view.inventory} error={view.error} />
  );
}
