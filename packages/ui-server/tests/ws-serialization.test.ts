import { expect, spyOn, test } from "bun:test";
import { createUiDb } from "../src/db/client";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { everyRun } from "./helpers/activity-viewer";
import { sendSessionHistory } from "../src/ws/history";
import { ClientSet } from "../src/ws/clients";

function peer() {
  const frames: string[] = [];
  return { frames, send: (s: string) => frames.push(s) };
}

function encodings(work: () => void) {
  const spy = spyOn(JSON, "stringify");
  try {
    work();
    return spy.mock.calls.map(([value]) => value);
  } finally {
    spy.mockRestore();
  }
}

test("a live activity change is encoded once per permitted payload, only after matching", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    stream = createActivityStream(store);
  try {
    const [ship, home, other, legacy, absent] = [peer(), peer(), peer(), peer(), peer()] as const;
    for (const ws of [other, legacy, absent, ship, home]) {
      stream.handleSubscribe(
        ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        ws !== legacy,
        ws === other ? { principalId: "penelope", sees: () => false } : everyRun("odysseus"),
      );
      ws.frames.length = 0;
    }
    stream.dropConnection(absent);
    const start = (id: string) =>
      store.startSpan({
        spanId: id,
        runId: id,
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        principalId: "odysseus",
      });
    const count = () =>
      encodings(() => stream.pump()).filter((v) => v?.type === "activity_delta").length;
    start("compute:ithaca");
    expect(count()).toBe(1);
    expect(ship.frames).toHaveLength(1);
    expect(home.frames).toEqual(ship.frames);
    for (const ws of [other, legacy, absent]) expect(ws.frames).toHaveLength(0);
    stream.dropConnection(ship);
    stream.dropConnection(home);
    start("compute:ogygia");
    expect(count()).toBe(0);
  } finally {
    stream.close();
    db.close();
  }
});

test("broadcast serializes once after audience and capability checks", () => {
  const set = new ClientSet();
  const a = peer(),
    b = peer(),
    c = peer();
  for (const p of [a, b, c]) set.add(p, "odysseus");
  const frame = { type: "text_delta" as const, text: "Ithaca" };
  const encode = () =>
    encodings(() =>
      set.broadcast(frame, "odysseus", { requiredCapability: "dialogueTools" }),
    ).filter((v) => v === frame);
  expect(encode()).toHaveLength(0);
  for (const p of [a, b]) set.setCapabilities(p, { dialogueTools: true });
  expect(encode()).toHaveLength(1);
  expect(a.frames).toEqual([JSON.stringify(frame)]);
  expect(b.frames).toEqual(a.frames);
  expect(c.frames).toEqual([]);
});

test("history measures each message and envelope once, retaining exact escaped bytes and metadata", () => {
  const ws = peer();
  const message = { role: "user" as const, content: '"π$&'.repeat(65_000), toolCalls: [] };
  const source = structuredClone(message);
  const stateRoom = { usedBytes: 3, allowanceBytes: 8, observedAt: 1 };
  const contextSize = { promptTokens: 22, baselineTokens: 11, observedAt: 1 };
  const calls = encodings(() =>
    sendSessionHistory(ws, 'ithaca"messages":[]', [message, message], stateRoom, contextSize),
  );
  expect(calls.filter((v) => v === message)).toHaveLength(2);
  expect(calls.filter((v) => v?.type === "session_history")).toHaveLength(2);
  expect(ws.frames).toHaveLength(2);
  for (const [i, json] of ws.frames.entries()) {
    const parsed = JSON.parse(json);
    expect(json).toBe(
      JSON.stringify({
        type: "session_history",
        sessionId: 'ithaca"messages":[]',
        messages: [message],
        ...(i
          ? { append: true }
          : { stateRoom, contextSize: { ...contextSize, ageMs: parsed.contextSize.ageMs } }),
      }),
    );
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(512_000);
    expect(Buffer.byteLength(JSON.stringify(parsed.messages))).toBeLessThanOrEqual(400_000);
  }
  expect(message).toEqual(source);
  const empty = peer();
  expect(
    encodings(() => sendSessionHistory(empty, "ithaca", [], stateRoom)).filter(
      (v) => v?.type === "session_history",
    ),
  ).toHaveLength(1);
  expect(JSON.parse(empty.frames[0]!)).toMatchObject({ stateRoom, messages: [] });
  const large = peer();
  sendSessionHistory(large, "x".repeat(200_000), [message], stateRoom);
  expect(Buffer.byteLength(large.frames[0]!)).toBeLessThanOrEqual(512_000);
  expect(JSON.parse(large.frames[0]!).messages[0].content).toContain("elided");
});

test("the final measured replication string is byte exact through shrink passes", async () => {
  const { shrinkAndSerialize, shrinkForReplication } = await import("../src/ws/shrink");
  for (const size of [1, 499, 5000, 1000000]) {
    const message = { type: "text_delta", text: "π".repeat(size) };
    const { value, json, bytes } = shrinkAndSerialize(message, 1029);
    expect(json).toBe(JSON.stringify(shrinkForReplication(message, 1029)));
    expect(json).toBe(JSON.stringify(value));
    expect(bytes).toBe(Buffer.byteLength(json));
  }
});

for (const sizes of [[399_998], [399_999], [400_000], [199_998, 199_999], [199_999, 199_999]]) {
  test(`history counts delimiters at the exact 400000-byte batch limit for ${sizes.join("+")}`, () => {
    const ws = peer();
    const messages = sizes.map((size) => {
      const row = { role: "user" as const, content: 'π"', toolCalls: [] };
      row.content += "x".repeat(size - Buffer.byteLength(JSON.stringify(row)));
      return row;
    });
    const before = structuredClone(messages);
    sendSessionHistory(ws, "ithaca", messages, { usedBytes: 2, allowanceBytes: 7, observedAt: 1 });
    const batches = ws.frames.map((frame) => JSON.parse(frame).messages);
    for (const batch of batches)
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(400_000);
    expect(batches).toHaveLength(sizes.length === 2 && sizes[0] === 199_999 ? 2 : 1);
    if (sizes[0]! <= 399_998) expect(batches.flat()).toEqual(before);
    else expect(batches[0][0].content).toContain("elided");
    expect(messages).toEqual(before);
  });
}

test("resumed network tallies include both brackets in the same history budget", async () => {
  const { NetworkTurns } = await import("../src/ws/network-turns");
  const rows = Array.from({ length: 1_000 }, (_, i) => {
    const tally = { turnId: String(i), sites: [], exceptions: [] };
    tally.turnId += "x".repeat(399 - JSON.stringify(tally).length);
    return { tally, settled: true };
  });
  const network = new NetworkTurns(
    { readNetworkTurns: () => rows, recordNetworkTurn: async () => true },
    () => {},
  );
  const frames = network.frames("ithaca");
  expect(frames.map((frame) => frame.turns.length)).toEqual([999, 1]);
  expect(frames.flatMap((frame) => frame.turns)).toEqual(rows.map((row) => row.tally));
});
