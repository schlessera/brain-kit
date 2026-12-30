/**
 * Streamed frames skip their schema when they are exactly what it describes
 * (#6280). Whatever the frame, the answer is the one the schema gives.
 */
import { expect, test } from "bun:test";
import {
  parseServerMessage,
  serverTextDeltaSchema,
  serverThinkingDeltaSchema,
  serverToolInputDeltaSchema,
} from "../src/schemas.js";

const SCHEMAS = {
  text_delta: serverTextDeltaSchema,
  thinking_delta: serverThinkingDeltaSchema,
  tool_input_delta: serverToolInputDeltaSchema,
};
type Hot = keyof typeof SCHEMAS;
const BASE: Record<Hot, Record<string, unknown>> = {
  text_delta: { type: "text_delta", text: "Row" },
  thinking_delta: { type: "thinking_delta", text: "Wax" },
  tool_input_delta: { type: "tool_input_delta", toolUseId: "t1", partialJson: '{"a' },
};
const LONG = "i".repeat(256);

/** What the parser said before the fast path: the schema, worded the same way. */
function reference(raw: string) {
  const json = JSON.parse(raw) as { type: Hot };
  const parsed = SCHEMAS[json.type].safeParse(json);
  if (parsed.success) return { ok: true, message: parsed.data };
  const issue = parsed.error.issues[0]!;
  return { ok: false, error: `${issue.path.join(".")}: ${issue.message}` };
}

const VALUES: unknown[] = [
  "",
  "raft",
  LONG,
  `${LONG}i`,
  "🛶".repeat(128),
  "🛶".repeat(129),
  "\ud83d",
  null,
  0,
  true,
  [],
  {},
  ["raft"],
];

for (const type of Object.keys(SCHEMAS) as Hot[])
  test(`${type}: same answer as its schema for every field, type, bound and extra key`, () => {
    const base = BASE[type];
    const raws = new Set([JSON.stringify(base)]);
    const fields = [...Object.keys(base).slice(1), "sessionId", "turnId"];
    for (const field of fields) {
      const { [field]: _, ...without } = base;
      raws.add(JSON.stringify(without));
      // As many keys as a whole frame, one of them not a frame's own.
      raws.add(JSON.stringify({ ...without, note: "raft" }));
      for (const value of VALUES)
        raws.add(JSON.stringify({ ...base, sessionId: "raft", turnId: "t1", [field]: value }));
      for (const value of VALUES) raws.add(JSON.stringify({ [field]: value, ...without }));
    }
    for (const extra of ["note", "toolUseId", "text", "partialJson", "messages", "constructor"])
      for (const value of VALUES) raws.add(JSON.stringify({ ...base, [extra]: value }));
    raws.add(JSON.stringify(base).replace("{", '{"__proto__":{"text":"no"},'));
    raws.add(JSON.stringify(base).replace("{", '{"type":"status",'));
    let accepted = 0;
    for (const raw of raws) {
      const own = parseServerMessage(raw);
      const expected = reference(raw);
      expect(own as unknown, raw).toStrictEqual(expected);
      expect(JSON.stringify(own), raw).toBe(JSON.stringify(expected));
      if (own.ok) accepted++;
    }
    expect(accepted).toBeGreaterThan(20);
    expect(raws.size - accepted).toBeGreaterThan(20);
  });

test("the size, JSON and nesting checks still come first", () => {
  const at = (bytes: number) => {
    const empty = JSON.stringify({ ...BASE.text_delta, text: "" });
    return JSON.stringify({ ...BASE.text_delta, text: "x".repeat(bytes - empty.length) });
  };
  let limit = 1;
  while (parseServerMessage(at(limit * 1024 * 1024)).ok) limit *= 2;
  expect(parseServerMessage(at(limit * 1024 * 1024))).toMatchObject({
    ok: false,
    error: expect.stringMatching(/^Frame exceeds \d+ bytes$/),
  });
  expect(parseServerMessage(JSON.stringify(BASE.text_delta).slice(0, -1))).toEqual({
    ok: false,
    error: "Frame is not valid JSON",
  });
  const nested = `${"[".repeat(200)}${"]".repeat(200)}`;
  const deep = JSON.stringify(BASE.text_delta).replace("}", `,"note":${nested}}`);
  expect(parseServerMessage(deep)).toMatchObject({
    ok: false,
    error: expect.stringContaining("nesting"),
  });
});
