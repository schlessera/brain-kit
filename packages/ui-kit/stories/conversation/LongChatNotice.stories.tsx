import preview from "#.storybook/preview";
import { expect, fn, userEvent } from "storybook/test";

import { LongChatNotice } from "../../src/conversation/LongChatNotice.js";
import { overflowing, stage, wide } from "../_stage.js";
import { target } from "./_consumer-parity.js";

/**
 * The long-chat notice beside the composer (#5695), in its three states: the
 * size step, the expired cache, and the merge with the saved-state warning.
 * The copy is what `longChatCopy` and `stateRoomCopy` in ui-sdk produce.
 */
const sizeMessage =
  "This chat re-reads about 720K tokens with every message. A new conversation starts from about 80K.";
const idleMessage =
  "The provider's cache for this chat has expired, so the next message re-reads about 720K tokens from scratch. A new conversation starts from about 80K.";
const savedState = "This conversation is nearing its saved-state limit: 12.5 MiB of 16 MiB (78%).";

const meta = preview.meta({
  title: "Conversation/LongChatNotice",
  component: LongChatNotice,
  decorators: [stage],
  parameters: { stageWidth: 320 },
  args: {
    variant: "size" as const,
    message: sizeMessage,
    age: "As of the last turn · 2 minutes ago",
    onContinue: fn(),
    onDismiss: fn(),
  },
});

const fits = async (canvasElement: HTMLElement) => {
  const notice = canvasElement.querySelector<HTMLElement>("[data-long-chat-notice]")!;
  await expect(overflowing(notice)).toEqual([]);
  const controls = [...notice.querySelectorAll<HTMLElement>('[role="button"]')];
  await expect(controls).toHaveLength(2);
  for (const control of controls) await target(control, control.textContent ?? "");
  // A reaching md Button keeps 9px to its neighbour (#3252).
  const [first, second] = controls.map((control) => control.getBoundingClientRect());
  if (first!.top === second!.top)
    await expect(second!.left - first!.right).toBeGreaterThanOrEqual(9);
  else await expect(second!.top - first!.bottom).toBeGreaterThanOrEqual(9);
  return notice;
};

/** At 320px: the size step names the figure and the session's own start, and both actions answer. */
export const Size = meta.story({
  play: async ({ canvas, canvasElement, args }) => {
    const notice = await fits(canvasElement);
    await expect(notice.dataset.longChatNotice).toBe("size");
    await expect(canvas.getByText(sizeMessage)).toBeInTheDocument();
    await expect(canvas.queryByText(/saved-state/)).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Continue in a new conversation" }));
    await expect(args.onContinue).toHaveBeenCalledOnce();
    await userEvent.click(canvas.getByRole("button", { name: "Not now" }));
    await expect(args.onDismiss).toHaveBeenCalledOnce();
  },
});

/** The cache has expired: the idle copy says the next message rebuilds it. */
export const Idle = meta.story({
  args: { variant: "idle", message: idleMessage, age: "As of the last turn · 3 hours ago" },
  play: async ({ canvas, canvasElement }) => {
    const notice = await fits(canvasElement);
    await expect(notice.dataset.longChatNotice).toBe("idle");
    await expect(canvas.getByText(/cache for this chat has expired/)).toBeInTheDocument();
  },
});

/** Both apply: one notice, the long-chat one, which also mentions saved state. */
export const WithSavedState = meta.story({
  args: { savedState },
  play: async ({ canvas, canvasElement }) => {
    await fits(canvasElement);
    await expect(canvasElement.querySelectorAll("[data-long-chat-notice]")).toHaveLength(1);
    await expect(canvas.getByText(sizeMessage)).toBeInTheDocument();
    await expect(canvas.getByText(savedState)).toBeInTheDocument();
  },
});

/** No host or no usable profile: the action is disabled and the notice says why. */
export const Blocked = meta.story({
  args: { blockedReason: "needs the host" },
  play: async ({ canvas, args }) => {
    await expect(canvas.getByText("needs the host")).toBeInTheDocument();
    const action = canvas.getByRole("button", { name: "Continue in a new conversation" });
    await expect(action).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(action, { pointerEventsCheck: 0 });
    await expect(args.onContinue).not.toHaveBeenCalled();
  },
});

/** The same notice in a desktop column. */
export const Desktop = meta.story({
  parameters: wide,
  args: { variant: "idle", message: idleMessage, savedState },
  play: async ({ canvasElement }) => {
    await fits(canvasElement);
  },
});
