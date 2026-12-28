import { expect } from "bun:test";
import { fireEvent, isInaccessible, within } from "@testing-library/react";

// A collapsed cell and its descendants stay mounted. Check the actual content
// under test as well as the control used to reveal it.
export function visibleElement(container: HTMLElement, selector: string) {
  const element = container.querySelector<HTMLElement>(selector);
  expect(element, selector).not.toBeNull();
  expect(isInaccessible(element!), `VISIBLE_TIMELINE_CONTENT ${selector}`).toBe(false);
  return element!;
}

export function timelineHeader(container: HTMLElement, id: string, name: RegExp) {
  const row = visibleElement(container, `[data-tool-call="${id}"]`);
  const header = within(row).getByRole("button", { name });
  expect(
    header.closest(':disabled, [aria-disabled="true"], [inert]') === null,
    "OPERABLE_TOOL_HEADER",
  ).toBe(true);
  return { row, header };
}

export function openTimelineRow(container: HTMLElement, id: string, name: RegExp) {
  const { row, header } = timelineHeader(container, id, name);
  fireEvent.click(header);
  return row;
}
