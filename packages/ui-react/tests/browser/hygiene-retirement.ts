import { expect } from "vitest";
import type { BrainUiRoot } from "../../src/root.js";

// Filling commits on the server before the browser drains the Action burst.
// Start the presentation deadline only after the real retirement reaches it.
export async function waitForRetirement(
  ui: BrainUiRoot,
  retiredActionId: string,
  options: { timeout?: number } = {},
) {
  await expect
    .poll(() => ui.stores.inbox.getState().items[retiredActionId]?.status, {
      message: "cap retirement reaches the browser",
      ...options,
    })
    .toBe("dropped");
}
