import type { CSSProperties } from "react";

import { ChoiceOption } from "../rows/ChoiceOption.js";

/** One user attachment of the source chat, as the handoff sheet lists it. */
export interface HandoffAttachmentItem {
  /** The stored original's id; what a check carries. */
  id: string;
  /** What the user called it. */
  name: string;
  /** Pre-formatted kind and size, e.g. `Word · 18 KB`. */
  detail: string;
}

export interface HandoffAttachmentListProps {
  items: readonly HandoffAttachmentItem[];
  /** Ids of the items the new chat will carry. */
  checked: readonly string[];
  /** Absent: a summary of what was kept, with no control. */
  onToggle?: (id: string) => void;
  disabled?: boolean;
  /** The group's accessible name. */
  label?: string;
}

/**
 * The source chat's user attachments in the handoff sheet (#5708): one
 * checkbox row per stored original, name over kind and size. The host decides
 * what a check may carry; this only says what is checked. Rows are
 * `ChoiceOption` in its `multiple` form, so the square mark, the checkbox
 * role and ↑↓ between rows come with them.
 */
export function HandoffAttachmentList(p: HandoffAttachmentListProps) {
  if (!p.items.length) return null;
  const checked = new Set(p.checked);
  const list: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: 6,
    width: "100%",
    margin: 0,
    padding: 0,
  };
  return (
    <div
      role="group"
      aria-label={p.label ?? "Attached files"}
      data-handoff-attachments=""
      style={list}
    >
      {p.items.map((item) => (
        <ChoiceOption
          key={item.id}
          multiple
          title={item.name}
          subtitle={item.detail}
          selected={checked.has(item.id)}
          disabled={p.disabled}
          onClick={p.onToggle ? () => p.onToggle!(item.id) : undefined}
        />
      ))}
    </div>
  );
}
