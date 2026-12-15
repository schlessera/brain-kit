import preview from "#.storybook/preview";
import { expect } from "storybook/test";
import { stage } from "../_stage.js";
import { desktop, narrow } from "./_gmail.js";
import { CalendarEvent } from "../../src/google/CalendarEvent.js";
import { bearing, day, full, link, zone } from "../../fixtures/calendar.js";

const meta = preview.meta({
  title: "Calendar/CalendarEvent",
  component: CalendarEvent,
  decorators: [stage],
});
const defaults = { label: day, zone, view: "content", event: full } as const;
const description = (text: string) => ({
  ...full,
  untrusted: { ...full.untrusted, description: text },
});
export const Full = meta.story({ ...desktop, args: defaults });
export const Structured = meta.story({
  ...desktop,
  args: { ...defaults, view: "structured", event: bearing },
});
export const LongDescription = meta.story({
  ...desktop,
  args: {
    ...defaults,
    event: description(
      "Keep the Great Bear on the left hand. Do not correct it at night. ".repeat(14),
    ),
  },
  play: async ({ canvas }) => {
    await expect(
      await canvas.findByRole("button", { name: "Show whole description" }),
    ).toBeVisible();
  },
});
export const TruncatedDescription = meta.story({
  ...desktop,
  args: {
    ...defaults,
    event: { ...full, untrusted: { ...full.untrusted, truncated: true, descriptionTotal: 480 } },
  },
});
export const PartialDetails = meta.story({
  ...desktop,
  args: { ...defaults, event: { ...full, untrusted: { ...full.untrusted, truncated: true } } },
});
export const LinkInDescription = meta.story({
  ...desktop,
  args: {
    ...defaults,
    event: description(`Read the [sailing directions](${link}) before casting off.`),
  },
  play: async ({ canvasElement, userEvent }) => {
    await expect(canvasElement.querySelector("a")).toBeNull();
    await userEvent.click(canvasElement.querySelector<HTMLElement>("[data-untrusted-link]")!);
    await expect(document.querySelector("[data-untrusted-gate-address]")).toHaveTextContent(link);
    await userEvent.keyboard("{Escape}");
  },
});
export const NoLocation = meta.story({
  ...desktop,
  args: { ...defaults, event: { ...full, untrusted: { ...full.untrusted, location: null } } },
});
export const FullNarrow = Full.extend({ ...narrow });
export const LongDescriptionNarrow = LongDescription.extend({ ...narrow });
