import { expect } from "vitest";

// Collapsing the run leaves every entry mounted. Layout measurements on a
// hidden button can compare two zeroes, and textContent survives the collapse.
export function timelineHeaders(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("[data-tool-call]")].map((row) => {
    const header = row.querySelector<HTMLButtonElement>("[data-timeline-dot] + button");
    expect(
      header?.checkVisibility({ visibilityProperty: true }),
      `VISIBLE_TOOL_HEADER ${row.dataset.toolCall}`,
    ).toBe(true);
    expect(
      header!.closest(':disabled, [aria-disabled="true"], [aria-hidden="true"], [inert]'),
    ).toBeNull();
    return header!;
  });
}
