import { expect } from "bun:test";
import { within } from "@testing-library/react";

// A collapsed cell keeps the card mounted. The kit can repeat its accessible
// name inside the group, so identify the visible approval by its request ID.
export function expectTimelineApproval(container: HTMLElement, toolUseId: string) {
  const groups = within(container).queryAllByRole("group");
  expect(
    groups
      .filter((group) => group.hasAttribute("data-approval-card"))
      .map((group) => group.dataset.toolUseId),
    "VISIBLE_TIMELINE_APPROVAL",
  ).toEqual([toolUseId]);
}
