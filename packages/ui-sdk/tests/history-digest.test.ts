import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  historyDigestRow,
  historyDigestSession,
  type SessionHistoryMessage,
} from "../src/protocol.js";
import { parseClientMessage, parseServerMessage } from "../src/schemas.js";

const row = (extra: Record<string, unknown> = {}): SessionHistoryMessage => ({
  role: "user",
  content: "Wax for the crew\u2028",
  toolCalls: [],
  ...extra,
});

describe("the history digest (#6277)", () => {
  test("hashes a documented text, so another implementation can produce it", () => {
    // Written out by hand, not through the implementation: the wire contract's example.
    const text =
      '"ogygia"\n' +
      '{"content":"Wax","role":"user","toolCalls":[]}\n' +
      '{"content":"","role":"assistant","toolCalls":[{"id":"t1","input":{"a":1,"b":[{"c":2,"d":3}]},"name":"Read"}]}\n';
    const own =
      historyDigestSession("ogygia") +
      historyDigestRow({ role: "user", content: "Wax", toolCalls: [] }) +
      historyDigestRow({
        role: "assistant",
        toolCalls: [{ name: "Read", id: "t1", input: { b: [{ d: 3, c: 2 }], a: 1 } }],
        content: "",
      });
    expect(own).toBe(text);
    expect(createHash("sha256").update(own).digest("hex")).toBe(
      "f4f7f02a6b5405f29e7c3523e2f31b44e8f3f0bbe579bd750a831340842e0516",
    );
  });

  test("tells apart a value, a type, an order, an absent key and a row boundary", () => {
    const texts = [
      row(),
      row({ content: "Wax for the crew" }),
      row({ turnId: "t1" }),
      row({ meta: { a: [1, 2] } }),
      row({ meta: { a: [2, 1] } }),
      row({ meta: { a: ["1", "2"] } }),
      row({ meta: { a: null } }),
      row({ meta: JSON.parse('{"__proto__":{"a":1}}') as unknown }),
      row({ meta: {} }),
      row({ content: 'x"}\n{"content":"y' }),
    ].map(historyDigestRow);
    expect(new Set(texts).size).toBe(texts.length);
    for (const text of texts) expect(text.indexOf("\n")).toBe(text.length - 1);
  });

  test("a request keeps its proof, and an unusable one asks for a full replay", () => {
    const parse = (fields: Record<string, unknown>) => {
      const parsed = parseClientMessage(
        JSON.stringify({ type: "session_resume", sessionId: "ogygia", ...fields }),
      );
      if (!parsed.ok) throw new Error("refused");
      return parsed.message as { sinceIndex?: number; headDigest?: string };
    };
    const headDigest = "a".repeat(64);
    expect(parse({ sinceIndex: 3, headDigest })).toMatchObject({ sinceIndex: 3, headDigest });
    for (const sinceIndex of [-1, 1.5, "3", null])
      expect(parse({ sinceIndex, headDigest }).sinceIndex).toBeUndefined();
    for (const bad of ["A".repeat(64), "a".repeat(63), 7])
      expect(parse({ sinceIndex: 3, headDigest: bad }).headDigest).toBeUndefined();
  });

  test("a reply that marks itself partial in a way nobody can read is refused, never shown as whole", () => {
    const frame = { type: "session_history", sessionId: "ogygia", messages: [] };
    expect(parseServerMessage(JSON.stringify({ ...frame, incremental: true })).ok).toBe(true);
    for (const bad of [{ incremental: "yes" }, { unchanged: 1 }, { startIndex: -1 }])
      expect(parseServerMessage(JSON.stringify({ ...frame, ...bad })).ok).toBe(false);
  });
});
