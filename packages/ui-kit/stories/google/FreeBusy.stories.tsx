import preview from "#.storybook/preview";
import { expect } from "storybook/test";
import { stage } from "../_stage.js";
import { desktop, narrow } from "./_gmail.js";
import { FreeBusy } from "../../src/google/FreeBusy.js";
import { busy, day, sets, slots, zone } from "../../fixtures/calendar.js";

const meta = preview.meta({
  title: "Calendar/FreeBusy",
  component: FreeBusy,
  decorators: [stage],
});
const defaults = { label: day, zone, range: "08:00–18:00", kind: "busy", groups: sets } as const;
export const Day = meta.story({
  ...desktop,
  args: defaults,
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getAllByRole("listitem")).toHaveLength(4);
    await expect(canvasElement.querySelector("[data-calendar-bar]")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  },
});
export const ProposedFits = meta.story({
  ...desktop,
  args: {
    ...defaults,
    groups: [
      {
        ...sets[0]!,
        proposed: { time: "13:00–14:00", index: 2, offset: 50, width: 10, fit: "fits" },
      },
    ],
  },
});
export const ProposedOverlaps = meta.story({
  ...desktop,
  args: {
    ...defaults,
    groups: [
      {
        ...sets[0]!,
        proposed: {
          time: "14:00–15:00",
          index: 2,
          offset: 60,
          width: 10,
          fit: "overlaps",
          conflict: "14:30–16:00",
        },
      },
    ],
  },
});
export const FreeAllDay = meta.story({
  ...desktop,
  args: { ...defaults, groups: [{ complete: true, intervals: [] }] },
});
const second = {
  complete: true,
  intervals: [{ kind: "busy", time: "08:00–18:00", offset: 0, width: 100 }],
} as const;
export const TwoCalendars = meta.story({
  ...desktop,
  args: { ...defaults, groups: [...sets, second] },
});
export const TwoCalendarsLabelled = meta.story({
  ...desktop,
  args: { ...defaults, groups: [{ ...sets[0]!, label: "Primary calendar" }, second] },
});
export const Partial = meta.story({
  ...desktop,
  args: {
    ...defaults,
    groups: [
      { complete: false, intervals: busy.filter((i) => i.kind === "busy") },
      { complete: false, intervals: [] },
    ],
  },
});
export const Suggestions = meta.story({
  ...desktop,
  args: { ...defaults, kind: "suggestions", slots, omittedCount: 0 },
});
export const OmittedAttendees = meta.story({
  ...desktop,
  args: { ...defaults, kind: "suggestions", slots, omittedCount: 2, truncated: true },
});
export const UnknownCoverage = meta.story({
  ...desktop,
  args: { ...defaults, kind: "suggestions", slots, omittedCount: null },
});
export const NoSuggestions = meta.story({
  ...desktop,
  args: { ...defaults, kind: "suggestions", slots: [], omittedCount: null },
});
export const DayNarrow = Day.extend({ ...narrow });
export const ProposedOverlapsNarrow = ProposedOverlaps.extend({ ...narrow });
export const TwoCalendarsLabelledNarrow = TwoCalendarsLabelled.extend({ ...narrow });
