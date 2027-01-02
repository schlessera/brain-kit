/**
 * Downtime and recovery from the connection log (#577, D1 and D2): observed,
 * background and span stay separate, and nothing unknown reads as measured.
 * Times are 2026-07-12 UTC; the monotonic clock runs apart from them.
 */
import { describe, expect, test } from "bun:test";

import {
  connectionMetrics,
  formatSpan,
  outageCopy,
  totalsCopy,
} from "../src/lib/connection-metrics.js";
import { CONNECTION_LOG_LIMIT, createConnectionLog } from "../src/stores/connection-log.js";

type Log = ReturnType<typeof createConnectionLog>;
const DAY = Date.parse("2026-07-12T00:00:00Z");
const ms = (time: string) => Date.parse(`2026-07-12T${time}Z`) - DAY;
const utc = (at: number) => new Date(at).toISOString().slice(11, 19);

/** Play `[time, step]` pairs into a real log that opened at 09:00:00. */
function play(steps: [string, (log: Log) => void][], until: string) {
  let now = ms("09:00:00");
  const log = createConnectionLog({
    clock: { now: () => DAY + now, mono: () => now + 777 },
    page: { hidden: false, online: true },
  });
  for (const [time, step] of steps) {
    now = ms(time);
    step(log);
  }
  now = ms(until);
  return {
    log,
    metrics: () => connectionMetrics(log.store.getState(), now + 777),
    at: (time: string) => (now = ms(time)),
  };
}
const open = (log: Log) => log.transport("connected");
const lost = (log: Log) => log.closed({ code: 1006, opened: true });
const failed = (log: Log) => log.closed({ code: 1006, opened: false });
const hide = (log: Log) => log.visibility(true);
const show = (log: Log) => log.visibility(false);
const resync = (log: Log) => log.session("resync");
const ready = (log: Log) => log.session("ready");

describe("the design's worked examples", () => {
  test("A: a loss in view, hidden in the middle, ready after the return", () => {
    const { metrics } = play(
      [
        ["09:57:00", open],
        ["10:38:00", lost],
        ["10:40:00", hide],
        ["10:46:05", show],
        ["10:47:10", open],
        ["10:47:10", resync],
        ["10:47:48", ready],
      ],
      "11:00:00",
    );
    const { outages, ...totals } = metrics();
    expect(outageCopy(outages[0]!, utc)).toEqual([
      "down 3m 05s observed · 6m 05s in background",
      "span 9m 10s",
      "recovery 9m 48s · 6m 05s in background",
    ]);
    expect(totals).toMatchObject({ disconnects: 1, unseenLosses: 0, unobserved: 365_000 });
    expect(totalsCopy(metrics()).recovery).toBe(
      "recovery last 9m 48s (6m 05s in background) · longest 9m 48s (6m 05s in background)",
    );
  });

  test("B: a loss found on the return has no span, and its recovery is a lower bound", () => {
    const { metrics } = play(
      [
        ["10:00:00", open],
        ["10:40:00", hide],
        ["10:46:05", show],
        ["10:46:05", lost],
        ["10:46:40", open],
        ["10:46:40", resync],
        ["10:47:18", ready],
      ],
      "11:00:00",
    );
    expect(outageCopy(metrics().outages[0]!, utc)).toEqual([
      "lost while in background (10:40:00–10:46:05)",
      "down 35s observed",
      "span unknown",
      "recovery ≥ 1m 13s · from resume; loss time not observed",
    ]);
    expect(totalsCopy(metrics())).toEqual({
      counts: "1 disconnect · 0 failed attempts",
      down: "down 35s observed · 1 loss not observed",
      recovery: "recovery last ≥ 1m 13s · longest ≥ 1m 13s",
    });
  });

  test("C: ready while still hidden is not a measured recovery", () => {
    const { metrics } = play(
      [
        ["10:00:00", open],
        ["10:38:00", lost],
        ["10:39:00", hide],
        ["10:41:30", open],
        ["10:41:30", resync],
        ["10:41:50", ready],
        ["10:44:00", show],
      ],
      "11:00:00",
    );
    expect(outageCopy(metrics().outages[0]!, utc)).toEqual([
      "down 1m 00s observed · 2m 30s in background",
      "span 3m 30s",
      "recovery not measured · finished in background",
    ]);
    expect(metrics().longestRecovery).toBeNull();
  });
});

describe("background time", () => {
  for (const [name, away, back] of [
    ["hidden", hide, show],
    ["frozen", (log: Log) => log.lifecycle(true), (log: Log) => log.lifecycle(false)],
  ] as const)
    test(`${name} time without a loss is unobserved, not downtime`, () => {
      const { metrics } = play(
        [
          ["10:00:00", open],
          ["10:10:00", away],
          ["10:16:00", back],
        ],
        "10:20:00",
      );
      expect(metrics()).toMatchObject({
        unobserved: 360_000,
        observed: 0,
        background: 0,
        disconnects: 0,
        outages: [],
      });
    });

  test("hidden and frozen together count once", () => {
    const { metrics } = play(
      [
        ["10:00:00", hide],
        ["10:01:00", (log) => log.lifecycle(true)],
        ["10:02:00", (log) => log.lifecycle(false)],
        ["10:03:00", show],
      ],
      "10:05:00",
    );
    expect(metrics().unobserved).toBe(180_000);
  });

  test("a loss logged in the background counts from there, and its recovery from the return", () => {
    const { metrics } = play(
      [
        ["10:00:00", open],
        ["10:40:00", hide],
        ["10:42:00", lost],
        ["10:46:00", show],
        ["10:47:00", open],
        ["10:47:00", resync],
        ["10:47:30", ready],
      ],
      "11:00:00",
    );
    expect(outageCopy(metrics().outages[0]!, utc)).toEqual([
      "lost while in background (10:40:00–10:42:00)",
      "down 1m 00s observed · 4m 00s in background",
      "span unknown",
      "recovery ≥ 1m 30s · from resume; loss time not observed",
    ]);
  });

  test("a loss found well after the return does not claim it happened in the background", () => {
    const { metrics } = play(
      [
        ["10:00:00", open],
        ["10:40:00", hide],
        ["10:46:00", show],
        ["10:46:20", lost],
      ],
      "10:47:00",
    );
    expect(outageCopy(metrics().outages[0]!, utc)).toEqual([
      "lost between 10:40:00 and 10:46:20",
      "down 40s observed",
      "span unknown",
      "recovery not finished",
    ]);
  });
});

describe("recovery needs readiness", () => {
  test("an open socket with no readiness report measures nothing", () => {
    const { log, metrics, at } = play(
      [
        ["10:00:00", open],
        ["10:01:00", lost],
        ["10:01:10", open],
      ],
      "11:00:00",
    );
    log.host("connected");
    expect(totalsCopy(metrics()).recovery).toBe(
      "recovery not measured (session readiness not reported)",
    );
    expect(metrics().outages[0]).toMatchObject({ span: 10_000, recovery: { state: "unreported" } });
    at("11:01:00");
    log.session("resync", true);
    log.session("ready");
    expect(metrics().outages[0]!.recovery).toEqual({ state: "interrupted" });
  });

  test("readiness with no open socket ends nothing", () => {
    const { metrics } = play(
      [
        ["10:00:00", open],
        ["10:01:00", lost],
        ["10:01:05", ready],
      ],
      "10:02:00",
    );
    expect(metrics().outages[0]!.recovery).toEqual({ state: "pending" });
  });

  test("two losses before one readiness both run to it", () => {
    const { metrics } = play(
      [
        ["10:00:00", open],
        ["10:01:00", lost],
        ["10:01:10", failed],
        ["10:01:30", open],
        ["10:01:30", resync],
        ["10:01:40", lost],
        ["10:01:50", open],
        ["10:02:00", ready],
      ],
      "10:05:00",
    );
    expect(metrics()).toMatchObject({
      disconnects: 2,
      failedAttempts: 1,
      observed: 40_000,
      lastRecovery: { ms: 20_000 },
      longestRecovery: { ms: 60_000 },
    });
  });

  test("a connection this page closed ends the outage without a recovery", () => {
    const { metrics } = play(
      [
        ["10:00:00", open],
        ["10:01:00", lost],
        ["10:01:30", (log) => log.ended()],
      ],
      "11:00:00",
    );
    expect(metrics().outages[0]).toMatchObject({
      observed: 30_000,
      span: null,
      recovery: { state: "interrupted" },
    });
  });
});

describe("the window", () => {
  test("Clear in an outage starts over, with the loss before the window", () => {
    const { log, metrics, at } = play(
      [
        ["10:00:00", open],
        ["10:01:00", lost],
      ],
      "10:02:00",
    );
    log.clear();
    at("10:02:30");
    open(log);
    resync(log);
    at("10:02:40");
    ready(log);
    expect(metrics()).toMatchObject({ windowMs: 40_000, disconnects: 0, observed: 30_000 });
    expect(outageCopy(metrics().outages[0]!, utc)).toEqual([
      "lost before the kept events",
      "down 30s observed",
      "span unknown",
      "recovery ≥ 40s · from the start of the kept events; loss time not observed",
    ]);
  });

  test("dropped events shorten the covered part; the dropped loss is not counted or guessed", () => {
    const { log, metrics, at } = play(
      [
        ["10:00:00", open],
        ["10:01:00", lost],
      ],
      "10:02:00",
    );
    for (let i = 0; i < CONNECTION_LOG_LIMIT; i++) log.network(i % 2 === 1);
    at("10:03:00");
    expect(log.store.getState().dropped).toBe(2);
    expect(metrics()).toMatchObject({
      windowMs: ms("10:03:00") - ms("09:00:00"),
      coveredMs: 120_000,
      disconnects: 0,
      // From the last dropped event, the loss itself, and no earlier.
      observed: 120_000,
      outages: [{ noticedAt: null, span: null }],
    });
  });

  test("spans read in whole seconds and never round up", () => {
    expect([0, 999, 38_999, 60_000, 588_000, 3_599_999, 8_046_000].map(formatSpan)).toEqual([
      "0s",
      "0s",
      "38s",
      "1m 00s",
      "9m 48s",
      "59m 59s",
      "2h 14m",
    ]);
  });
});
