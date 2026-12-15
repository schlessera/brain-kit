/** The host has already grouped and formatted these dates in Ogygia time. */
import { today } from "./events.js";
import type { CalendarContentEvent, CalendarStructuredEvent } from "../src/google/CalendarEvent.js";
import type { CalendarInterval } from "../src/google/FreeBusy.js";

export const zone = "Ogygia time (UTC+2)";
export const day = "Sun 12 Jul";
export const launch: CalendarStructuredEvent = {
  key: "launch",
  start: "07:00",
  end: "08:00",
  duration: "1 h",
  organizer: true,
  recurring: true,
  status: "confirmed",
};
export const bearing: CalendarStructuredEvent = {
  key: "bearing",
  start: "11:00",
  end: "11:30",
  duration: "30 min",
  response: "needsAction",
  attendeeCount: 2,
};
export const watch: CalendarStructuredEvent = {
  key: "watch",
  start: "21:00",
  end: "22:00",
  duration: "1 h",
  status: "cancelled",
  response: "accepted",
  recurring: true,
};
export const openWater: CalendarStructuredEvent = {
  key: "open-water",
  allDay: true,
  duration: "12–28 Jul (17 days)",
  organizer: true,
};
export const later = { ...openWater, duration: "day 2 of 17", continuation: true };
const calypso = { name: "Calypso", email: "calypso@ogygia.example" };
const crew = [calypso, { name: "Odysseus", email: "odysseus@ithaca.example" }];
export function withContent(event: CalendarStructuredEvent, index: number): CalendarContentEvent {
  const item = today[0]!.items[index]!;
  return {
    ...event,
    untrusted: {
      title: item.title,
      description: item.detail,
      location: index === 0 ? "Ramla Bay" : null,
      organizer: index === 1 ? calypso : null,
      attendees: index === 1 ? crew : [],
      truncated: false,
    },
  };
}
export const structured = [launch, bearing, watch];
export const content = structured.map(withContent);
export const full = {
  ...content[1]!,
  untrusted: { ...content[1]!.untrusted, location: "The beach, Ogygia" },
};
export const link = "https://ithaca.example/bearings?course=north";
export const busy: CalendarInterval[] = [
  { kind: "busy", time: "08:00–09:30", offset: 0, width: 15 },
  { kind: "free", time: "09:30–14:30", duration: "5 h", offset: 15, width: 50 },
  { kind: "busy", time: "14:30–16:00", offset: 65, width: 15 },
  { kind: "free", time: "16:00–18:00", duration: "2 h", offset: 80, width: 20 },
];
export const sets = [{ complete: true, intervals: busy }];
export const slots = [
  { time: "09:30–10:00", duration: "30 min" },
  { time: "16:00–16:30", duration: "30 min" },
];
