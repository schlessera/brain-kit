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
});
const defaults = {
  range: "day",
  today: true,
  view: "structured",
  label: day,
  zone,
  days: [{ label: day, events: structured }],
} as const;
const range = { range: "range", today: false, label: "12–13 Jul" } as const;
const tomorrow = "Mon 13 Jul";
const open = { ...openWater, untrusted: { title: "Open water", attendees: [], truncated: false } };
export const DayStructured = meta.story({
  ...desktop,
  args: defaults,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector("button")).toBeNull();
    await expect(canvasElement.textContent).not.toMatch(/@|Launch the raft|Calypso|Ramla Bay/);
    await expect(canvasElement.textContent).toContain("needs your reply");
    await expect(canvasElement.querySelector("s")).toHaveTextContent("21:00");
  },
});
export const DayContent = meta.story({
  ...desktop,
  args: { ...defaults, view: "content", days: [{ label: day, events: content }] },
});
export const RangeStructured = meta.story({
  ...desktop,
  args: {
    ...defaults,
    ...range,
    days: [
      { label: day, events: [openWater, launch, bearing] },
      { label: tomorrow, events: [later] },
    ],
  },
});
export const RangeContent = meta.story({
  ...desktop,
  args: {
    ...defaults,
    ...range,
    view: "content",
    days: [
      { label: day, events: [open, ...content] },
      { label: tomorrow, events: [{ ...open, ...later }] },
    ],
  },
});
export const AllDay = meta.story({
  ...desktop,
  args: {
    ...defaults,
    days: [{ label: day, events: [{ key: "sea", allDay: true, response: "accepted" }] }],
  },
});
export const MultiDay = meta.story({
  ...desktop,
  args: {
    ...defaults,
    ...range,
    days: [
      { label: day, events: [openWater] },
      { label: tomorrow, events: [later] },
    ],
  },
});
export const CancelledMultiDay = meta.story({
  ...desktop,
  args: {
    ...defaults,
    ...range,
    days: [
      { label: day, events: [{ ...openWater, status: "cancelled", response: "accepted" }] },
      { label: tomorrow, events: [{ ...later, status: "cancelled", response: "accepted" }] },
    ],
  },
});
export const CrossesMidnight = meta.story({
  ...desktop,
  args: {
    ...defaults,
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
  ...desktop,
  args: {
    ...defaults,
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
export const MissingZone = meta.story({ ...desktop, args: { ...defaults, zone: null } });
export const Cancelled = meta.story({
  ...desktop,
  args: {
    ...defaults,
    days: [{ label: day, events: [watch, { key: "cancelled", status: "cancelled" }] }],
  },
});
export const Recurring = meta.story({
  ...desktop,
  args: { ...defaults, days: [{ label: day, events: [launch] }] },
});
export const Tentative = meta.story({
  ...desktop,
  args: {
    ...defaults,
    days: [
      {
        label: day,
        events: [{ ...bearing, status: "tentative", response: "tentative", attendeeCount: null }],
      },
    ],
  },
});
export const ShowsAsFree = meta.story({
  ...desktop,
  args: { ...defaults, days: [{ label: day, events: [{ ...bearing, availability: "free" }] }] },
});
export const DayEmpty = meta.story({ ...desktop, args: { ...defaults, days: [] } });
export const RangeEmpty = meta.story({
  ...desktop,
  args: { ...defaults, ...range, label: "12–14 Jul", emptyRange: "from 12 to 14 Jul", days: [] },
});
export const Partial = meta.story({ ...desktop, args: { ...defaults, partial: true } });
export const Loading = meta.story({ ...desktop, args: { ...defaults, state: "loading" } });
export const Unavailable = meta.story({ ...desktop, args: { ...defaults, state: "unavailable" } });
export const PolicyDenied = meta.story({
  ...desktop,
  args: { ...defaults, state: "policy_denied" },
});
export const RowOpen = meta.story({
  ...desktop,
  args: { ...defaults, view: "content", days: [{ label: day, events: [full] }] },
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
  ...desktop,
  args: {
    ...defaults,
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
