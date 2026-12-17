import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, userEvent } from "storybook/test";

import {
  HandoffAttachmentList,
  type HandoffAttachmentItem,
} from "../../src/conversation/HandoffAttachmentList.js";
import { stage, wide } from "../_stage.js";

/** The source chat's user attachments, as the handoff sheet lists them (#5708). */
const items: HandoffAttachmentItem[] = [
  {
    id: "4d8e2f6a-1b3c-4d5e-8f90-a1b2c3d4e5f6",
    name: "ithaca-voyage-plan-with-every-harbour-between-troy-and-home.docx",
    detail: "Archive · 18 KB",
  },
  {
    id: "5e9f3a7b-2c4d-4e6f-9a01-b2c3d4e5f6a7",
    name: "aeolus-wind-bag-permit.pdf",
    detail: "PDF · 240 KB",
  },
  { id: "6fa04b8c-3d5e-4f70-8b12-c3d4e5f6a7b8", name: "crew-roster.txt", detail: "Text · 2 KB" },
];

function Interactive(args: { disabled?: boolean; onToggle?: (id: string) => void }) {
  const [checked, setChecked] = useState(items.map((item) => item.id));
  return (
    <HandoffAttachmentList
      items={items}
      checked={checked}
      disabled={args.disabled}
      onToggle={(id) => {
        args.onToggle?.(id);
        setChecked((current) =>
          current.includes(id) ? current.filter((x) => x !== id) : [...current, id],
        );
      }}
    />
  );
}

const meta = preview.meta({
  title: "Conversation/HandoffAttachmentList",
  component: HandoffAttachmentList,
  decorators: [stage],
  parameters: { stageWidth: 320 },
  args: { items, checked: items.map((item) => item.id), onToggle: fn() },
  // The checks live in the story, as they do in the sheet: `onToggle` is the spy.
  render: (args) => <Interactive disabled={args.disabled} onToggle={args.onToggle} />,
});

/** At 320px: every attachment checked by default, a long name wraps, each row
 * is a checkbox at least 44px tall, and unchecking one leaves the others. */
export const Phone = meta.story({
  play: async ({ canvas, canvasElement, args }) => {
    const boxes = canvas.getAllByRole("checkbox");
    await expect(boxes).toHaveLength(3);
    for (const box of boxes) {
      await expect(box).toHaveAttribute("aria-checked", "true");
      await expect(box.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      await expect(box.getBoundingClientRect().right).toBeLessThanOrEqual(
        canvasElement.getBoundingClientRect().left + 320 + 1,
      );
    }
    await expect(canvas.getByRole("group", { name: "Attached files" })).toBeInTheDocument();
    await userEvent.click(boxes[1]!);
    await expect(args.onToggle).toHaveBeenCalledWith(items[1]!.id);
    await expect(boxes[1]).toHaveAttribute("aria-checked", "false");
    await expect(boxes[0]).toHaveAttribute("aria-checked", "true");
  },
});

/** The same list in a desktop sheet's column. */
export const Desktop = meta.story({
  parameters: wide,
  play: async ({ canvas }) => {
    await expect(canvas.getAllByRole("checkbox")).toHaveLength(3);
    await expect(canvas.getByText("PDF · 240 KB")).toBeInTheDocument();
  },
});

/** While the new chat is being started, nothing toggles. */
export const Disabled = meta.story({
  args: { disabled: true },
  play: async ({ canvas, args }) => {
    const [first] = canvas.getAllByRole("checkbox");
    await expect(first).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(first!);
    await expect(args.onToggle).not.toHaveBeenCalled();
  },
});
