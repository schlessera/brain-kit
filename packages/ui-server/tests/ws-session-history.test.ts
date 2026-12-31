import { describe, test, expect } from "bun:test";
import { sendSessionHistory } from "../src/ws/history";
import { type WSContext } from "../src/ws/clients";
// Independent default frame budget, so the cap cannot drift with its oracle.
const FRAME_BUDGET_BYTES = 512_000;
import { createHash } from "node:crypto";
import {
  type ClientSessionResume,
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
    sendSessionHistory(ws, sessionId, history, undefined, undefined, undefined, null, { resume });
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
      sendSessionHistory(ws, "ogygia", rows, stateRoom, contextSize, undefined, null, {
        resume: proof(held),
      });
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
      undefined,
      null,
      { resume: {} },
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
    sendSessionHistory(ws, "ogygia", history, undefined, undefined, undefined, null, {
      resume,
      compact,
    });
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

  /** The same request on a connection that also declared incremental and compact history. */
  function both(messages: SessionHistoryMessage[], more: object = {}, metadata?: object) {
    const ws = fakeSocket();
    const request: ClientSessionResume = {
      type: "session_resume",
      sessionId: "ithaca",
      pageId: "voyage",
      limit: 100,
      ...more,
    };
    sendSessionHistory(ws, "ithaca", messages, metadata as never, undefined, request, null, {
      resume: request,
      compact: true,
    });
    return ws.sent.map((raw) => {
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
      const frame = parseServerMessage(raw);
      if (!frame.ok) throw new Error(frame.error);
      return frame.message as ServerSessionHistory;
    });
  }
  const digest = (messages: SessionHistoryMessage[]) => {
    const hash = createHash("sha256").update(historyDigestSession("ithaca"));
    for (const row of messages) hash.update(historyDigestRow(row));
    return hash.digest("hex");
  };

  test("only a page that opens a chat with every row carries their digest (#6277)", () => {
    const few = rows(40).map((row) => ({ ...row, content: row.content + "x".repeat(50_000) }));
    const opened = both(few);
    expect(opened.length).toBeGreaterThan(1);
    expect(opened[0]!.headDigest).toBe(digest(few));
    for (const frame of opened.slice(1)) expect(frame).not.toHaveProperty("headDigest");

    const all = rows(400);
    const [tail] = both(all);
    const older = { beforeIndex: 300, rangeDigest: tail!.rangeDigest };
    for (const [name, frames, startIndex] of [
      ["tail", [tail!], 300],
      ["older page", both(all, older), 200],
      ["replacement", both([...all, userMsg("new")], older), 0],
    ] as const) {
      expect(frames[0]!.startIndex, name).toBe(startIndex);
      expect(frames[0], name).not.toHaveProperty("headDigest");
    }
  });

  test("a page is no answer to a proof sent with it", () => {
    for (const all of [rows(40), rows(400)]) {
      const plain = both(all);
      expect(both(all, { sinceIndex: all.length, headDigest: digest(all) })).toEqual(plain);
      expect(plain[0]).not.toHaveProperty("unchanged");
      expect(plain.flatMap((frame) => frame.messages)).toEqual(all.slice(-100));
    }
  });

  test("compact page rows arrive whole, under the range digest of whole rows (#6280)", () => {
    const text = "Sail past the Sirens with wax in every ear but mine. ".repeat(20);
    const all = rows(400).with(350, {
      role: "assistant",
      content: `${text}\n\n${text}`,
      toolCalls: [],
      parts: [
        { kind: "text", text },
        { kind: "text", text },
      ],
    });
    const [whole] = read(all);
    const [compact] = both(all);
    expect(compact).toEqual(whole!);
    const ws = fakeSocket();
    const request = { type: "session_resume" as const, sessionId: "ithaca", pageId: "voyage" };
    sendSessionHistory(ws, "ithaca", all, undefined, undefined, { ...request, limit: 100 }, null, {
      compact: true,
    });
    expect(ws.sent[0]!.length).toBeLessThan(JSON.stringify(whole).length - text.length);
    const older = both(all, { beforeIndex: 300, rangeDigest: compact!.rangeDigest });
    expect(older[0]).toMatchObject({ mode: "prepend", startIndex: 200 });
  });

  test("a page has no empty chunk, however large its first frame's metadata", () => {
    const notes = Array.from({ length: 4_000 }, () => "n".repeat(50));
    const large = [userMsg("y".repeat(390_000)), userMsg("Oar")];
    const frames = both(large, {}, { observedAt: "2026-07-12T00:00:00.000Z", notes });
    let next = 0;
    for (const frame of frames) {
      expect(frame.chunkIndex).toBe(next);
      expect(frame.messages.length).toBeGreaterThan(0);
      next += frame.messages.length;
    }
    expect(next).toBe(2);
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
