import { describe, test, expect } from "bun:test";
import { sendSessionHistory } from "../src/ws/history";
import { type WSContext } from "../src/ws/clients";
// Independent default frame budget, so the cap cannot drift with its oracle.
const FRAME_BUDGET_BYTES = 512_000;
import type {
  SessionHistoryMessage,
  ServerSessionHistory,
} from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";

function fakeSocket() {
  const sent: string[] = [];
  const ws: WSContext & { sent: string[] } = {
    sent,
    send(data) {
      sent.push(data);
    },
  };
  return ws;
}

function frames(ws: { sent: string[] }): ServerSessionHistory[] {
  return ws.sent.map((s) => {
    const parsed = parseServerMessage(s);
    expect(parsed.ok).toBe(true);
    expect(Buffer.byteLength(s, "utf8")).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
    return JSON.parse(s) as ServerSessionHistory;
  });
}

function userMsg(content: string): SessionHistoryMessage {
  return { role: "user", content, toolCalls: [] };
}

describe("sendSessionHistory chunking", () => {
  test("small history is one replacing frame (no append)", () => {
    const ws = fakeSocket();
    const history = [userMsg("hi"), userMsg("there")];
    sendSessionHistory(ws, "sess-1", history);

    const f = frames(ws);
    expect(f).toHaveLength(1);
    expect(f[0].type).toBe("session_history");
    expect(f[0].sessionId).toBe("sess-1");
    expect(f[0].append).toBeUndefined();
    expect(f[0].messages).toHaveLength(2);
  });

  test("empty history still emits one replacing frame so the client settles", () => {
    const ws = fakeSocket();
    sendSessionHistory(ws, "sess-empty", []);
    const f = frames(ws);
    expect(f).toHaveLength(1);
    expect(f[0].sessionId).toBe("sess-empty");
    expect(f[0].append).toBeUndefined();
    expect(f[0].messages).toHaveLength(0);
  });

  test("a large history splits into replace + append chunks that reconstruct fully", () => {
    const ws = fakeSocket();
    // ~40 messages of ~50KB each ⇒ well past a single 400KB chunk.
    const history = Array.from({ length: 40 }, (_, i) => userMsg(`msg-${i}-` + "x".repeat(50_000)));
    sendSessionHistory(ws, "sess-big", history);

    const f = frames(ws);
    expect(f.length).toBeGreaterThan(1);
    // Exactly one replacing frame, and it is the first.
    expect(f[0].append).toBeUndefined();
    expect(f.slice(1).every((frame) => frame.append === true)).toBe(true);
    // Every frame carries the sessionId so the client can demux the load.
    expect(f.every((frame) => frame.sessionId === "sess-big")).toBe(true);

    // Every frame stays under the per-message cap.
    for (const s of ws.sent) {
      expect(Buffer.byteLength(s, "utf8")).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
    }

    // Concatenating all chunks reconstructs the full transcript in order.
    const flat = f.flatMap((frame) => frame.messages);
    expect(flat).toHaveLength(history.length);
    expect(flat[0].content.startsWith("msg-0-")).toBe(true);
    expect(flat[flat.length - 1].content.startsWith("msg-39-")).toBe(true);
  });

  test("a single oversized message is bounded and still shipped as its own chunk", () => {
    const ws = fakeSocket();
    const history = [userMsg("y".repeat(5_000_000))];
    sendSessionHistory(ws, "sess-huge", history);

    for (const s of ws.sent) {
      expect(Buffer.byteLength(s, "utf8")).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
    }
    const flat = frames(ws).flatMap((frame) => frame.messages);
    expect(flat).toHaveLength(1);
    expect(flat[0].content).toContain("chars elided");
  });

  test("large tool histories remain schema-valid with no dangling chronological references", () => {
    const ws = fakeSocket();
    const history: SessionHistoryMessage[] = [
      {
        role: "assistant",
        content: "Answer",
        toolCalls: Array.from({ length: 300 }, (_, i) => ({
          id: `tool-${i}`,
          name: "Read",
          input: {},
          output: "x".repeat(2000),
        })),
        // Include a reference beyond the retained prefix near the beginning.
        parts: [
          { kind: "tool", toolIndex: 299 },
          { kind: "tool", toolIndex: 0 },
          { kind: "text", text: "Answer" },
        ],
      },
    ];
    sendSessionHistory(ws, "sess-tools", history);
    const [message] = frames(ws).flatMap((frame) => frame.messages);
    expect(message.toolCalls.length).toBeLessThan(300);
    expect(message.content).toContain("tool calls elided");
    for (const part of message.parts ?? []) {
      if (part.kind === "tool")
        expect(message.toolCalls[part.toolIndex]?.id).toBe(`tool-${part.toolIndex}`);
    }
    expect(message.parts).toContainEqual({ kind: "tool", toolIndex: 0 });
    expect(history[0].toolCalls).toHaveLength(300); // never mutate stored history
  });

  test("UTF-8 histories obey byte caps and preserve every small message", () => {
    const ws = fakeSocket();
    const history = Array.from({ length: 20 }, (_, i) => userMsg(`${i}:` + "漢😀".repeat(20_000)));
    sendSessionHistory(ws, "sess-unicode", history);
    const flat = frames(ws).flatMap((frame) => frame.messages);
    expect(flat).toEqual(history);
    expect(ws.sent.length).toBeGreaterThan(1);
  });

  test("large nested tool input records are bounded without changing their schema", () => {
    const ws = fakeSocket();
    const input = {
      nested: Object.fromEntries(
        Array.from({ length: 30_000 }, (_, i) => [`field-${i}`, "value".repeat(10)]),
      ),
    };
    sendSessionHistory(ws, "sess-input", [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tool-1", name: "Read", input }],
      },
    ]);
    const [message] = frames(ws).flatMap((frame) => frame.messages);
    expect(message.toolCalls[0].id).toBe("tool-1");
    expect(message.toolCalls[0].input).toHaveProperty("nested");
  });

  test("a near-cap message plus its wrapper does not trigger a second history truncation", () => {
    const ws = fakeSocket();
    const history = Array.from({ length: 3 }, (_, i) => userMsg(`${i}:` + "x".repeat(511_950)));
    sendSessionHistory(ws, "sess-boundary", history);
    const flat = frames(ws).flatMap((frame) => frame.messages);
    expect(flat).toHaveLength(3);
    flat.forEach((message, i) => expect(message.content.startsWith(`${i}:`)).toBe(true));
  });
});

describe("negotiated history pages", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => userMsg(`Ithaca ${i}`));
  function read(messages: SessionHistoryMessage[], beforeIndex?: number, rangeDigest?: string) {
    const ws = fakeSocket();
    sendSessionHistory(ws, "ithaca", messages, undefined, undefined, {
      type: "session_resume",
      sessionId: "ithaca",
      pageId: "voyage",
      limit: 100,
      beforeIndex,
      rangeDigest,
    });
    return frames(ws);
  }
  test("299 is complete, 300 and 1000 open on exactly the newest 100", () => {
    for (const n of [299, 300, 1000]) {
      const all = rows(n);
      const ws = fakeSocket();
      sendSessionHistory(ws, "ithaca", all);
      expect(frames(ws)).toEqual([{ type: "session_history", sessionId: "ithaca", messages: all }]);
      const first = read(all)[0]!;
      const start = n < 300 ? 0 : n - 100;
      expect(first.messages).toHaveLength(n - start);
      expect(first).toMatchObject({
        pageId: "voyage",
        mode: "replace",
        startIndex: start,
        totalMessages: n,
        hasMore: start > 0,
        chunkIndex: start,
      });
      expect(first.messages).toEqual(all.slice(start));
    }
  });

  test("byte chunks prepend to exactly the bounded replay, down to a short first page", () => {
    const all = rows(321);
    all[180] = {
      role: "assistant",
      content: "Ithaca",
      toolCalls: [{ id: "sail", name: "Read", input: {}, output: "o".repeat(900_000) }],
    };
    for (let i = 130; i < 154; i++) all[i] = userMsg("a".repeat(40_000));
    const ws = fakeSocket();
    sendSessionHistory(ws, "ithaca", all);
    const expected = frames(ws).flatMap((f) => f.messages);
    let [first] = read(all);
    let joined = first!.messages;
    for (const start of [121, 21, 0]) {
      const page = read(all, first!.startIndex, first!.rangeDigest);
      expect(page[0]).toMatchObject({
        mode: "prepend",
        startIndex: start,
        totalMessages: 321,
        hasMore: start > 0,
      });
      if (start === 121) expect(page.length).toBeGreaterThan(1);
      let offset = start;
      for (const [i, f] of page.entries()) {
        expect(f.chunkIndex).toBe(offset);
        expect(f.append).toBe(i === 0 ? undefined : true);
        offset += f.messages.length;
      }
      expect(offset).toBe(first!.startIndex!);
      joined = [...page.flatMap((f) => f.messages), ...joined];
      first = page[0]!;
    }
    expect(joined).toEqual(expected);
  });

  test("a missing or stale suffix proof replaces from zero", () => {
    const all = rows(400);
    const [page] = read(all);
    for (const changed of [
      all.slice(0, -1),
      [...all, userMsg("new")],
      all.with(350, userMsg("changed")),
    ]) {
      const [reset] = read(changed, 300, page!.rangeDigest);
      expect(reset).toMatchObject({
        mode: "replace",
        startIndex: 0,
        hasMore: false,
        messages: changed,
      });
    }
    expect(read(all, 300)[0]?.messages).toEqual(all);
    expect(read(all, 299, page!.rangeDigest)[0]?.messages).toEqual(all);
  });
});

test("page proofs are account scoped and observations only accompany a page's first chunk", () => {
  const messages = Array.from({ length: 300 }, (_, i) =>
    userMsg(`Ithaca ${i} ` + "o".repeat(5000)),
  );
  const stateRoom = { usedBytes: 4, allowanceBytes: 100, observedAt: 1000 };
  const contextSize = { promptTokens: 50, baselineTokens: 40, observedAt: 2000 };
  const request = {
    type: "session_resume" as const,
    sessionId: "ithaca",
    limit: 100,
    pageId: "sail",
  };
  const ws = fakeSocket();
  sendSessionHistory(ws, "ithaca", messages, stateRoom, contextSize, request, "crew");
  const initial = frames(ws);
  const older = { ...request, beforeIndex: 200, rangeDigest: initial[0]!.rangeDigest };
  const next = fakeSocket();
  sendSessionHistory(next, "ithaca", messages, stateRoom, contextSize, older, "crew");
  const page = frames(next);
  expect(page[0]?.mode).toBe("prepend");
  for (const parts of [initial, page]) {
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]?.stateRoom).toEqual(stateRoom);
    expect(parts[0]?.contextSize?.ageMs).toBeGreaterThan(0);
    for (const frame of parts.slice(1)) {
      expect(frame.stateRoom).toBeUndefined();
      expect(frame.contextSize).toBeUndefined();
    }
  }
  const other = fakeSocket();
  sendSessionHistory(other, "ithaca", messages, stateRoom, contextSize, older, "watch");
  expect(frames(other)[0]).toMatchObject({ mode: "replace", startIndex: 0 });
});
