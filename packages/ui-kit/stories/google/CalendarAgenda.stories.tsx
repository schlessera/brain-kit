import preview from "#.storybook/preview";
import { expect } from "storybook/test";
import { stage } from "../_stage.js";
import { desktop, narrow } from "./_gmail.js";
import { CalendarAgenda } from "../../src/google/CalendarAgenda.js";
import {
  bearing,
  content,
  day,
  full,
  later,
  launch,
  openWater,
  structured,
  watch,
  zone,
} from "../../fixtures/calendar.js";

const meta = preview.meta({
  title: "Calendar/CalendarAgenda",
  component: CalendarAgenda,
  decorators: [stage],
  ...desktop,
  args: {
    range: "day",
    view: "structured",
    label: day,
    zone,
    days: [{ label: day, events: structured }],
  },
});
const range = { range: "range", label: "12–14 Jul" } as const;
const tomorrow = "Mon 13 Jul";
const open = { ...openWater, untrusted: { title: "Open water", attendees: [], truncated: false } };
export const DayStructured = meta.story({
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("button")).toBeNull();
    await expect(canvasElement.textContent).not.toMatch(/@|Launch the raft|Calypso|Ramla Bay/);
    await expect(canvasElement.textContent).toContain("needs your reply");
    await expect(canvasElement.querySelector("s")).toHaveTextContent("21:00");
  },
});
export const DayContent = meta.story({
  args: { view: "content", days: [{ label: day, events: content }] },
});
export const RangeStructured = meta.story({
  args: {
    ...range,
    days: [
      { label: day, events: [openWater, launch, bearing] },
      { label: tomorrow, events: [later] },
    ],
  },
});
export const RangeContent = meta.story({
  args: {
    ...range,
    view: "content",
    days: [
      { label: day, events: [open, ...content] },
      { label: tomorrow, events: [{ ...open, ...later }] },
    ],
  },
});
export const AllDay = meta.story({
  args: { days: [{ label: day, events: [{ key: "sea", allDay: true, response: "accepted" }] }] },
});
export const MultiDay = meta.story({
  args: {
    ...range,
    days: [
      { label: day, events: [openWater] },
      { label: tomorrow, events: [later] },
    ],
  },
});
export const CrossesMidnight = meta.story({
  args: {
    days: [
      {
        label: day,
        events: [
          { key: "night", start: "23:00", end: "01:00 +1d", duration: "2 h", response: "accepted" },
        ],
      },
    ],
  },
});
export const EventZoneDiffers = meta.story({
  args: {
    days: [
      {
        label: day,
        events: [
          { ...bearing, otherZone: { short: "12:00 Ithaca", full: "12:00 to 12:30 Ithaca time" } },
        ],
      },
    ],
  },
});
export const MissingZone = meta.story({ args: { zone: null } });
export const Cancelled = meta.story({
  args: { days: [{ label: day, events: [watch, { key: "cancelled", status: "cancelled" }] }] },
});
export const Recurring = meta.story({ args: { days: [{ label: day, events: [launch] }] } });
export const Tentative = meta.story({
  args: {
    days: [
      {
        label: day,
        events: [{ ...bearing, status: "tentative", response: "tentative", attendeeCount: null }],
      },
    ],
  },
});
export const ShowsAsFree = meta.story({
  args: { days: [{ label: day, events: [{ ...bearing, availability: "free" }] }] },
});
export const DayEmpty = meta.story({ args: { days: [] } });
export const RangeEmpty = meta.story({
  args: { ...range, emptyRange: "from 12 to 14 Jul", days: [] },
});
export const Partial = meta.story({ args: { partial: true } });
export const Loading = meta.story({ args: { state: "loading" } });
export const Unavailable = meta.story({ args: { state: "unavailable" } });
export const PolicyDenied = meta.story({ args: { state: "policy_denied" } });
export const RowOpen = meta.story({
  args: { view: "content", days: [{ label: day, events: [full] }] },
  play: async ({ canvas, userEvent }) => {
    const row = canvas.getByRole("button", { name: /Set the bearing/ });
    await expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    row.focus();
    await userEvent.keyboard("{Enter}");
    await expect(row).toHaveAttribute("aria-expanded", "true");
    await expect(canvas.getByText("calypso@ogygia.example")).toBeVisible();
  },
});
export const HiddenCharsInTitle = meta.story({
  args: {
    view: "content",
    days: [
      {
        label: day,
        events: [{ ...full, untrusted: { ...full.untrusted, title: "Set the \u202ebearing" } }],
      },
    ],
  },
});
export const DayStructuredNarrow = DayStructured.extend({ ...narrow });
export const RangeContentNarrow = RangeContent.extend({ ...narrow });
export const RowOpenNarrow = RowOpen.extend({ ...narrow });
