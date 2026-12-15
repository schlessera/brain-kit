import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  busy,
  day,
  full,
  later,
  link,
  openWater,
  slots,
  structured,
  zone,
} from "../fixtures/calendar.js";
import { CalendarAgenda } from "../src/google/CalendarAgenda.js";
import { CalendarEvent } from "../src/google/CalendarEvent.js";
import { FreeBusy } from "../src/google/FreeBusy.js";

function render(element: ReactElement) {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document.body;
}
const range = "08:00–18:00";

test("structured Calendar surfaces ignore even extra untrusted properties and never render keys", () => {
  const contaminated = { ...full, key: "calendar@ithaca.example" };
  for (const card of [
    <CalendarAgenda
      key="agenda"
      view="structured"
      range="day"
      label={day}
      days={[{ label: day, events: [contaminated] }]}
    />,
    <CalendarEvent key="event" view="structured" event={contaminated} label={day} />,
  ]) {
    const root = render(card);
    expect(root.innerHTML).not.toMatch(/@|Set the bearing|Calypso|Ramla Bay|beach|Great Bear/);
    expect(root.querySelector("button, [data-untrusted-field]")).toBeNull();
    expect(root.textContent).toContain("needs your reply");
    expect(root.textContent).toContain("2 guests");
  }
});

test("cancelled events retain the response and missing counts and empty days stay absent", () => {
  const root = render(
    <CalendarAgenda
      view="structured"
      range="range"
      label={day}
      zone={zone}
      days={[
        { label: day, events: structured },
        { label: "Mon 13 Jul", events: [] },
      ]}
    />,
  );
  const rows = root.querySelectorAll("li");
  expect(rows).toHaveLength(3);
  expect(rows[0]!.textContent).not.toContain("guest");
  expect(rows[2]!.querySelector("s")?.textContent).toContain("21:00");
  expect(rows[2]!.textContent).toContain("Cancelled · you accepted");
  expect(root.textContent).not.toContain("Mon 13 Jul");
  expect(root.textContent.split(zone)).toHaveLength(2);
});

test("an all-day continuation is counted once with no zone or instant", () => {
  const root = render(
    <CalendarAgenda
      range="range"
      view="structured"
      label="12–13 Jul"
      zone={zone}
      days={[
        { label: day, events: [openWater] },
        { label: "Mon 13 Jul", events: [later] },
      ]}
    />,
  );
  expect(root.querySelector("h3")!.textContent).toContain("1 event");
  expect(root.textContent).toContain("day 2 of 17");
  expect(root.textContent).not.toContain("UTC");
  expect(root.querySelectorAll("li")).toHaveLength(2);
});

test("partial empty agendas do not assert an empty day", () => {
  const root = render(
    <CalendarAgenda view="structured" range="day" label={day} days={[]} partial />,
  );
  expect(root.textContent).toContain("Partial results");
  expect(root.textContent).not.toContain("Nothing on");
});

test("Calendar content is inert, marked and bounded without inventing a description total", () => {
  const root = render(
    <CalendarEvent
      view="content"
      label={day}
      event={{
        ...full,
        untrusted: {
          ...full.untrusted,
          title: "Set\u202ethe bearing",
          description: `Read \u202e[directions](${link})`,
          truncated: true,
        },
      }}
    />,
  );
  expect(root.querySelector("[data-untrusted-link]")?.tagName).toBe("BUTTON");
  expect(root.querySelector("a,img")).toBeNull();
  expect(root.innerHTML).not.toContain("\u202e");
  expect(root.querySelector("[data-untrusted-text]")!.textContent).toContain("U+202E");
  expect(root.textContent).toContain("Brain read only part");
  for (const word of ["bearing", "Ogygia", "Calypso", "odysseus@", "directions"]) {
    expect(root.textContent).toContain(word);
    expect(
      [...root.querySelectorAll("[data-untrusted-field],[data-untrusted-text]")].some((n) =>
        n.textContent.includes(word),
      ),
    ).toBe(true);
  }
  expect(root.textContent).not.toContain("Brain read the first");
});

test("incomplete busy groups suppress free gaps, fits and the summary bar even when supplied", () => {
  const root = render(
    <FreeBusy
      kind="busy"
      range={range}
      label={day}
      groups={[
        {
          complete: false,
          intervals: busy,
          proposed: { index: 1, fit: "fits", time: "13:00–14:00", offset: 50, width: 10 },
        },
        { complete: false, intervals: [] },
      ]}
    />,
  );
  expect(root.querySelectorAll("li")).toHaveLength(2);
  expect(root.querySelector("[data-calendar-bar],[data-kind=free]")).toBeNull();
  expect(root.textContent).not.toMatch(/Free all day|fits|13:00/);
  expect(root.textContent).toContain("Calendar 2");
  expect(root.textContent.split("free time unknown")).toHaveLength(3);
});

test("complete busy groups show an ordered proposal and words for overlap without a bar", () => {
  const root = render(
    <FreeBusy
      kind="busy"
      range={range}
      label={day}
      groups={[
        {
          complete: true,
          intervals: busy,
          label: "Primary calendar",
          proposed: {
            index: 2,
            fit: "overlaps",
            conflict: "14:30–16:00",
            time: "14:00–15:00",
            offset: 60,
            width: 10,
          },
        },
        { complete: true, intervals: [] },
      ]}
    />,
  );
  expect(root.querySelector("[data-untrusted-field]")!.textContent).toBe("Primary calendar");
  expect(root.querySelectorAll("li")[2]!.textContent).toContain("overlaps busy 14:30–16:00");
  expect(root.textContent).toContain("Free all day, 08:00–18:00.");
  expect(root.querySelector("[data-calendar-bar]")!.getAttribute("aria-hidden")).toBe("true");
});

test("suggestions never fill gaps, even when no attendees were omitted", () => {
  for (const omittedCount of [null, 2, 0]) {
    const root = render(
      <FreeBusy
        kind="suggestions"
        label={day}
        range={range}
        slots={slots}
        truncated
        omittedCount={omittedCount}
      />,
    );
    expect(root.querySelectorAll("li")).toHaveLength(2);
    expect(root.textContent).not.toMatch(/free|fits|busy/i);
    expect(root.textContent).toContain("Partial results");
    expect(root.textContent.includes("joint availability unknown")).toBe(omittedCount !== 0);
  }
});

test("one unlabelled calendar has a numbered heading", () => {
  const root = render(
    <FreeBusy
      kind="busy"
      label={day}
      range={range}
      groups={[{ complete: true, intervals: busy }]}
    />,
  );
  expect(root.querySelector("h4")?.textContent).toBe("Calendar 1");
});

test("cancelled multi-day events keep their span and continuation position", () => {
  for (const event of [openWater, later]) {
    const root = render(
      <CalendarEvent
        label={day}
        view="structured"
        event={{ ...event, status: "cancelled", response: "accepted" }}
      />,
    );
    expect(root.textContent).toContain(event.duration!);
    expect(root.textContent).toContain("Cancelled");
    expect(root.textContent).toContain("you accepted");
  }
});
