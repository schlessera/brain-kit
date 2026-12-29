import { expect, spyOn, test } from "bun:test";
import type { ClientSessionResume, ServerSessionHistory } from "@schlessera/brain-ui-sdk/protocol";
import { createUiDb } from "../src/db/client";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { everyRun } from "./helpers/activity-viewer";
import { sendSessionHistory } from "../src/ws/history";
import { ClientSet } from "../src/ws/clients";
import { computeCoverage, TURN_BUDGET_COVERAGE } from "../src/brain/budget-coverage";
import type {
  ServerTurnJournal,
  ServerUsage,
  TurnBudgetReceipt,
} from "@schlessera/brain-ui-sdk/protocol";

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

test("paged history reuses measured rows for the page and both suffix checks", () => {
  const request = {
    type: "session_resume",
    sessionId: "ithaca",
    pageId: "voyage",
    limit: 100,
  } as const;
  const rows = Array.from({ length: 321 }, (_, i) => ({
    role: "user" as const,
    content: "Ithaca " + i + '\u03c0"$&'.repeat(870),
    toolCalls: [],
  }));
  const all = new Set<unknown>(rows);
  const counts: number[] = [];
  const original = structuredClone(rows);
  let page: ClientSessionResume = request;
  let joined: ServerSessionHistory["messages"] = [];
  for (const [id, start] of [221, 121, 21, 0].entries()) {
    const ws = peer();
    const calls = encodings(() =>
      sendSessionHistory(ws, "ithaca", rows, undefined, undefined, page, "odysseus"),
    );
    counts.push(calls.filter((v) => all.has(v)).length);
    expect(calls.filter((v) => v?.type === "session_history")).toHaveLength(ws.frames.length);
    const parts: ServerSessionHistory[] = ws.frames.map((s) => JSON.parse(s));
    expect(parts[0]).toMatchObject({ startIndex: start, mode: id === 0 ? "replace" : "prepend" });
    expect(parts.length).toBe(start ? 2 : 1);
    expect(ws.frames.every((s) => Buffer.byteLength(s) <= 512_000)).toBe(true);
    expect(parts.every((p) => Buffer.byteLength(JSON.stringify(p.messages)) <= 400_000)).toBe(true);
    joined = [...parts.flatMap((p) => p.messages), ...joined];
    expect(joined).toEqual(original.slice(start));
    page = {
      ...request,
      pageId: "voyage-" + id,
      beforeIndex: start,
      rangeDigest: parts[0]!.rangeDigest,
    };
  }
  expect(rows).toEqual(original);
  expect(counts).toEqual([100, 200, 300, 321]);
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

for (const key of ["x".repeat(410_000), "x".repeat(525_000), 'π"'.repeat(140_000)]) {
  test(`an oversized ${Buffer.byteLength(JSON.stringify(key))}-byte input key cannot break replay limits`, async () => {
    const { parseServerMessage } = await import("@schlessera/brain-ui-sdk/schemas");
    const ws = peer();
    const row = {
      role: "assistant" as const,
      content: "Ithaca",
      toolCalls: [
        {
          id: "ship",
          name: "Read",
          input: { nested: [{ [key]: true }] },
          output: JSON.stringify({ title: "Odysseus".repeat(100) }),
        },
      ],
    };
    const source = JSON.stringify(row);
    sendSessionHistory(ws, "ithaca", [row], { usedBytes: 2, allowanceBytes: 7, observedAt: 1 });
    expect(ws.frames).toHaveLength(1);
    const frame = ws.frames[0]!;
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(512_000);
    const { messages } = JSON.parse(frame);
    expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThanOrEqual(400_000);
    expect(parseServerMessage(frame).ok).toBe(true);
    expect(messages[0].toolCalls).toEqual([
      { id: "ship", name: "Read", input: {}, outputCut: true },
    ]);
    expect(JSON.stringify(row)).toBe(source);
  });
}

test("unrepresentable identifiers fail locally without sending or corrupting identities", async () => {
  const { sendTo } = await import("../src/ws/clients");
  const ws = peer();
  const id = "x".repeat(410_000);
  const row = {
    role: "assistant" as const,
    content: "",
    toolCalls: [{ id, name: "Read", input: {} }],
  };
  expect(() => sendSessionHistory(ws, "ithaca", [row])).toThrow(RangeError);
  const sessionId = "π".repeat(260_000);
  expect(() => sendSessionHistory(ws, sessionId, [])).toThrow(RangeError);
  const frame = { type: "session_info" as const, sessionId, isNew: false };
  expect(() => sendTo(ws, frame)).toThrow(RangeError);
  const clients = new ClientSet();
  clients.add(ws, "odysseus");
  clients.add({ send: ws.send, raw: { send: ws.send } }, "odysseus");
  const errors: unknown[] = [];
  clients.broadcast(frame, "odysseus", { onSendError: (error) => errors.push(error) });
  expect(errors).toHaveLength(2);
  expect(errors.every((error) => error instanceof RangeError)).toBe(true);
  expect(ws.frames).toHaveLength(0);
  expect(row.toolCalls[0]!.id).toBe(id);
});

test("resumed network tallies that cannot fit mark the gap and preserve subsequent rows", async () => {
  const { NetworkTurns } = await import("../src/ws/network-turns");
  const rows = ["π".repeat(205_000), "ithaca"].map((turnId) => ({
    tally: { turnId, sites: [], exceptions: [] },
    settled: true,
  }));
  const network = new NetworkTurns(
    { readNetworkTurns: () => rows, recordNetworkTurn: async () => true },
    () => {},
  );
  const frames = network.frames("ithaca");
  for (const frame of frames)
    expect(Buffer.byteLength(JSON.stringify(frame.turns))).toBeLessThanOrEqual(400_000);
  expect(frames.flatMap((frame) => frame.turns)).toEqual([
    { turnId: "", sites: [], exceptions: [], incomplete: true },
    rows[1]!.tally,
  ]);
});

test("the complete frame budget includes metadata and append without dropping rows", () => {
  const ws = peer();
  const stateRoom = { usedBytes: 2, allowanceBytes: 7, observedAt: 1 };
  const row = { role: "user" as const, content: "π".repeat(90_000), toolCalls: [] };
  const base = { type: "session_history", sessionId: "", messages: [row], stateRoom };
  const sessionId = "x".repeat(512_000 - Buffer.byteLength(JSON.stringify(base)));
  sendSessionHistory(ws, sessionId, [row, row, row], stateRoom);
  expect(ws.frames).toHaveLength(3);
  expect(Buffer.byteLength(ws.frames[0]!)).toBe(512_000);
  for (const [i, json] of ws.frames.entries()) {
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(512_000);
    const frame = JSON.parse(json);
    expect(frame.sessionId === sessionId).toBe(true);
    expect(frame.append).toBe(i ? true : undefined);
    expect(frame.stateRoom).toEqual(i ? undefined : stateRoom);
    expect(frame.messages).toEqual([row]);
  }
});

// `budgetCompute` (#3349) gives one broadcast two representations. Each client
// must get its own bytes, with the limits applied to those bytes.
type BudgetFrame = ServerUsage | ServerTurnJournal;
const HOSTED_COVERAGE = computeCoverage[TURN_BUDGET_COVERAGE];
const budgetReceipt = (coverage: TurnBudgetReceipt["coverage"]): TurnBudgetReceipt => ({
  listPriceCostUsd: 1,
  tokens: 1,
  observedAt: 1,
  coverage,
  scopes: [],
});
const budgetFrames = {
  usage: (coverage, turnId) => ({
    type: "usage",
    turnId,
    usage: {},
    observedAt: 1,
    budget: budgetReceipt(coverage),
  }),
  turn_journal: (coverage, turnId) => ({
    type: "turn_journal",
    sessionId: "ithaca",
    turnId,
    journal: {
      state: "complete",
      changedFiles: 0,
      steeringFiles: 0,
      costUsd: 1,
      costIsEstimate: false,
      profile: "governed",
      actor: "interactive",
      model: null,
      policyHash: null,
      sharedAttribution: false,
      observedAt: 1,
      budget: budgetReceipt(coverage),
    },
  }),
} satisfies Record<
  BudgetFrame["type"],
  (coverage: TurnBudgetReceipt["coverage"], turnId: string) => BudgetFrame
>;
const byteLength = (frame: BudgetFrame) => Buffer.byteLength(JSON.stringify(frame));

/** The same frame in both wordings, the current one exactly `bytes` long. */
function budgetPair(kind: BudgetFrame["type"], bytes: number) {
  const make = budgetFrames[kind];
  const turnId = "a".repeat(bytes - byteLength(make(HOSTED_COVERAGE, "")));
  const current = make(HOSTED_COVERAGE, turnId);
  const older = make(TURN_BUDGET_COVERAGE, turnId);
  expect(byteLength(current)).toBe(bytes);
  expect(byteLength(older)).toBeLessThan(bytes);
  return { current, older };
}

/**
 * Two old and two new connections, each kind once through the adapter and once
 * through the raw socket, where the old one is closed and the new one queues.
 */
function mixedClients(order: "old-first" | "new-first") {
  const set = new ClientSet();
  const sent = new Map<string, { json: string; compress: boolean | undefined }[]>();
  const connections = [
    { name: "old", budgetCompute: false },
    { name: "old raw", budgetCompute: false, status: 0 },
    { name: "new", budgetCompute: true },
    { name: "new raw", budgetCompute: true, status: -1 },
  ];
  if (order === "new-first") connections.reverse();
  for (const { name, budgetCompute, status } of connections) {
    const writes: { json: string; compress: boolean | undefined }[] = [];
    sent.set(name, writes);
    const ws = {
      send: (json: string, options?: { compress: boolean }) => {
        writes.push({ json, compress: options?.compress });
      },
      raw:
        status === undefined
          ? undefined
          : {
              send: (json: string, compress: boolean) => {
                writes.push({ json, compress });
                return status;
              },
            },
    };
    set.add(ws, "odysseus");
    set.setCapabilities(ws, { budgetCompute });
  }
  return { set, sent };
}

for (const order of ["old-first", "new-first"] as const) {
  for (const [kind, size] of [
    ["usage", 256],
    ["turn_journal", 1_000],
  ] as const) {
    test(`a ${kind} broadcast encodes each budget wording once and gives each client its own, ${order}`, () => {
      const { current, older } = budgetPair(kind, size);
      const source = structuredClone(current);
      const { set, sent } = mixedClients(order);
      const errors: unknown[] = [];
      const send = (audience: string) =>
        encodings(() =>
          set.broadcast(current, audience, { onSendError: (error) => errors.push(error) }),
        ).length;

      expect(send("telemachus"), "NO_AUDIENCE_NO_ENCODING").toBe(0);
      const encoded = send("odysseus");

      const oldWrite = { json: JSON.stringify(older), compress: byteLength(older) >= 256 };
      const newWrite = { json: JSON.stringify(current), compress: true };
      if (kind === "usage") expect(oldWrite.compress).toBe(false);
      for (const name of ["old", "old raw"])
        expect(sent.get(name), `OLD_WORDING: ${name}`).toEqual([oldWrite]);
      for (const name of ["new", "new raw"])
        expect(sent.get(name), `NEW_WORDING: ${name}`).toEqual([newWrite]);
      expect(encoded, "ONE_ENCODING_PER_WORDING").toBe(2);
      expect(errors, "ONLY_THE_CLOSED_SOCKET").toEqual([
        new Error("send dropped: connection closed"),
      ]);
      expect(current).toEqual(source);
    });
  }

  test(`only a budget wording over the frame limit is shortened, ${order}`, () => {
    const { current, older } = budgetPair("turn_journal", 512_001);
    const { set, sent } = mixedClients(order);
    set.broadcast(current, "odysseus");
    for (const name of ["old", "old raw"])
      expect(
        sent.get(name)?.map(({ json }) => json === JSON.stringify(older)),
        `OLD_WORDING_FITS: ${name}`,
      ).toEqual([true]);
    for (const name of ["new", "new raw"]) {
      const [write] = sent.get(name)!;
      expect(Buffer.byteLength(write!.json), `NEW_WORDING_BOUNDED: ${name}`).toBeLessThanOrEqual(
        512_000,
      );
      expect(JSON.parse(write!.json).turnId === current.turnId).toBe(true);
    }
  });
}

test("a frame that needs no older wording is encoded once for old and new clients", () => {
  const { set, sent } = mixedClients("old-first");
  const frame = budgetFrames.usage(TURN_BUDGET_COVERAGE, "ithaca");
  expect(encodings(() => set.broadcast(frame, "odysseus"))).toEqual([frame]);
  const writes = [...sent.values()].flat();
  expect(writes.map(({ json }) => json)).toEqual(Array(4).fill(JSON.stringify(frame)));
});
