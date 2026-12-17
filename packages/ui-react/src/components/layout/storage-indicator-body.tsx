import { useMemo } from "react";
import { Button, type IconName } from "@schlessera/brain-ui-kit";
import type { StorageGuidanceResponse, StorageSnapshot } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import { storageVolumes } from "../settings/storage/storage-volumes.js";
import { storageIndicator } from "../settings/storage/storage-indicator-model.js";

interface StorageIndicatorBodyProps {
  guidance: StorageGuidanceResponse;
  inventory: StorageSnapshot | null;
  error: "unavailable" | "forbidden" | null;
}

export function StorageIndicatorBody({ guidance, inventory, error }: StorageIndicatorBodyProps) {
  const root = useBrainUiRoot();
  const indicator = useMemo(
    () => storageIndicator(storageVolumes({ guidance, inventory }), guidance, error),
    [guidance, inventory, error],
  );
  if (!indicator) return null;
  const icon: IconName = indicator.severity
    ? "failed"
    : indicator.uncertain
      ? "unverified"
      : "ledger";
  return (
    <div
      className="shrink-0 border-b border-border px-2"
      data-storage-indicator=""
      data-storage-severity={indicator.severity ?? undefined}
    >
      <Button
        tone="quiet"
        size="sm"
        icon={icon}
        style={{
          minHeight: 44,
          border: 0,
          borderRadius: 0,
          overflowWrap: "anywhere",
        }}
        ariaLabel={indicator.ariaLabel}
        label={indicator.text}
        onClick={() => root.stores.ui.getState().openSettings("storage")}
      />
    </div>
  );
}
