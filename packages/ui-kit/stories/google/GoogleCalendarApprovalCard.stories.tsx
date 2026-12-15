import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";
import { stage } from "../_stage.js";
import { desktop, narrow } from "./_gmail.js";
import { GoogleCalendarApprovalCard } from "../../src/google/GoogleCalendarApprovalCard.js";
import {
  cancel,
  create,
  event,
  exchange,
  guest,
  invitation,
  respond,
  update,
} from "../../fixtures/calendar-approval.js";
import { link } from "../../fixtures/calendar.js";

const meta = preview.meta({
  title: "Calendar/GoogleCalendarApprovalCard",
  component: GoogleCalendarApprovalCard,
  decorators: [stage],
  args: { onAllow: fn(), onDeny: fn() },
});
export const Create = meta.story({ ...desktop, args: create });
export const CreateTainted = meta.story({ ...desktop, args: { ...create, tainted: true } });
export const CreateAllDay = meta.story({
  ...desktop,
  args: {
    ...create,
    calendar: "Voyage",
    after: { ...event, when: "Sun 12 Jul 2026 · All day", visibility: "private" },
  },
});
export const Invite = meta.story({ ...desktop, args: invitation });
export const LongAddress = meta.story({
  ...desktop,
  args: {
    ...invitation,
    guests: [{ address: "penelope+the-assembly-and-the-loom-at-the-palace@ithaca.example" }],
  },
});
export const InviteWithoutEmail = meta.story({
  ...desktop,
  args: { ...invitation, notification: "none" },
});
export const GuestTime = meta.story({
  ...desktop,
  args: { ...invitation, guestTimes: ["Guests in Ithaca · Sun 12 Jul 2026 · 12:00–12:30 (UTC+3)"] },
});
export const Update = meta.story({ ...desktop, args: update });
export const UpdateTainted = meta.story({ ...desktop, args: { ...update, tainted: true } });
export const UpdateGuests = meta.story({ ...desktop, args: exchange });
export const FirstGuest = meta.story({
  ...desktop,
  args: { ...update, after: event, guests: [{ address: guest, change: "added" }] },
});
export const LastGuestRemoved = meta.story({
  ...desktop,
  args: {
    ...update,
    after: event,
    ownerListed: true,
    guests: [{ address: guest, change: "removed" }],
  },
});
export const PublicAndCleared = meta.story({
  ...desktop,
  args: { ...update, after: { ...event, visibility: "public", description: "", location: "" } },
});
export const UnchangedExpanded = meta.story({
  ...desktop,
  args: update,
  play: async ({ canvasElement, userEvent }) => {
    await userEvent.click(canvasElement.querySelector("summary")!);
    await expect(canvasElement.querySelector("details")).toHaveAttribute("open");
  },
});
export const Delete = meta.story({ ...desktop, args: cancel });
export const CancelWithEmail = meta.story({
  ...desktop,
  args: { ...cancel, guests: invitation.guests, ownerListed: true, notification: "all" },
});
export const CancelWithoutEmail = meta.story({
  ...desktop,
  args: { ...cancel, guests: invitation.guests, ownerListed: true },
});
export const Accept = meta.story({ ...desktop, args: respond });
export const Decline = meta.story({
  ...desktop,
  args: {
    ...respond,
    response: "declined",
    comment: "The raft sails at seven.",
    previousResponse: "accepted",
    previousComment: "I will be there.",
    notification: "all",
  },
});
export const Tentative = meta.story({
  ...desktop,
  args: { ...respond, response: "tentative", notification: "external_only", tainted: true },
});
export const RemoveCreated = meta.story({ ...desktop, args: { ...cancel, compensation: true } });
export const RestoreEdited = meta.story({
  ...desktop,
  args: { ...update, before: update.after, after: event, compensation: true },
});
export const HiddenCharacters = meta.story({
  ...desktop,
  args: {
    ...invitation,
    after: {
      ...event,
      title: "Check the\u202ebearing",
      location: "Ramla\u200b Bay\r",
      description: "Keep\u2066 watch.",
    },
    guests: [{ address: "penelope\u200b@ithaca.example" }],
  },
});
export const LinkInDescription = meta.story({
  ...desktop,
  args: {
    ...create,
    after: { ...event, description: `Read the [sailing directions](${link}) before casting off.` },
  },
  play: async ({ canvasElement, userEvent, args }) => {
    await expect(canvasElement.querySelector("a")).toBeNull();
    await userEvent.click(canvasElement.querySelector("summary")!);
    await userEvent.click(canvasElement.querySelector<HTMLElement>("[data-untrusted-link]")!);
    await expect(document.querySelector("[data-untrusted-gate-address]")).toHaveTextContent(link);
    await expect(document.querySelector("[data-untrusted-gate]")).toHaveTextContent(
      "in this draft",
    );
    await userEvent.keyboard("{Escape}");
    await expect(args.onAllow).not.toHaveBeenCalled();
    await expect(args.onDeny).not.toHaveBeenCalled();
  },
});
export const InviteNarrow = Invite.extend({ ...narrow });
export const UpdateGuestsNarrow = UpdateGuests.extend({ ...narrow });
export const DeclineNarrow = Decline.extend({ ...narrow });
export const RestoreEditedNarrow = RestoreEdited.extend({ ...narrow });
