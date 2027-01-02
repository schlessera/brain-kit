import { useState, useEffect, useRef } from "react";
import { Button, StatusIndicator, type StatusIndicatorOperation } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import type { DeletionOperation } from "../../stores/chat-deletion-state.js";

type Receipt = NonNullable<DeletionOperation["receipt"]>;
const kept: Record<Receipt["retained"][number], string> = {
  independent_content: "saved notes and files",
  effects_and_audit: "effects and audit",
  provider_copies: "provider copies",
  backups: "backups",
  offline_devices: "offline devices",
};
export const deletionResults = {
  pending: [
    "queued",
    "Removal not finished",
    "Closed by the brain. Some copies aren't confirmed removed yet. The brain also continues when it restarts.",
    "Not yet",
  ],
  partial: [
    "failed",
    "Some copies weren't removed",
    "Closed by the brain and can't be opened. Some copies are still on this brain.",
    "Not removed",
  ],
  unknown: [
    "unknown",
    "Removal not confirmed",
    "Closed by the brain. It couldn't confirm every copy was removed.",
    "Not confirmed",
  ],
  removed: [
    "success",
    "Chat removed from this brain",
    "Removing it here doesn't undo what it did or reach copies held elsewhere.",
    "Kept",
  ],
} as const;

/** The only strings from the operation that reach a reader are dates and
 * the closed vocabulary in the receipt. An identifier is never a label. */
function describe(
  op: DeletionOperation,
  backend: string | undefined,
  id: string,
): StatusIndicatorOperation {
  const requested = {
    key: "Requested",
    value: new Date(op.requestedAt).toLocaleString() + " · this device",
  };
  if (op.asking) return { id, state: "active", stateLabel: "Asking the brain", facts: [requested] };
  if (!op.receipt)
    return {
      id,
      state: "unknown",
      stateLabel: op.closed ? "Closed · removal not confirmed" : "Deletion unconfirmed",
      explanation: op.closed
        ? "Closed by the brain. Whether its copies are removed isn't known yet."
        : "The brain hasn't answered this request. The chat is closed on this device meanwhile.",
      facts: [
        requested,
        {
          key: op.closed ? "Closed" : "Last asked",
          value: new Date(op.closed ?? op.lastAsked ?? op.requestedAt).toLocaleString(),
        },
      ],
    };
  const names: Record<keyof Receipt["stores"], string> = {
    native: (backend ?? "Backend") + " history",
    dialogue: "conversation record",
    tasks: "task results",
    projections: "session list",
    drafts: "saved drafts",
  };
  const { stores, retained, status } = op.receipt;
  const list = (removed: boolean) =>
    (Object.keys(names) as (keyof typeof names)[])
      .filter((key) => stores[key] && (stores[key] === "removed") === removed)
      .map((key) => names[key])
      .join(" · ") || "None confirmed";
  const [state, stateLabel, explanation, key] = deletionResults[status];
  return {
    id,
    state,
    stateLabel,
    explanation,
    facts: [
      { key: "Removed", value: list(true) },
      { key, value: status === "removed" ? retained.map((k) => kept[k]).join(" · ") : list(false) },
    ],
  };
}

// Only mounted inside the kit's details surface. Keep the same button through
// an outstanding check so keyboard focus survives a host response.
function Action({ op }: { op: DeletionOperation }) {
  const { deletions } = useBrainUiRoot().stores;
  const done = op.receipt?.status === "removed";
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!done) return;
    const node = button.current;
    return () =>
      queueMicrotask(() => {
        if (!node?.isConnected && deletions.getState().operations.includes(op))
          deletions.acknowledge(op);
      });
  }, [deletions, done, op]);
  return (
    <Button
      buttonRef={button}
      size="lg"
      tone="ghost"
      center
      ariaDisabled={op.asking}
      label={
        op.asking ? "Asking the brain…" : done ? "Done" : op.closed ? "Retry removal" : "Check now"
      }
      onClick={() => {
        if (op.asking) return;
        if (done) deletions.acknowledge(op);
        else if (op.closed) void deletions.retry(op);
        else void deletions.check(op);
      }}
    />
  );
}

export function DeletionStatus({
  operations,
  askable,
  returnFocus,
}: {
  operations: DeletionOperation[];
  askable: boolean;
  returnFocus: () => HTMLElement | null;
}) {
  // The kit reflects its keys in the DOM. Give the same operation a stable
  // presentation key without putting the host's id into markup.
  const [keys] = useState(() => new Map<string, string>());
  const providers = useRootStore("provider", (s) => s.available);
  const items = operations.map((op) => {
    if (!keys.has(op.operationId)) keys.set(op.operationId, "deletion-" + keys.size);
    const item = describe(
      op,
      providers.find((p) => p.backendId === op.expected.backendId)?.label,
      keys.get(op.operationId)!,
    );
    if (askable)
      item.actions = (
        <div data-chat-deletion-action="">
          <Action op={op} />
        </div>
      );
    return item;
  });
  const label = items.length > 1 ? "Chat deletions" : "Chat deletion";
  return (
    <StatusIndicator
      label={label}
      title={label}
      operations={items}
      summary={[...new Set(items.map((item) => item.stateLabel))].join(" · ")}
      returnFocus={returnFocus}
    />
  );
}
