import { day, zone } from "./calendar.js";

export const owner = "odysseus@ithaca.example";
export const guest = "penelope@ithaca.example";
export const other = "telemachus@ithaca.example";
export const event = {
  title: "Check the bearing by the Great Bear",
  when: day + " 2026 · 11:00–11:30 · " + zone,
  location: "Ramla Bay",
  description: "Keep the Great Bear on the left hand.",
  visibility: "default",
} as const;
export const create = {
  operation: "calendar.event.create",
  account: owner,
  calendar: "Primary calendar",
  tainted: false,
  notification: "none",
  guests: [],
  after: event,
} as const;
export const invitation = {
  ...create,
  guests: [{ address: guest }, { address: other }],
  ownerAttending: true,
  notification: "all",
} as const;
export const update = {
  ...create,
  operation: "calendar.event.update",
  scope: "instance",
  before: event,
  after: {
    ...event,
    when: day + " 2026 · 12:00–12:30 · " + zone,
    location: "The cave",
  },
} as const;
export const exchange = {
  ...update,
  ownerAttending: true,
  notification: "external_only",
  guests: [{ address: other, change: "added" }, { address: guest, change: "removed" }],
} as const;
export const cancel = {
  operation: "calendar.event.delete",
  account: owner,
  calendar: "Primary calendar",
  scope: "instance",
  guests: [],
  notification: "none",
  tainted: false,
  before: event,
} as const;
export const respond = {
  ...cancel,
  operation: "calendar.event.respond",
  organizer: guest,
  guests: [{ address: guest }, { address: other }],
  ownerAttending: true,
  previousResponse: "needsAction",
  previousComment: null,
  response: "accepted",
} as const;
