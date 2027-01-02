/**
 * What Settings says about the connection (#1718): the headline never goes
 * past the rows, and the event list keeps its gaps. Times are 2026-07-12 UTC.
 */
import { describe, expect, test } from "bun:test";

import { connectionMetrics } from "../src/lib/connection-metrics.js";
import {
  connectionSummary,
  connectionTimeline,
  utcTime,
  windowCopy,
} from "../src/lib/connection-summary.js";
import { createConnectionLog } from "../src/stores/connection-log.js";

type Log = ReturnType<typeof createConnectionLog>;
type Step = [string, (log: Log) => void];
const at = (time: string) => Date.parse(`2026-07-12T${time}Z`);

/** Play steps into a real log that began at 09:00:00, and read it at `until`. */
function play(steps: Step[], until = "12:00:00") {
  let now = at("09:00:00");
  const log = createConnectionLog({
    clock: { now: () => now, mono: () => now - at("08:00:00") },
    page: { hidden: false, online: true },
  });
  for (const [time, step] of steps) {
    now = at(time);
    step(log);
  }
  const snapshot = log.store.getState();
  const metrics = connectionMetrics(snapshot, at(until) - at("08:00:00"));
  return {
    snapshot,
    metrics,
    summary: connectionSummary(snapshot, metrics),
    events: connectionTimeline(snapshot).map(({ at, gap, text }) =>
      gap
        ? `gap ${utcTime(at, now)}–${gap.until === null ? "now" : utcTime(gap.until, now)}${gap.frozen ? " frozen" : ""}`
        : `${utcTime(at, now)} ${text}`,
    ),
  };
}
const connecting = (log: Log) => log.transport("connecting");
const open = (log: Log) => log.transport("connected");
const ready = (log: Log) => log.session("ready");
const resync = (log: Log) => log.session("resync");
const lost = (log: Log) => log.closed({ code: 1006, opened: true });
const failed = (log: Log) => log.closed({ code: 1006, opened: false });
const reachable = (log: Log) => log.host("connected");
const unreachable = (log: Log) => log.host("unreachable");
const hide = (log: Log) => log.visibility(true);
const show = (log: Log) => log.visibility(false);

/** Connected and in sync since 09:00:03. */
const settled: Step[] = [
  ["09:00:00", connecting],
  ["09:00:01", reachable],
  ["09:00:02", open],
  ["09:00:02", resync],
  ["09:00:03", ready],
];
const rowsInSync = {
  network: "says online",
  host: "reachable",
  live: "open",
  session: "in sync",
};

describe("the headline and its rows", () => {
  const states: Array<[string, Step[], object]> = [
    [
      "connected",
      settled,
      { headline: "Connected · session in sync", tone: "teal", action: null, rows: rowsInSync },
    ],
    [
      "offline",
      [
        ...settled,
        ["10:00:00", (log) => log.network(false)],
        ["10:00:01", lost],
        ["10:00:02", unreachable],
      ],
      {
        headline: "This device is offline",
        action: "retry",
        rows: {
          network: "says offline",
          host: "unreachable",
          live: "closed · code 1006",
          session: "not observed",
        },
      },
    ],
    [
      "host reachable, socket not opening",
      [
        ...settled,
        ["10:00:00", lost],
        ["10:00:01", failed],
        ["10:00:03", failed],
        ["10:00:07", failed],
        ["10:00:08", reachable],
        ["10:00:09", connecting],
      ],
      {
        headline: "The host answers, but the live connection doesn't open",
        action: "retry",
        rows: {
          ...rowsInSync,
          live: "connecting (attempt 4) · last close 1006",
          session: "not observed",
        },
      },
    ],
    [
      "resynchronising",
      [...settled, ["10:00:00", lost], ["10:01:00", open], ["10:01:00", resync]],
      {
        headline: "Reconnected · catching up on the session",
        action: null,
        rows: { ...rowsInSync, session: "resynchronising…" },
      },
    ],
    [
      "recovered",
      [
        ...settled,
        ["10:00:00", lost],
        ["10:01:00", open],
        ["10:01:00", resync],
        ["10:02:14", ready],
      ],
      {
        headline: "Connected · session in sync · back after 2m 14s",
        action: null,
        rows: rowsInSync,
      },
    ],
    [
      "sign-in needed",
      [...settled, ["10:00:00", lost], ["10:00:01", (log) => log.host("unauthorized")]],
      {
        headline: "Sign-in needed on this device",
        action: "sign-in",
        rows: {
          ...rowsInSync,
          host: "sign-in needed (401)",
          live: "closed · code 1006",
          session: "not observed",
        },
      },
    ],
    [
      "refused",
      [...settled, ["10:00:00", lost], ["10:00:01", (log) => log.host("forbidden")]],
      {
        headline: "The host refused this device's network",
        action: null,
        help: "Ask whoever runs the host whether this network is allowed.",
        rows: {
          ...rowsInSync,
          host: "refused (403)",
          live: "closed · code 1006",
          session: "not observed",
        },
      },
    ],
    [
      "at capacity",
      [
        ...settled,
        ["10:00:00", lost],
        ["10:00:01", open],
        ["10:00:01", (log) => log.closed({ code: 4008, opened: true })],
      ],
      {
        headline: "The host is at its connection limit",
        action: "retry",
        rows: { ...rowsInSync, live: "closed · host at capacity (4008)", session: "not observed" },
      },
    ],
    [
      "unknown",
      [...settled, ["10:00:00", lost], ["10:00:01", unreachable]],
      {
        headline: "Disconnected · cause not known",
        action: "retry",
        rows: {
          ...rowsInSync,
          host: "unreachable",
          live: "closed · code 1006",
          session: "not observed",
        },
      },
    ],
  ];
  for (const [name, steps, expected] of states)
    test(name, () => expect(play(steps).summary).toMatchObject(expected));

  test("an open socket alone is not connected", () => {
    expect(
      play([
        ["09:00:01", reachable],
        ["09:00:02", open],
      ]).summary.headline,
    ).toBe("Live connection open · session state not reported");
    // In sync, but nothing says how the host's HTTP side is doing.
    expect(
      play([
        ["09:00:02", open],
        ["09:00:03", ready],
      ]).summary,
    ).toMatchObject({
      headline: "Live connection open · session in sync",
      tone: "neutral",
      rows: { host: "not observed" },
    });
  });

  test("a socket kept through the background is not vouched for until it answers", () => {
    const away: Step[] = [...settled, ["10:00:00", hide], ["10:05:00", show]];
    expect(play(away).summary).toMatchObject({
      headline: "Live connection open · not confirmed since this tab came back",
      rows: { live: "open · not confirmed since this tab came back" },
    });
    expect(play([...away, ["10:05:01", (log) => log.alive("pong")]]).summary.headline).toBe(
      "Connected · session in sync",
    );
  });

  test("a host answer older than the loss does not say the host answers now", () => {
    const steps: Step[] = [...settled, ["10:00:00", lost], ["10:00:01", failed]];
    expect(play(steps).summary.headline).toBe("Disconnected · cause not known");
  });

  test("a host that answers after the browser said offline outranks that hint", () => {
    const offline: Step[] = [
      ...settled,
      ["10:00:00", (log) => log.network(false)],
      ["10:00:01", lost],
    ];
    expect(play(offline).summary.headline).toBe("This device is offline");
    expect(play([...offline, ["10:00:02", failed], ["10:00:03", reachable]]).summary).toMatchObject(
      {
        headline: "The host answers, but the live connection doesn't open",
        rows: { network: "says offline", host: "reachable" },
      },
    );
  });

  const alternate = (log: Log) => {
    // Two codes in turn, so the errors are not merged into one entry.
    for (let i = 0; i < 230; i++) log.error(i % 2 ? "PARSE_ERROR" : "SESSION_BUSY");
  };
  const fail = (log: Log) => {
    for (let i = 0; i < 230; i++) failed(log);
  };
  const offline = (log: Log) => log.network(false);
  const UNPROVEN = "Live connection open · not confirmed since this tab came back";
  const ANSWERS = "The host answers, but the live connection doesn't open";
  const kept: Array<[string, string, Step[], (log: Log) => void]> = [
    [
      "an unproven socket",
      UNPROVEN,
      [...settled, ["10:00:00", hide], ["10:05:00", show]],
      alternate,
    ],
    [
      "a socket opened in the background",
      UNPROVEN,
      [...settled, ["10:00:00", hide], ["10:01:00", lost], ["10:01:10", open], ["10:05:00", show]],
      alternate,
    ],
    [
      "an unproven socket after a freeze",
      UNPROVEN,
      [
        ...settled,
        ["10:00:00", (log) => log.lifecycle(true)],
        ["10:05:00", (log) => log.lifecycle(false)],
      ],
      alternate,
    ],
    [
      "an offline device",
      "This device is offline",
      [...settled, ["10:00:00", offline], ["10:00:01", lost], ["10:00:02", failed]],
      fail,
    ],
    [
      "an offline device the host answered since",
      ANSWERS,
      [
        ...settled,
        ["10:00:00", offline],
        ["10:00:01", lost],
        ["10:00:02", failed],
        ["10:00:03", reachable],
      ],
      fail,
    ],
    [
      "a host that answered before the loss",
      "Disconnected · cause not known",
      [...settled, ["10:00:00", lost], ["10:00:01", failed]],
      fail,
    ],
    [
      "a host that answers while no socket ever opened",
      ANSWERS,
      [
        ["09:00:01", reachable],
        ["09:00:02", failed],
      ],
      fail,
    ],
  ];
  for (const [state, headline, steps, flood] of kept)
    for (const [how, forget] of [
      ["Clear", (log: Log) => log.clear()],
      ["a full ring", flood],
    ] as const)
      test(`${state} reads the same after ${how}`, () => {
        const before = play(steps).summary;
        expect(before.headline).toBe(headline);
        const { summary, snapshot } = play([...steps, ["11:00:00", forget]]);
        expect(snapshot.events.some(({ at: time }) => time < at("11:00:00"))).toBe(false);
        expect([summary.headline, summary.tone]).toEqual([before.headline, before.tone]);
        const attempts = (rows: object) => JSON.stringify(rows).replace(/attempt \d+/, "attempt n");
        expect(attempts(summary.rows)).toBe(attempts(before.rows));
      });

  test("a message or pong still settles an unproven socket after Clear", () => {
    const steps: Step[] = [
      ...settled,
      ["10:00:00", hide],
      ["10:05:00", show],
      ["10:05:01", (log) => log.clear()],
      ["10:05:02", (log) => log.alive("pong")],
    ];
    expect(play(steps).summary.headline).toBe("Connected · session in sync");
  });

  test("before the first open nothing is called disconnected", () => {
    expect(play([]).summary).toMatchObject({
      headline: "Live connection not started",
      rows: { host: "not observed", live: "not observed" },
    });
    expect(play([["09:00:00", connecting]]).summary).toMatchObject({
      headline: "Opening the live connection",
      rows: { live: "connecting" },
    });
  });
});

describe("the event list and the window", () => {
  test("a loss found on the return keeps its gap and claims no length for the socket", () => {
    expect(
      play([
        ...settled,
        ["10:40:00", hide],
        ["10:46:05", show],
        ["10:46:05", lost],
        ["10:46:40", open],
        ["10:46:40", resync],
        ["10:47:18", ready],
      ]).events.slice(0, 6),
    ).toEqual([
      "10:47:18 session ready",
      "10:46:40 session resynchronising",
      "10:46:40 socket open",
      "10:46:05 socket closed · 1006 · noticed on resume",
      "gap 10:40:00–10:46:05",
      "09:00:03 session ready",
    ]);
  });

  test("events in the background keep their places, and freezing within it adds no gap", () => {
    expect(
      play([
        ["09:10:00", open],
        ["10:38:00", lost],
        ["10:39:00", hide],
        ["10:39:30", (log) => log.lifecycle(true)],
        ["10:41:30", open],
        ["10:42:00", (log) => log.lifecycle(false)],
        ["10:44:00", show],
        ["11:00:00", (log) => log.lifecycle(true)],
      ]).events,
    ).toEqual([
      "gap 11:00:00–now frozen",
      "10:41:30 socket open",
      "gap 10:39:00–10:44:00",
      "10:38:00 socket closed · 1006 · was open 1h 28m",
      "09:10:00 socket open",
    ]);
  });

  test("dropped events are said, and the figures name where they start", () => {
    const flood = Array.from({ length: 230 }, (_, i): Step => [
      `10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`,
      failed,
    ]);
    const { snapshot, metrics } = play(flood);
    expect(windowCopy(snapshot, metrics, at("12:00:00"))).toEqual([
      "This tab · since 09:00 UTC (3h 00m)",
      "resets on reload",
      "older events dropped · 200 kept · figures since 10:00:29 UTC",
    ]);
  });

  test("a time on another day carries its date", () => {
    expect(utcTime(at("23:59:58"), at("23:59:59"))).toBe("23:59:58");
    expect(utcTime(at("23:59:58"), at("23:59:59") + 60_000)).toBe("07-12 23:59:58");
  });
});
