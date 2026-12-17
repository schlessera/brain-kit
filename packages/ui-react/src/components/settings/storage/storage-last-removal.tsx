import { Button } from "@schlessera/brain-ui-kit";
import type { StorageRemovalReceipt } from "@schlessera/brain-ui-sdk/protocol";
import { humanReason } from "./storage-model.js";

/**
 * The last removal's state and the way back to its receipt, where Undo
 * lives. Receipts outlive the inventory, so the pane shows this line with
 * or without a current measurement.
 */
export function LastRemoval({
  receipt,
  onReceipt,
}: {
  receipt: StorageRemovalReceipt;
  onReceipt: () => void;
}) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 text-xs" data-storage-last-removal="">
      <span>Last removal: {humanReason(receipt.state)}</span>
      <Button
        label={receipt.state === "review" ? "Resume recorded review" : "View receipt"}
        ariaLabel={receipt.state === "review" ? "Resume recorded review" : "View removal receipt"}
        tone="quiet"
        size="sm"
        reach
        block={false}
        onClick={onReceipt}
      />
    </p>
  );
}
