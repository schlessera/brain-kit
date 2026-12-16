import type {
  CalendarApprovalFields,
  GoogleCalendarApprovalCardProps,
} from "@schlessera/brain-ui-kit";
import {
  parseGoogleAllowListEntry,
  type GoogleCalendarApproval,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { calendarApprovalTime } from "./renderers/calendar-mapping.js";

// Compare the same bare addresses as the host. Preserve the actual spelling
// for display, including local part case.
function key(address: string) {
  const parsed = parseGoogleAllowListEntry(address);
  return parsed.ok && parsed.entry.kind === "address" ? parsed.entry.address : address;
}

function fields(
  event: NonNullable<GoogleCalendarApproval["payload"]["before"]>,
): CalendarApprovalFields {
  const { start, end, ...rest } = event;
  return { ...rest, when: calendarApprovalTime(start, end) };
}

export function googleCalendarApprovalProps({
  operation,
  payload: p,
  tainted,
}: GoogleCalendarApproval): GoogleCalendarApprovalCardProps {
  const owner = key(p.account);
  const deleting = operation === "calendar.event.delete";
  const audience = deleting && !p.compensation ? p.previousAttendees! : p.attendees;
  const before = new Set(p.previousAttendees?.map(key));
  const after = new Set(p.attendees.map(key));
  const guests: GoogleCalendarApprovalCardProps["guests"][number][] = [];
  for (const address of audience) {
    if (key(address) === owner) continue;
    guests.push(
      operation === "calendar.event.update" && !before.has(key(address))
        ? { address, change: "added" }
        : { address },
    );
  }
  if (operation === "calendar.event.update")
    for (const address of p.previousAttendees ?? []) {
      if (key(address) !== owner && !after.has(key(address)))
        guests.push({ address, change: "removed" });
    }
  // Event titles and times can coincide. Quote both identifiers so even
  // a separator inside an ID stays part of that ID in the kit's literal field.
  const calendar =
    p.calendar === "primary" ? "Primary calendar" : "Calendar ID " + JSON.stringify(p.calendar);
  const common = {
    tainted,
    account: p.account,
    calendar: p.eventId === null ? calendar : calendar + " · Event ID " + JSON.stringify(p.eventId),
    notification: p.notification,
    ownerListed: audience.some((address) => key(address) === owner),
    guests,
  };
  // The strict schema ties before/after, scope and reply fields to the operation.
  if (operation === "calendar.event.create")
    return { ...common, operation, after: fields(p.after!) };
  const existing = { ...common, scope: p.scope!, before: fields(p.before!) };
  switch (operation) {
    case "calendar.event.update":
      return { ...existing, operation, after: fields(p.after!), compensation: p.compensation };
    case "calendar.event.delete":
      return { ...existing, operation, compensation: p.compensation };
    case "calendar.event.respond":
      return {
        ...existing,
        operation,
        organizer: p.organizer!,
        response: p.response!,
        previousResponse: p.previousResponse ?? null,
        previousComment: p.previousComment ?? null,
        comment: p.comment,
      };
  }
}
