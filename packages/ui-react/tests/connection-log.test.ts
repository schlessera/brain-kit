/**
 * The bounded connection log (#577): what it keeps, what it refuses to keep,
 * and when a loss time counts as seen. The real-browser wiring is proved in
 * `connection-diagnostics-runtime.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { CONNECTION_LOG_LIMIT, createConnectionLog } from "../src/stores/connection-log.js";
import { connectionLogOf } from "../src/ws-client/connection-log.js";

const START = Date.parse("2026-07-12T10:00:00Z");
const roots: BrainUiRoot[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.dispose();
});

function logAt() {
  let elapsed = 0;
  const log = createConnectionLog({
    clock: { now: () => START + elapsed, mono: () => 5_000 + elapsed },
    page: { hidden: false, online: true },
  });
  return {
    log,
    wait: (seconds: number) => {
      elapsed += seconds * 1000;
    },
    /** The events without their bookkeeping. */
    seen: () =>
      log.store.getState().events.map((event) => {
        const seen: Record<string, unknown> = { ...event };
        for (const key of ["seq", "at", "mono"]) delete seen[key];
        return seen;
      }),
  };
}

describe("socket evidence", () => {
  test("a failed attempt and a lost socket stay different, with their codes, after the next open", () => {
    const { log, seen } = logAt();
    log.transport("connecting");
    log.closed({ code: 1006, opened: false });
    log.transport("disconnected");
    log.transport("connecting");
    log.transport("connected");
    log.closed({ code: 1012, opened: true });
    log.transport("disconnected");
    log.transport("connecting");
    log.transport("connected");
    expect(seen()).toEqual([
      { type: "failed", code: 1006 },
      { type: "open" },
      { type: "closed", code: 1012 },
      { type: "open" },
    ]);
    expect(log.store.getState().live).toMatchObject({ failures: 0, lastClose: null, down: false });
  });

  test("a socket replaced without a close event is logged as closed with no code", () => {
    const { log, seen } = logAt();
    log.transport("connected");
    log.transport("connecting");
    expect(seen()).toEqual([{ type: "open" }, { type: "closed", code: null }]);
    expect(log.store.getState().live).toMatchObject({ transport: "connecting", down: true });
  });

  test("a connection this page closes is not a disconnect", () => {
    const { log, seen } = logAt();
    log.transport("connected");
    log.ended();
    log.ended();
    expect(seen()).toEqual([{ type: "open" }, { type: "ended" }]);
    expect(log.store.getState().live).toMatchObject({ transport: "idle", down: false });
  });
});

describe("loss time after a hidden or frozen interval", () => {
  for (const background of ["hidden", "frozen"] as const) {
    const leave = (log: ReturnType<typeof logAt>["log"], away: boolean) =>
      background === "hidden" ? log.visibility(away) : log.lifecycle(away);

    // Both a close at once and one far later: only evidence settles it, never time.
    for (const later of [0, 3600])
      test(`${background}: a close ${later} s after the return, before any evidence, has no known loss time`, () => {
        const { log, wait, seen } = logAt();
        log.transport("connected");
        wait(60);
        leave(log, true);
        wait(365);
        leave(log, false);
        wait(later);
        log.closed({ code: 1006, opened: true });
        expect(seen().at(-1)).toEqual({
          type: "closed",
          code: 1006,
          unseen: { from: START + 60_000, resumedAt: START + 425_000 },
        });
      });

    for (const via of ["message", "pong"] as const)
      test(`${background}: after a ${via} on return, a later close has a known time`, () => {
        const { log, wait, seen } = logAt();
        log.transport("connected");
        leave(log, true);
        wait(10);
        log.alive(via);
        expect(seen()).toHaveLength(2);
        leave(log, false);
        wait(1);
        log.alive(via);
        log.alive(via);
        wait(1);
        log.closed({ code: 1006, opened: true });
        expect(seen().slice(2)).toEqual([
          expect.objectContaining({ type: background === "hidden" ? "visibility" : "lifecycle" }),
          { type: "alive", via },
          { type: "closed", code: 1006 },
        ]);
      });
  }

  test("a second absence without evidence keeps the first one's start", () => {
    const { log, wait, seen } = logAt();
    log.transport("connected");
    log.visibility(true);
    wait(10);
    log.visibility(false);
    wait(10);
    log.visibility(true);
    wait(10);
    log.closed({ code: 1006, opened: true });
    expect(seen().at(-1)).toEqual({
      type: "closed",
      code: 1006,
      unseen: { from: START, resumedAt: null },
    });
  });

  test("a socket that opens in the foreground starts out proven", () => {
    const { log, seen } = logAt();
    log.transport("connected");
    log.visibility(true);
    log.closed({ code: 1006, opened: true });
    log.visibility(false);
    log.transport("connecting");
    log.transport("connected");
    log.closed({ code: 1006, opened: true });
    expect(seen().at(-1)).toEqual({ type: "closed", code: 1006 });
  });
});

describe("bounds", () => {
  test("the ring keeps the newest 200, says what it dropped and keeps the state before them", () => {
    const { log, wait } = logAt();
    log.transport("connected");
    log.closed({ code: 1006, opened: true });
    for (let i = 0; i < CONNECTION_LOG_LIMIT; i++) {
      wait(1);
      log.network(i % 2 === 1);
    }
    const state = log.store.getState();
    expect(state.events).toHaveLength(200);
    expect(state.dropped).toBe(2);
    expect(state.events[0]!.seq).toBe(3);
    expect(state.base).toMatchObject({ transport: "closed", down: true, online: true });
    expect(state.since.at).toBe(START);
    expect(state.coveredFrom.at).toBe(START);
    wait(1);
    log.network(false);
    expect(log.store.getState().events).toHaveLength(200);
    expect(log.store.getState().coveredFrom.at).toBe(START + 1000);
  });

  test("Clear starts a new window from what is true now", () => {
    const { log, wait } = logAt();
    log.transport("connected");
    log.host("connected");
    wait(30);
    log.clear();
    expect(log.store.getState()).toMatchObject({
      events: [],
      dropped: 0,
      cleared: true,
      since: { at: START + 30_000 },
      base: { transport: "open" },
      host: { status: "connected", at: START },
    });
  });

  test("a repeated probe answer refreshes its time without a new event", () => {
    const { log, wait, seen } = logAt();
    log.host("connected");
    wait(15);
    log.host("connected");
    expect(seen()).toEqual([{ type: "host", status: "connected" }]);
    expect(log.store.getState().host).toEqual({ status: "connected", at: START + 15_000 });
    log.host("unreachable");
    expect(seen()).toHaveLength(2);
  });

  test("a burst of one error takes one entry", () => {
    const { log, seen } = logAt();
    log.transport("connected");
    for (let i = 0; i < 500; i++) log.error("PARSE_ERROR");
    expect(seen()).toEqual([{ type: "open" }, { type: "error", code: "PARSE_ERROR", count: 500 }]);
  });
});

describe("a root's log", () => {
  test("keeps an error's known code, and neither its message nor an unknown code", () => {
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://ithaca-harbour.example" },
    });
    roots.push(root);
    const connection = root.stores.connection.getState();
    connection.reportError("PARSE_ERROR", "Penelope at /home/odysseus/letters.md");
    connection.reportError("https://ithaca-harbour.example/?key=trident", "Bearer trident");
    const text = JSON.stringify(connectionLogOf(root).store.getState());
    expect(connectionLogOf(root).store.getState().events).toMatchObject([
      { type: "error", code: "PARSE_ERROR" },
      { type: "error", code: "OTHER" },
    ]);
    for (const secret of ["Penelope", "odysseus", "ithaca", "trident", "https"])
      expect(text).not.toContain(secret);
  });

  test("a disposed root logs nothing more, and another root has its own log", () => {
    const root = createBrainUiRoot({ storage: null, config: { backendUrl: "https://a.example" } });
    const other = createBrainUiRoot({ storage: null, config: { backendUrl: "https://a.example" } });
    roots.push(other);
    root.stores.connection.getState().reportError("PARSE_ERROR", "");
    root.dispose();
    root.stores.connection.getState().reportError("SESSION_BUSY", "");
    expect(connectionLogOf(root).store.getState().events).toHaveLength(1);
    expect(connectionLogOf(other).store.getState().events).toEqual([]);
  });
});
