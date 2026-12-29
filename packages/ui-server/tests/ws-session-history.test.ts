import { describe, test, expect } from "bun:test";
import { sendSessionHistory } from "../src/ws/history";
import { type WSContext } from "../src/ws/clients";
// Independent default frame budget, so the cap cannot drift with its oracle.
const FRAME_BUDGET_BYTES = 512_000;
import { createHash } from "node:crypto";
import {
  historyDigestRow,
  historyDigestSession,
  type SessionHistoryMessage,
  type ServerSessionHistory,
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

describe("incremental history (#6277)", () => {
  const replay = (
    history: SessionHistoryMessage[],
    resume?: { sinceIndex?: number; headDigest?: string },
    sessionId = "ogygia",
  ) => {
    const ws = fakeSocket();
    sendSessionHistory(ws, sessionId, history, undefined, undefined, resume);
    return frames(ws);
  };
  /** What a client holding exactly these rows offers. */
  const proof = (history: SessionHistoryMessage[], sessionId = "ogygia") => ({
    sinceIndex: history.length,
    headDigest: replay(history, {}, sessionId)[0]!.headDigest!,
  });
  const rows = Array.from({ length: 12 }, (_, i) => userMsg(`Oar ${i}`));

  test("a client that declared nothing gets the bytes it always got", () => {
    const ws = fakeSocket();
    sendSessionHistory(ws, "ogygia", rows);
    expect(ws.sent).toEqual([
      JSON.stringify({ type: "session_history", sessionId: "ogygia", messages: rows }),
    ]);
  });

  test("the digest is SHA-256 over the session and every row, and only the first frame has it", () => {
    const big = Array.from({ length: 40 }, (_, i) => userMsg(`${i}-${"x".repeat(50_000)}`));
    const reply = replay(big, {});
    const hash = createHash("sha256").update(historyDigestSession("ogygia"));
    for (const row of reply.flatMap((frame) => frame.messages)) hash.update(historyDigestRow(row));
    expect(reply.length).toBeGreaterThan(1);
    expect(reply[0]).toMatchObject({
      startIndex: 0,
      totalMessages: 40,
      headDigest: hash.digest("hex"),
    });
    expect(reply[0]).not.toHaveProperty("incremental");
    for (const frame of reply.slice(1))
      expect(Object.keys(frame).sort()).toEqual(["append", "messages", "sessionId", "type"]);
  });

  test("an exact prefix gets only what follows it, and a whole one gets no rows", () => {
    const [suffix, ...none] = replay(rows, proof(rows.slice(0, 10)));
    expect(none).toEqual([]);
    expect(suffix).toMatchObject({
      incremental: true,
      startIndex: 10,
      totalMessages: 12,
      headDigest: proof(rows).headDigest,
      messages: rows.slice(10),
    });
    const [unchanged] = replay(rows, proof(rows));
    expect(unchanged).toMatchObject({ unchanged: true, startIndex: 12, totalMessages: 12 });
    expect(unchanged!.messages).toEqual([]);
  });

  test("each kind of reply carries the current observations, on its first frame", () => {
    const now = Date.now();
    for (const [mark, held] of [
      ["unchanged", rows],
      ["incremental", rows.slice(0, 3)],
    ] as const) {
      const ws = fakeSocket();
      const stateRoom = { usedBytes: 1, allowanceBytes: 2, observedAt: now };
      const contextSize = { promptTokens: 3, observedAt: now - 1_000 } as never;
      sendSessionHistory(ws, "ogygia", rows, stateRoom, contextSize, proof(held));
      const [frame] = frames(ws);
      expect(frame).toMatchObject({ [mark]: true, stateRoom, contextSize: { promptTokens: 3 } });
      expect(frame!.contextSize!.ageMs).toBeGreaterThanOrEqual(1_000);
      expect(frame!.headDigest).toBe(proof(rows).headDigest);
    }
  });

  test("a changed, shorter, foreign or half-given proof gets every row", () => {
    const edited = rows.map((row, i) => (i === 0 ? userMsg("Oar zero") : row));
    const offers = {
      "an edit of the first row": proof(edited),
      "an edit of the same length": proof(rows.with(5, userMsg("Oar 6"))),
      "a longer history": proof([...rows, userMsg("Oar 12")]),
      "another session's rows": proof(rows, "scheria"),
      "a wrong count": { ...proof(rows), sinceIndex: 11 },
      "no digest": { sinceIndex: 12 },
      "no count": { headDigest: proof(rows).headDigest },
      "nothing held": proof([]),
    };
    for (const [name, offer] of Object.entries(offers)) {
      const [frame] = replay(rows, offer);
      expect(frame!.messages, name).toEqual(rows);
      expect(frame, name).not.toHaveProperty("incremental");
      expect(frame, name).not.toHaveProperty("unchanged");
      expect(frame!.startIndex, name).toBe(0);
    }
  });

  test("a row cut to fit is proven as it was sent, and a long suffix arrives in chunks", () => {
    const long = [
      userMsg("y".repeat(5_000_000)),
      ...Array.from({ length: 30 }, (_, i) => userMsg(`${i}-${"z".repeat(50_000)}`)),
    ];
    const full = replay(long, {}).flatMap((frame) => frame.messages);
    const suffix = replay(long, proof(long.slice(0, 1)));
    expect(suffix.length).toBeGreaterThan(1);
    expect(suffix[0]).toMatchObject({ incremental: true, startIndex: 1, totalMessages: 31 });
    expect(suffix.flatMap((frame) => frame.messages)).toEqual(full.slice(1));
  });

  test("large first-frame metadata never cuts a row the digest already covers", () => {
    const ws = fakeSocket();
    // Many small texts, none of them cut alone: the row no longer fits beside them.
    const lines = Array.from({ length: 350 }, (_, i) => `${i} ${"y".repeat(1_000)}`);
    const long: SessionHistoryMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "Log", input: { lines } }] },
      userMsg("Oar"),
    ];
    sendSessionHistory(
      ws,
      "ogygia",
      long,
      {
        observedAt: "2026-07-12T00:00:00.000Z",
        notes: Array.from({ length: 4_000 }, () => "n".repeat(50)),
      } as never,
      undefined,
      {},
    );
    const sent = ws.sent.map((raw) => JSON.parse(raw) as ServerSessionHistory);
    const hash = createHash("sha256").update(historyDigestSession("ogygia"));
    for (const row of sent.flatMap((frame) => frame.messages)) hash.update(historyDigestRow(row));
    expect(sent[0]!.headDigest).toBe(hash.digest("hex"));
    for (const raw of ws.sent)
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
  });
});

describe("compact history (#6280)", () => {
  const words = "Sail past the Sirens with wax in every ear but mine. ";
  const said = (i: number, size = 1): SessionHistoryMessage => ({
    role: "assistant",
    content: `${i} ${words.repeat(size)}\n\n${words}`,
    thinking: `${i} ${words}`,
    toolCalls: [],
    parts: [
      { kind: "thinking", text: `${i} ${words}` },
      { kind: "text", text: `${i} ${words.repeat(size)}` },
      { kind: "text", text: words },
    ],
  });
  const send = (history: SessionHistoryMessage[], compact: boolean, resume?: object) => {
    const ws = fakeSocket();
    sendSessionHistory(ws, "ogygia", history, undefined, undefined, resume, compact);
    const parsed = ws.sent.map((raw) => {
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
      const frame = parseServerMessage(raw);
      if (!frame.ok) throw new Error(frame.error);
      return frame.message as ServerSessionHistory;
    });
    return {
      bytes: ws.sent.reduce((sum, raw) => sum + Buffer.byteLength(raw), 0),
      raw: ws.sent,
      parsed,
      rows: parsed.flatMap((frame) => frame.messages),
    };
  };

  test("the same rows and digest arrive in fewer bytes, over every chunk and after a proof", () => {
    // Mixed: rows that compact, a user row, and one cut to the size bound.
    const history = [
      ...Array.from({ length: 30 }, (_, i) => said(i, 400)),
      userMsg("Row on."),
      said(31, 20_000),
    ];
    const full = send(history, false, {});
    const compact = send(history, true, {});
    expect(full.raw.length).toBeGreaterThan(2);
    expect(compact.rows).toEqual(full.rows);
    expect(compact.bytes).toBeLessThan(full.bytes * 0.6);
    expect(compact.parsed[0]!.headDigest).toBe(full.parsed[0]!.headDigest!);
    const hash = createHash("sha256").update(historyDigestSession("ogygia"));
    for (const row of compact.rows) hash.update(historyDigestRow(row));
    const proof = { sinceIndex: 32, headDigest: hash.digest("hex") };
    expect(compact.parsed[0]!.headDigest).toBe(proof.headDigest);
    for (const more of [[], [said(40)]])
      for (const encoding of [true, false]) {
        const again = send([...history, ...more], encoding, proof);
        expect(again.rows).toEqual(more);
        expect(again.parsed[0]).toMatchObject(
          more.length ? { incremental: true } : { unchanged: true },
        );
      }
  });

  test("without the capability a row keeps every field", () => {
    const { raw } = send([said(1)], false);
    expect(JSON.parse(raw[0]!)).toEqual({
      type: "session_history",
      sessionId: "ogygia",
      messages: [said(1)],
    });
  });
});
