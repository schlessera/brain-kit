import type { GoogleCalendarApproval } from "@schlessera/brain-ui-sdk/tool-contracts";

export const owner = "odysseus@ithaca.example";
export const guest = "penelope@ithaca.example";
export const other = "telemachus@ithaca.example";
const event = {
  title: "Check the bearing by the Great Bear",
  description: "Keep the Great Bear on the left.",
  location: "Ramla Bay",
  start: "2026-07-12T11:00:00+02:00",
  end: "2026-07-12T11:30:00+02:00",
  visibility: "default" as const,
};

export function calendarApproval(
  action: "create" | "update" | "delete" | "respond",
): GoogleCalendarApproval {
  const create = action === "create",
    remove = action === "delete",
    reply = action === "respond";
  return {
    operation: `calendar.event.${action}`,
    effect: "irreversible",
    tainted: true,
    entities: [],
    offers: { allow_always: false, allow_for_session: false },
    payload: {
      account: owner,
      calendar: "primary",
      eventId: create ? null : "raft",
      compensation: false,
      scope: create ? null : "instance",
      notification: "all",
      privacy: "unverified",
      previousAttendees: create ? [] : [owner, guest],
      attendees: remove ? [] : [owner, action === "update" ? other : guest],
      before: create ? null : event,
      after: remove ? null : action === "update" ? { ...event, location: "The cave" } : event,
      snapshot: create ? null : "a".repeat(64),
      ...(reply
        ? ({
            organizer: guest,
            previousResponse: "tentative",
            previousComment: "At dawn.",
            response: "declined",
            comment: "The raft sails at seven.",
          } as const)
        : {}),
    },
  };
}
