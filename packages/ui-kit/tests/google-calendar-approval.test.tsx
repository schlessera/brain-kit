import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import {
  cancel,
  create,
  event,
  exchange,
  guest,
  invitation,
  other,
  owner,
  respond,
  update,
} from "../fixtures/calendar-approval.js";
import {
  GoogleCalendarApprovalCard,
  type GoogleCalendarApprovalCardProps,
} from "../src/google/GoogleCalendarApprovalCard.js";

function render(card: GoogleCalendarApprovalCardProps) {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(
    <GoogleCalendarApprovalCard {...card} onAllow={() => {}} onDeny={() => {}} />,
  );
  return document.body;
}
test("every Calendar write asks once, names the account and separates guests from email", () => {
  for (const card of [
    create,
    invitation,
    update,
    exchange,
    cancel,
    respond,
    { ...cancel, compensation: true },
    { ...update, compensation: true },
  ]) {
    for (const tainted of [false, true]) {
      const body = render({ ...card, tainted });
      const actions = body.querySelectorAll("[data-kit-approval-actions] [role=button]");
      expect(actions.length).toBe(2);
      expect(actions[0]!.textContent).toContain("irreversible");
      expect(body.querySelector("[data-kit-approval-always]")).toBeNull();
      expect(body.textContent).not.toMatch(/always allow|for this chat|only you/i);
      expect(!!body.querySelector("[data-google-taint-banner]")).toBe(tainted);
      expect(body.textContent).toContain(owner);
      expect(body.textContent).toContain("Primary calendar");
      const audience = body.querySelector("[data-calendar-audience]")!;
      expect(audience.textContent, "CALENDAR_SHARED_UNKNOWN").toContain(
        "Calendar sharing can’t be verified.",
      );
      expect(audience.nextElementSibling?.textContent, "CALENDAR_EMAIL_LINE").toBe(
        {
          none: "No one is emailed.",
          all: "Google emails all attendees.",
          external_only: "Google emails external attendees only.",
        }[card.notification],
      );
      expect(!!body.querySelector("[data-calendar-scope]")).toBe(
        card.operation !== "calendar.event.create",
      );
    }
  }
});
test("Calendar counts only resulting guests and identifies all removals, including the last", () => {
  const card = render(exchange);
  expect(
    card.querySelector("[data-calendar-audience]")?.textContent,
    "CALENDAR_GUEST_COUNT",
  ).toContain("1 guest can see");
  expect(card.querySelector("[data-change=added]")?.parentElement?.textContent).toContain(other);
  expect(
    card.querySelector("[data-change=removed]")?.parentElement?.textContent,
    "CALENDAR_REMOVED_GUEST",
  ).toContain(guest);
  const empty = render({ ...exchange, guests: [{ address: guest, change: "removed" }] });
  expect(empty.textContent).toContain("No guests will remain.");
  expect(empty.textContent).toContain(guest);
  expect(render({ ...cancel, guests: invitation.guests }).textContent).toContain(
    "2 guests will see the cancellation.",
  );
  const silent = render({ ...invitation, notification: "none", guests: [{ address: guest }] });
  expect(silent.textContent).toContain("Add to 1 calendar");
  expect(silent.textContent).not.toContain("1 calendars");
  expect(silent.textContent).toContain("No one is emailed.");
  expect(silent.textContent).not.toContain("Guests in Ithaca");
});
test("Calendar changes show exact fields with Was and Now, and collapse only the unchanged ones", () => {
  const card = render({
    ...update,
    after: {
      ...update.after,
      location: "",
      description: "A  bearing\nfrom the bay",
      visibility: "public",
    },
  });
  const rows = Array.from(card.querySelectorAll("[data-calendar-change]"));
  expect(rows.map((row) => row.getAttribute("data-calendar-change"))).toEqual([
    "When",
    "Where",
    "Description",
    "Visibility",
  ]);
  expect(
    rows.map((row) => Array.from(row.querySelectorAll("dd"), (v) => v.textContent)),
    "CALENDAR_FIELD_DIFF",
  ).toEqual([
    ["Was" + event.when, "Now" + update.after.when],
    ["Was" + event.location, "NowEmpty"],
    [
      "Was" + event.description,
      "NowA  bearing‹U+000A› hidden character: control character from the bay",
    ],
    ["Wasdefault", "Nowpublic"],
  ]);
  expect(card.querySelector("details")?.hasAttribute("open")).toBe(false);
  expect(card.querySelector("details")?.textContent).toContain(event.title);
});
test("Calendar RSVP shows the organizer and the complete old and new replies as inert text", () => {
  const comment = "Sail\u202e now <b>west</b> " + "x".repeat(900);
  const card = render({
    ...respond,
    response: "declined",
    previousResponse: "tentative",
    previousComment: "At dawn",
    comment,
  });
  expect(card.textContent).toContain(guest);
  expect(card.querySelector("[data-calendar-change=Response]")?.textContent).toBe(
    "ResponseWasMaybeNowDeclined",
  );
  expect(
    card.querySelector("[data-calendar-change=Comment]")?.textContent,
    "CALENDAR_RSVP_OLD",
  ).toContain("WasAt dawn");
  expect(card.textContent).toContain("‹U+202E›");
  expect(card.textContent).toContain("<b>west</b> " + "x".repeat(900));
  expect(card.querySelector("b,a,img")).toBeNull();
});
test("Calendar compensation clearly requests a separate change with the exact removal or restoration", () => {
  for (const card of [cancel, update]) {
    const body = render({ ...card, compensation: true });
    expect(
      body.querySelector("[data-calendar-compensation]")?.textContent ?? "",
      "CALENDAR_SEPARATE_APPROVAL",
    ).toContain("separate approval");
    expect(body.textContent).toContain("cannot retract");
    expect(body.textContent).toContain(event.title);
    expect(body.querySelector("[data-kit-approval-actions]")?.textContent).toContain(
      card === cancel ? "Remove event" : "Restore details",
    );
    expect(body.querySelector("[data-kit-approval-always]")).toBeNull();
    expect(render(card).querySelector("[data-calendar-compensation]")).toBeNull();
  }
});
test("Calendar approval reveals controls in display labels, event text and guest details", () => {
  const hidden = "Ithaca\u200bcrew";
  const card = render({
    ...invitation,
    calendar: hidden,
    guests: [{ address: hidden }],
    guestTimes: [hidden],
    after: { ...event, title: hidden, description: hidden, location: hidden },
  });
  expect(card.textContent, "CALENDAR_VISIBLE_INVISIBLES").not.toContain("\u200b");
  expect(card.textContent?.match(/‹U\+200B›/g)).toHaveLength(6);
  expect(card.querySelectorAll("[data-untrusted-field] [data-hidden-char]").length).toBe(6);
});
test("Calendar RSVP summary identifies the organizer, replying account and visible comment", () => {
  const body = render({ ...respond, response: "declined", comment: "At dawn\u200b." });
  const line = body.querySelector("[data-calendar-audience]")!.textContent;
  for (const part of [guest, owner, "Declined", "At dawn", "‹U+200B›"])
    expect(line, "CALENDAR_REPLY_SUMMARY").toContain(part);
});
test("Calendar invitation cues agree when adding a first guest to a new or existing event", () => {
  for (const notification of ["none", "all", "external_only"] as const) {
    const first = render({
      ...update,
      after: event,
      notification,
      guests: [{ address: guest, change: "added" }],
    });
    const fresh = render({ ...invitation, notification, guests: [{ address: guest }] });
    const action = "[data-kit-approval-actions] [role=button]";
    expect(first.querySelector(action)?.textContent, "CALENDAR_FIRST_GUEST").toBe(
      fresh.querySelector(action)?.textContent,
    );
  }
});
test("Calendar approval distinguishes a trailing carriage return from the current value", () => {
  const body = render({
    ...update,
    after: { ...event, location: event.location + "\r", description: event.description + "\r" },
  });
  expect(body.querySelectorAll('[data-hidden-char="‹U+000D›"]').length, "CALENDAR_RETURN").toBe(2);
  const reply = render({ ...respond, previousComment: "At dawn", comment: "At dawn\r" });
  expect(reply.querySelector("[data-calendar-audience]")?.textContent).toContain("‹U+000D›");
  expect(reply.querySelector("[data-calendar-change=Comment]")?.textContent).toContain("‹U+000D›");
});
test("Calendar link previews preserve Markdown block boundaries after a fenced block", () => {
  const description = [
    "```",
    "East",
    "```",
    "",
    "[Directions](https://ithaca.example/bearings)",
  ].join("\n");
  const body = render({ ...create, after: { ...event, description } });
  expect(
    body.querySelector("[data-untrusted-link]")?.textContent ?? "",
    "CALENDAR_MULTILINE_LINK",
  ).toContain("Directions");
  expect(body.querySelectorAll("[data-hidden-char]").length).toBe(4);
  expect(body.querySelector("a")).toBeNull();
});
test("Calendar link previews distinguish proposed prose from existing event text", () => {
  const description = "[Directions](https://ithaca.example/bearings)";
  const before = { ...event, description };
  const after = { ...event, description: description + "." };
  for (const card of [
    { ...create, after },
    { ...update, before, after },
    { ...respond, previousComment: description, comment: after.description },
  ]) {
    const previews = render(card).querySelectorAll(".bk-gca-links");
    expect(previews[previews.length - 1]?.textContent, "CALENDAR_DRAFT").toContain(
      "Brain's draft · not sent",
    );
    if (card.operation !== "calendar.event.create")
      expect(previews[0]?.textContent).toContain("Written on Google Calendar");
  }
  expect(render({ ...cancel, before }).textContent).not.toContain("Brain's draft");
});
test("Calendar names preserve spacing and isolate control characters in the approval header", () => {
  const body = render({ ...create, calendar: "Ithaca  crew\r" });
  const label = body.querySelector(
    "[data-kit-approval-card] > :first-child bdi[data-untrusted-field]",
  );
  expect(label?.textContent ?? "", "CALENDAR_LABEL").toContain("Ithaca  crew‹U+000D›");
});
test("Calendar link previews classify original destinations and mark only displayed text", () => {
  const description =
    "[Bearings](https://ithaca.example/bear\u200bings) and [W\u200batch](https://ithaca.example/watch)";
  const body = render({ ...create, after: { ...event, description } });
  const preview = body.querySelector(".bk-gca-links")!;
  expect(preview.querySelectorAll("[data-untrusted-link]").length, "CALENDAR_ORIGINAL_LINK").toBe(
    1,
  );
  expect(preview.querySelector('[data-untrusted-link-reason="removed"]')).toBeTruthy();
  expect(preview.querySelector("[data-untrusted-link]")?.textContent).toContain("W‹U+200B›atch");
  expect(preview.textContent).not.toContain("\u200b");
});
test("Calendar keeps the source of a retained RSVP comment and a restored description", () => {
  const description = "[Bearings](https://ithaca.example/bearings)";
  for (const card of [
    { ...respond, previousComment: description, comment: description },
    { ...update, compensation: true, after: { ...event, description } },
  ]) {
    const now = render(card).querySelector(".bk-gca-change dd:last-of-type .bk-gca-links");
    expect(now?.textContent, "CALENDAR_ORIGINAL_SOURCE").toContain("Written on Google Calendar");
    expect(now?.textContent).not.toContain("Brain's draft");
  }
});
