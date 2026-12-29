import { describe, expect, test } from "bun:test";
import {
  compactHistoryRow,
  historyDigestRow,
  type SessionHistoryMessage,
} from "../src/protocol.js";
import { parseServerMessage } from "../src/schemas.js";

const SAIL = "Sail past the Sirens with wax in every ear but mine.";
const ROPE = "Bind me upright to the mast, and row on if I beg you.";
const WHY = "They sing of everything that happened on the plain of Troy.";
const text = (value: string) => ({ kind: "text" as const, text: value });
const thought = (value: string) => ({ kind: "thinking" as const, text: value });
const call = { id: "t1", name: "Read", input: { path: "log.md" }, output: "calm" };

const row = (fields: Partial<SessionHistoryMessage>): SessionHistoryMessage => ({
  role: "assistant",
  content: "",
  toolCalls: [],
  ...fields,
});
const frame = (messages: unknown[]) =>
  JSON.stringify({ type: "session_history", sessionId: "raft", messages });
/** The row as the client gets it, through the public parser. */
function received(sent: unknown): SessionHistoryMessage {
  const parsed = parseServerMessage(frame([sent]));
  if (!parsed.ok) throw new Error(parsed.error);
  return (parsed.message as { messages: SessionHistoryMessage[] }).messages[0]!;
}

const ROWS: [string, SessionHistoryMessage, string[]][] = [
  ["one text part", row({ content: SAIL, parts: [text(SAIL)] }), ["content"]],
  [
    "texts around a tool, joined as Pi does",
    row({
      content: SAIL + ROPE,
      toolCalls: [call],
      parts: [text(SAIL), { kind: "tool", toolIndex: 0 }, text(ROPE)],
    }),
    ["content"],
  ],
  [
    "texts and thoughts in paragraphs, joined as Claude does",
    row({
      content: `${SAIL}\n\n${ROPE}`,
      thinking: `${WHY}\n\n${WHY}`,
      parts: [thought(WHY), text(SAIL), thought(WHY), text(ROPE)],
    }),
    ["content", "thinking"],
  ],
  [
    "each field by its own rule",
    row({
      content: SAIL + ROPE,
      thinking: `${WHY}\n\n${WHY}`,
      parts: [thought(WHY), thought(WHY), text(SAIL), text(ROPE)],
    }),
    ["content", "thinking"],
  ],
  [
    "thinking parts without a thinking field",
    row({ content: SAIL, parts: [thought(WHY), text(SAIL)] }),
    ["content"],
  ],
  [
    "an empty thinking field beside thinking parts",
    row({ content: SAIL, thinking: "", parts: [thought(WHY), text(SAIL)] }),
    ["content"],
  ],
  [
    "a thinking field its parts do not make",
    row({ content: SAIL, thinking: WHY, parts: [thought(`${WHY} `), text(SAIL)] }),
    ["content"],
  ],
  ["another separator", row({ content: `${SAIL}\n${ROPE}`, parts: [text(SAIL), text(ROPE)] }), []],
  ["a cut aggregate", row({ content: `${SAIL.slice(0, 45)}…`, parts: [text(SAIL)] }), []],
  ["a cut part", row({ content: SAIL, parts: [text(`${SAIL.slice(0, 45)}…`)] }), []],
  ["a short text, cheaper as it is", row({ content: "Aye.", parts: [text("Aye.")] }), []],
  ["no parts", row({ content: SAIL }), []],
  ["no text", row({ parts: [{ kind: "tool", toolIndex: 0 }], toolCalls: [call] }), []],
];

describe("compact history rows (#6280)", () => {
  for (const [name, full, gone] of ROWS)
    test(`${name}: ${gone.length ? `sent without ${gone.join(" and ")}` : "sent whole"}, received whole`, () => {
      const before = structuredClone(full);
      const sent = compactHistoryRow(full);
      expect(full).toEqual(before);
      expect(Object.keys(sent.elided ?? {})).toEqual(gone);
      for (const field of gone) expect(sent).not.toHaveProperty(field);
      if (gone.length)
        expect(JSON.stringify(sent).length).toBeLessThan(JSON.stringify(full).length);
      expect(received(sent)).toEqual(received(full));
      expect(received(sent)).toStrictEqual(full);
      expect(historyDigestRow(received(sent))).toBe(historyDigestRow(full));
    });

  test("a marker that cannot be followed exactly refuses the frame and names the row", () => {
    const { content: _, ...rest } = row({ parts: [text(SAIL)] });
    const refused = {
      "an unknown field": { ...rest, elided: { content: "concat", role: "concat" } },
      "an unknown rule": { ...rest, elided: { content: "lines" } },
      "an inherited rule": { ...rest, elided: { content: "toString" } },
      "an inherited field": { ...rest, content: "", elided: { constructor: "concat" } },
      "a rule that is no string": { ...rest, elided: { content: 1 } },
      "a field sent and elided": { ...rest, content: SAIL, elided: { content: "concat" } },
      "no parts of the kind": { ...rest, content: SAIL, elided: { thinking: "concat" } },
      "no parts at all": { ...rest, parts: undefined, elided: { content: "concat" } },
      "a part without text": {
        ...rest,
        parts: [text(SAIL), { kind: "text" }],
        elided: { content: "concat" },
      },
      "an empty marker": { ...rest, content: SAIL, elided: {} },
      "a marker that is no object": { ...rest, content: SAIL, elided: null },
      "a list": { ...rest, content: SAIL, elided: ["content"] },
    };
    for (const [name, bad] of Object.entries(refused)) {
      const parsed = parseServerMessage(frame([row({}), bad]));
      expect(parsed.ok, name).toBe(false);
      if (!parsed.ok) expect(parsed.error, name).toStartWith("messages.1.elided: ");
    }
    expect(parseServerMessage(frame([rest]))).toMatchObject({
      ok: false,
      error: expect.stringContaining("messages.0.content"),
    });
  });
});
