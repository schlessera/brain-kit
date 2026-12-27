/**
 * The host's per-turn network tally (#6570): what the chat's one line per turn
 * shows. The first tests drive `NetworkTurns` over an in-memory store whose
 * failures the test controls; the rest go through a real `WsHost`, its catalog
 * and real connections (`helpers/session-ownership-fixture.ts`).
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import type { NetworkTurnTally, ServerNetworkTurns } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until";
import { NetworkTurns, networkCardEntry } from "../src/ws/network-turns";
import {
  finishedChat,
  ownershipFixture,
  SESSION,
  startChat,
  type Frame,
} from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const turn = (turnId: string, sessionId: string | null = "ithaca") => ({
  turnId,
  sessionId,
  principalId: "odysseus",
});
/** Every write and its follow-up have run. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness() {
  const rows = new Map<string, { tally: NetworkTurnTally; settled: boolean }>();
  const state = { failing: false, unreadable: false, writes: 0 };
  const store = {
    async recordNetworkTurn(_sessionId: string, tally: NetworkTurnTally, done: boolean) {
      state.writes++;
      if (state.failing) return false;
      rows.set(tally.turnId, { tally, settled: done });
      return true;
    },
    readNetworkTurns: () => (state.unreadable ? undefined : [...rows.values()]),
  };
  const sent: ServerNetworkTurns[] = [];
  const open = () => new NetworkTurns(store, (_principalId, frame) => void sent.push(frame));
  const turns = open();
  for (const running of ["t1", "t2"]) turns.begin(running);
  /** What a resume of the session says of each turn. */
  const read = (from = turns) => from.frames("ithaca").flatMap((frame) => frame.turns);
  return { rows, state, sent, turns, open, read };
}

describe("NetworkTurns", () => {
  test("150 connections read 150, and an earlier turn's count does not move", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "once", host: "pylos.example" });
    h.turns.end("t1", "ithaca");
    for (let i = 0; i < 150; i++)
      h.turns.record(turn("t2"), { allowedBy: "session", host: "ithaca.example" });
    expect(h.read(), "while the turn runs").toEqual([
      { turnId: "t1", sites: [{ host: "pylos.example", once: 1 }], exceptions: [] },
      { turnId: "t2", sites: [{ host: "ithaca.example", session: 150 }], exceptions: [] },
    ]);
    const before = h.read();
    h.turns.end("t2", "ithaca");
    await settled();
    expect(h.read(h.open()), "stored, as another process reads it").toEqual(before);
    expect(h.sent.at(-1)!.turns, "the last frame carries the whole tally").toEqual([before[1]!]);
  });

  test("a burst is sent at once and then at most once per interval", () => {
    jest.useFakeTimers();
    const h = harness();
    for (let i = 0; i < 50; i++) h.turns.record(turn("t1"), { allowedBy: "session" });
    expect(h.sent.map((frame) => frame.turns[0]!.unreported)).toEqual([{ session: 1 }]);
    jest.advanceTimersByTime(250);
    expect(h.sent.map((frame) => frame.turns[0]!.unreported)).toEqual([
      { session: 1 },
      { session: 50 },
    ]);
    jest.advanceTimersByTime(5_000);
    expect(h.sent, "a quiet turn sends nothing").toHaveLength(2);
  });

  test("a turn the host lost before its last write reads as a lower bound", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    await settled();
    expect(h.read(), "the running turn's memory is complete").toEqual([
      { turnId: "t1", sites: [{ host: "ithaca.example", session: 1 }], exceptions: [] },
    ]);
    expect(h.read(h.open()), "after a restart nobody knows what followed").toEqual([
      {
        turnId: "t1",
        sites: [{ host: "ithaca.example", session: 1 }],
        exceptions: [],
        incomplete: true,
      },
    ]);
  });

  test("a failed last write is kept in memory, never shown as complete elsewhere, and retried", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    await settled();
    h.state.failing = true;
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    h.turns.end("t1", "ithaca");
    await settled();
    const complete = {
      turnId: "t1",
      sites: [{ host: "ithaca.example", session: 2 }],
      exceptions: [],
    };
    expect(h.read(), "this process still knows").toEqual([complete]);
    expect(h.read(h.open())[0], "the stored row does not claim more than it has").toMatchObject({
      sites: [{ host: "ithaca.example", session: 1 }],
      incomplete: true,
    });
    h.state.failing = false;
    h.turns.record(turn("t2"), { allowedBy: "once", host: "pylos.example" });
    await settled();
    expect(h.read(h.open())[0], "the next working write brings it along").toEqual(complete);
  });

  test("late outcomes that could not be stored are stored once the database works again, though nothing else writes", async () => {
    jest.useFakeTimers();
    // `settled` would wait on a timer this test holds.
    const flushed = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    const h = harness();
    for (const id of ["t1", "t2"]) {
      h.turns.record(turn(id), { allowedBy: "session", host: "ithaca.example" });
      h.turns.end(id, "ithaca");
    }
    await flushed();
    h.state.failing = true;
    h.turns.record(turn("t1"), { outcome: "expired", host: "troy.example" });
    await flushed();
    h.state.unreadable = true;
    h.turns.record(turn("t2"), { outcome: "expired", host: "pylos.example" });
    await flushed();
    const { writes } = h.state;
    jest.advanceTimersByTime(60_000);
    await flushed();
    expect(h.state.writes - writes, "while it still fails, at most one try each time").toBeLessThan(
      3,
    );
    h.state.failing = h.state.unreadable = false;
    jest.advanceTimersByTime(30_000);
    await flushed();
    expect(
      h.read(h.open()).map((tally) => tally.exceptions),
      "a restart now loses neither",
    ).toEqual([
      [{ outcome: "expired", host: "troy.example", count: 1 }],
      [{ outcome: "expired", host: "pylos.example", count: 1 }],
    ]);
    const done = h.state.writes;
    jest.advanceTimersByTime(300_000);
    await flushed();
    expect(h.state.writes, "and nothing is left to try").toBe(done);
  });

  test("a request that settles after its turn joins the stored tally", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    h.turns.end("t1", "ithaca");
    await settled();
    h.turns.record(turn("t1"), { outcome: "expired", host: "troy.example" });
    await settled();
    expect(h.read(h.open())).toEqual([
      {
        turnId: "t1",
        sites: [{ host: "ithaca.example", session: 1 }],
        exceptions: [{ outcome: "expired", host: "troy.example", count: 1 }],
      },
    ]);
  });

  test("a late outcome waits for a stored tally it cannot read, and replaces nothing", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    h.turns.end("t1", "ithaca");
    await settled();
    const sent = h.sent.length;
    h.state.unreadable = true;
    h.turns.record(turn("t1"), { outcome: "expired", host: "troy.example" });
    await settled();
    expect(h.rows.get("t1")!.tally.sites, "the stored count is still there").toEqual([
      { host: "ithaca.example", session: 1 },
    ]);
    expect(h.sent, "nor does a client lose what it shows").toHaveLength(sent);
    expect(h.read(), "nothing known of the turn, or of any other, passes as complete").toEqual([
      { turnId: "", sites: [], exceptions: [], incomplete: true },
      { turnId: "t1", sites: [], exceptions: [], incomplete: true },
    ]);
    h.state.unreadable = false;
    h.turns.record(turn("t2"), { allowedBy: "once", host: "pylos.example" });
    await settled();
    expect(h.read(h.open())[0], "the next working write brings it along").toEqual({
      turnId: "t1",
      sites: [{ host: "ithaca.example", session: 1 }],
      exceptions: [{ outcome: "expired", host: "troy.example", count: 1 }],
    });
  });

  test("any number of late outcomes is held as one tally until the stored one can be read", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    h.turns.end("t1", "ithaca");
    await settled();
    h.state.unreadable = true;
    for (let i = 0; i < 1_000; i++) {
      h.turns.record(turn("t1"), { outcome: "expired", host: "troy.example" });
      h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
      h.turns.record(turn("t1"), { allowedBy: "once" });
    }
    await settled();
    h.state.unreadable = false;
    expect(h.read()).toEqual([
      {
        turnId: "t1",
        sites: [{ host: "ithaca.example", session: 1_001 }],
        unreported: { once: 1_000 },
        exceptions: [{ outcome: "expired", host: "troy.example", count: 1_000 }],
      },
    ]);
  });

  test("counts that cannot be read are not reported as none", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "once" });
    h.turns.end("t1", "ithaca");
    await settled();
    h.state.unreadable = true;
    expect(h.read(h.open()), "after a restart, with the store unreadable").toEqual([
      { turnId: "", sites: [], exceptions: [], incomplete: true },
    ]);
    h.state.unreadable = false;
    expect(h.read(h.open()), "readable again").toEqual([
      { turnId: "t1", sites: [], exceptions: [], unreported: { once: 1 } },
    ]);
  });

  test("a late outcome joins its turn however many turns ended since", async () => {
    const h = harness();
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    h.turns.end("t1", "ithaca");
    await settled();
    for (let i = 0; i < 600; i++) {
      h.turns.begin(`later-${i}`);
      h.turns.end(`later-${i}`, "ithaca");
    }
    h.turns.record(turn("t1"), { outcome: "expired", host: "troy.example" });
    await settled();
    expect(h.rows.get("t1")).toEqual({
      tally: {
        turnId: "t1",
        sites: [{ host: "ithaca.example", session: 1 }],
        exceptions: [{ outcome: "expired", host: "troy.example", count: 1 }],
      },
      settled: true,
    });
  });

  test("what a turn counted before its chat had a session reaches the session at once", async () => {
    const h = harness();
    h.turns.record(turn("t1", null), { allowedBy: "once", host: "pylos.example" });
    expect(h.read()).toEqual([]);
    h.turns.bindSession("t1", "ithaca");
    const counted = [{ turnId: "t1", sites: [{ host: "pylos.example", once: 1 }], exceptions: [] }];
    expect(
      h.sent.flatMap((frame) => frame.turns),
      "to connected clients",
    ).toEqual(counted);
    expect(h.read(), "and to one that resumes now").toEqual(counted);
    await settled();
    expect(h.rows.get("t1")?.settled, "stored while the turn runs").toBe(false);
  });

  test("a chat without a session yet is counted once it has one", async () => {
    const h = harness();
    h.turns.record(turn("t1", null), { allowedBy: "once", host: "pylos.example" });
    expect(h.sent).toEqual([]);
    h.turns.end("t1", "ithaca");
    await settled();
    expect(h.read(h.open())).toEqual([
      { turnId: "t1", sites: [{ host: "pylos.example", once: 1 }], exceptions: [] },
    ]);
  });

  test("a deleted chat leaves nothing in memory", () => {
    const h = harness();
    h.state.failing = true;
    h.turns.record(turn("t1"), { allowedBy: "session", host: "ithaca.example" });
    h.turns.forget("ithaca");
    expect(h.read()).toEqual([]);
  });

  test("a long chat's tallies go out in bounded frames, none dropped", () => {
    const h = harness();
    const sites = Array.from({ length: 200 }, (_, i) => ({
      host: `${"isle-".repeat(40)}${i}.example`,
      session: 1,
    }));
    for (let i = 0; i < 30; i++)
      h.rows.set(`t${i}`, { tally: { turnId: `t${i}`, sites, exceptions: [] }, settled: true });
    const frames = h.turns.frames("ithaca");
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames)
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(512_000);
    expect(frames.flatMap((frame) => frame.turns.map((t) => t.turnId))).toEqual([...h.rows.keys()]);
  });

  test("a card's outcome counts by what it was", () => {
    const network = { host: "troy.example" };
    expect(networkCardEntry({ outcome: "granted", networkScope: "origin", network })).toEqual({
      allowedBy: "origin",
      host: "troy.example",
    });
    expect(networkCardEntry({ outcome: "granted", network })).toMatchObject({
      allowedBy: "unscoped",
    });
    expect(
      networkCardEntry({ outcome: "granted", network: { ...network, rule: true } }),
    ).toMatchObject({ allowedBy: "rule" });
    expect(networkCardEntry({ outcome: "denied", network })).toMatchObject({ outcome: "denied" });
    expect(
      networkCardEntry({ outcome: "expired", expiryCause: "operation_cancelled", network }),
    ).toMatchObject({ outcome: "withdrawn" });
    expect(
      networkCardEntry({ outcome: "expired", expiryCause: "turn_ended", network }),
    ).toMatchObject({ outcome: "expired" });
  });
});

describe("network tallies through the host", () => {
  const hello = { type: "client_hello", protocolRev: 5 };
  const capable = { ...hello, capabilities: { toolResolution: true, networkTurns: true } };
  const resumed = (frames: Frame[]) =>
    frames.some((x) => (x.type === "error" || x.type === "status") && x.sessionId === SESSION);
  const tallies = (frames: Frame[]) =>
    (frames as unknown as ServerNetworkTurns[])
      .filter((frame) => frame.type === "network_turns")
      .flatMap((frame) => frame.turns);

  test("a resume brings every connection back, counted once, to the chat's account alone", async () => {
    const f = await ownershipFixture(cleanups);
    const ship = await f.device(f.ship);
    expect(ship.of("server_hello")[0]!.capabilities).toMatchObject({ networkTurns: true });
    ship.send(capable);
    await ship.flush();
    // Everyone listens while the turn runs, so a frame sent too widely reaches someone here.
    const old = await f.device(f.home);
    const penelope = await f.device(f.penelope);
    const mentor = await f.device(f.mentor);
    for (const device of [penelope, mentor]) {
      device.send(capable);
      await device.flush();
    }
    await startChat(f, ship, "Set sail");
    const running = f.host.coordinator.bySession.get(SESSION)!;
    const connect = (host: string) =>
      f.host.standingGrantReceipt(running, {
        connectionId: crypto.randomUUID(),
        host,
        scope: "session",
        reason: "Allowed by your session grant",
      });
    for (let i = 0; i < 3; i++) connect("ithaca.example");
    expect(ship.of("tool_resolution").map((frame) => frame.host)).toEqual(
      Array(3).fill("ithaca.example"),
    );
    const turnId = running.turnId;
    const midTurn = await ship.answer({ type: "session_resume", sessionId: SESSION }, resumed, "a");
    expect(tallies(midTurn).at(-1), "counted live, then read again").toEqual({
      turnId,
      sites: [{ host: "ithaca.example", session: 3 }],
      exceptions: [],
    });
    await f.host.catalog.settled?.();
    expect(
      f.db.query("SELECT turn_id, settled FROM session_network_turns").all(),
      "a restart now would not read a running turn's count as complete",
    ).toEqual([{ turn_id: turnId, settled: 0 }]);
    connect("pylos.example");
    f.finishers[0]!();
    await until(() => !f.host.coordinator.bySession.has(SESSION), "the turn to end");
    await f.host.catalog.settled?.();
    expect(
      f.db.query("SELECT turn_id, settled FROM session_network_turns").all(),
      "the turn's end stores its last count as complete",
    ).toEqual([{ turn_id: turnId, settled: 1 }]);
    const complete = {
      turnId,
      sites: [
        { host: "ithaca.example", session: 3 },
        { host: "pylos.example", session: 1 },
      ],
      exceptions: [],
    };

    expect(tallies(ship.frames).length, "the turn's own account heard of it live").toBeGreaterThan(
      0,
    );
    for (const other of [old, penelope, mentor]) expect(tallies(other.frames)).toEqual([]);
    const home = await f.device(f.home);
    home.send(capable);
    const resume = (device: typeof ship) =>
      device.answer({ type: "session_resume", sessionId: SESSION }, resumed, "the resume");
    expect(tallies(await resume(ship)), "the device that counted live").toEqual([complete]);
    expect(tallies(await resume(home)), "a device that was away").toEqual([complete]);
    expect(tallies(await resume(old)), "a client that never asked").toEqual([]);
    for (const other of [penelope, mentor]) {
      await resume(other);
      expect(tallies(other.frames), "another account, live or resumed").toEqual([]);
    }
  });

  test("a stored tally that no longer parses costs its own turn, not the chat's others", async () => {
    const f = await ownershipFixture(cleanups);
    const ship = await f.device(f.ship);
    ship.send(capable);
    await finishedChat(f, ship, "Set sail");
    await f.host.catalog.settled?.();
    const store = f.db.query(
      "INSERT INTO session_network_turns (session_id, turn_id, tally, settled) VALUES (?, ?, ?, 1)",
    );
    const sound = {
      turnId: "sound",
      sites: [{ host: "ithaca.example", session: 2 }],
      exceptions: [],
    };
    store.run(SESSION, "torn", '{"turnId":"torn","sites":[{"ho');
    store.run(SESSION, "alien", '{"turnId":"alien","sites":7}');
    store.run(SESSION, "mislabelled", JSON.stringify({ ...sound, turnId: "sound" }));
    store.run(SESSION, "sound", JSON.stringify(sound));
    const frames = await ship.answer(
      { type: "session_resume", sessionId: SESSION },
      resumed,
      "the resume",
    );
    expect(tallies(frames), "a count that cannot be read is not passed off as none").toEqual([
      { turnId: "torn", sites: [], exceptions: [], incomplete: true },
      { turnId: "alien", sites: [], exceptions: [], incomplete: true },
      { ...sound, turnId: "mislabelled" },
      sound,
    ]);
  });

  test("a closed host stores what still ends, and tries nothing again", async () => {
    const f = await ownershipFixture(cleanups);
    const turns = f.host.networkTurns!;
    const catalog = f.host.catalog as { recordNetworkTurn: unknown };
    let writes = 0;
    catalog.recordNetworkTurn = async () => (writes++, false);
    jest.useFakeTimers();
    const flushed = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    turns.record(turn("before"), { allowedBy: "session" });
    await flushed();
    expect(writes, "the write fails, and is due again in 30 s").toBe(1);
    void f.host.close();
    turns.record(turn("after"), { allowedBy: "session" });
    await flushed();
    expect(writes, "a turn that ends during shutdown gets its write").toBe(2);
    jest.advanceTimersByTime(300_000);
    await flushed();
    expect(writes, "nothing is due any more").toBe(2);
  });

  test("a turn without network use stores and sends nothing", async () => {
    const f = await ownershipFixture(cleanups);
    const ship = await f.device(f.ship);
    ship.send(capable);
    await finishedChat(f, ship, "Set sail");
    await ship.answer({ type: "session_resume", sessionId: SESSION }, resumed, "the resume");
    expect(ship.of("network_turns")).toEqual([]);
    expect(f.db.query("SELECT * FROM session_network_turns").all()).toEqual([]);
  });
});
