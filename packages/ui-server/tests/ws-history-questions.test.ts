import { describe, expect, test } from "bun:test";
import {
  type ClientSessionResume,
  historyDigestRow,
  historyDigestSession,
  type ServerSessionHistory,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createHash } from "node:crypto";
import { sendSessionHistory } from "../src/ws/history";

/**
 * A history row that is too long keeps its answered questions before its other
 * calls (#6960). Every case goes through the sender, and reads its frames.
 */

// The budgets, pinned apart from the implementation.
const ROW_BYTES = 399_998;
const FRAME_BYTES = 512_000;
const SESSION = "ithaca";

type Call = SessionHistoryMessage["toolCalls"][number];
type Kind = "ask_user" | "ask_user_list" | "ask_user_rank" | "ask_user_form";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const options = [{ label: "Pylos" }, { label: "Scheria — Σχερίη" }];
const items = [
  { id: "aeolia", label: "Aeolia" },
  { id: "scheria", label: "Scheria" },
];
const QUESTION = { question: "Which harbour first?", header: "Harbour", multiSelect: false };
const ASKS: Record<Kind, { input: Record<string, unknown>; result: Record<string, unknown> }> = {
  ask_user: {
    input: { questions: [{ ...QUESTION, options }] },
    result: { answers: { "Which harbour first?": "Pylos \u{1F377}" } },
  },
  ask_user_list: {
    input: { prompt: "Which stores are aboard?", scale: options, items },
    result: { answers: { aeolia: "Pylos" }, skipped: ["scheria"] },
  },
  ask_user_rank: {
    input: { prompt: "Rank the landings", items },
    result: { order: ["scheria", "aeolia"], unchanged: false },
  },
  ask_user_form: {
    input: { nodes: [{ id: "course", kind: "single", prompt: "Which course?", options }] },
    result: { answers: { course: { value: "Pylos" } }, visibleNodes: ["course"] },
  },
};
const KINDS = Object.keys(ASKS) as Kind[];
const PREFIX = { claude: "mcp__brain-ui__", pi: "" } as const;
type Backend = keyof typeof PREFIX;
const BACKENDS = Object.keys(PREFIX) as Backend[];

const ask = (id: string, kind: Kind = "ask_user", prefix = "", extra = ""): Call => ({
  id,
  name: prefix + kind,
  input: ASKS[kind].input,
  output: JSON.stringify(
    extra ? { ...ASKS[kind].result, annotations: { note: { notes: extra } } } : ASKS[kind].result,
  ),
});
const oar = (i: number, size = 8_000): Call => ({
  id: `oar-${i}`,
  name: "Write",
  input: { file_path: `oar-${i}.md` },
  output: "o".repeat(size),
});
const oars = (count: number, size?: number) =>
  Array.from({ length: count }, (_, i) => oar(i, size));

/** One saved reply. Claude and a Pi step both have a part for each call, in order. */
const reply = (toolCalls: Call[], content = "Oars out."): SessionHistoryMessage => ({
  role: "assistant",
  content,
  toolCalls,
  parts: [
    { kind: "text", text: content },
    ...toolCalls.map((_, toolIndex) => ({ kind: "tool" as const, toolIndex })),
  ],
  turnId: "crossing",
});
const prompt = (content = "Set sail"): SessionHistoryMessage => ({
  role: "user",
  content,
  toolCalls: [],
});

type Options = Parameters<typeof sendSessionHistory>[7];
function send(
  history: SessionHistoryMessage[],
  more: Options = {},
  request?: ClientSessionResume,
  stateRoom?: unknown,
) {
  const before = JSON.stringify(history);
  const raw: string[] = [];
  sendSessionHistory(
    { send: (data: string) => void raw.push(data) } as never,
    SESSION,
    history,
    stateRoom as never,
    undefined,
    request,
    "odysseus",
    more,
  );
  expect(JSON.stringify(history), "RECORD_UNCHANGED").toBe(before);
  const frames = raw.map((data) => {
    expect(Buffer.byteLength(data), "FRAME_BUDGET").toBeLessThanOrEqual(FRAME_BYTES);
    const read = parseServerMessage(data);
    if (!read.ok) throw new Error("The client refuses the frame");
    return read.message as ServerSessionHistory;
  });
  return { raw, frames, rows: frames.flatMap((frame) => frame.messages) };
}

const idsOf = (row: SessionHistoryMessage) => row.toolCalls.map((call) => call.id);
/** What the row says it left out: calls, and the questions among them. */
function omitted(row: SessionHistoryMessage): [calls: number, questions: number] {
  const notice = /\n…\[(\d+) tool calls elided\](?:\n…\[(\d+) questions among them\])?$/.exec(
    row.content,
  );
  if (!notice) return [0, 0];
  expect(row.parts!.at(-1), "NOTICE_IS_THE_LAST_PART").toEqual({ kind: "text", text: notice[0] });
  return [Number(notice[1]), Number(notice[2] ?? 0)];
}
/** Each kept call once, in recorded order, with the part that stood for it. */
function expectSound(row: SessionHistoryMessage, source: SessionHistoryMessage) {
  expect(bytes(row), "ROW_BUDGET").toBeLessThanOrEqual(ROW_BYTES);
  const ids = idsOf(row);
  const wanted = idsOf(source).filter((id) => ids.includes(id));
  expect(ids, "RECORDED_ORDER").toEqual(wanted);
  const shown = row.parts!.flatMap((part) =>
    part.kind === "tool" ? [row.toolCalls[part.toolIndex]?.id] : [],
  );
  expect(shown, "PARTS_IN_ORDER").toEqual(wanted.filter((id) => shown.includes(id)));
  expect(omitted(row)[0], "OMITTED_CALLS").toBe(source.toolCalls.length - ids.length);
}

describe("an answered question of a long row", () => {
  for (const backend of BACKENDS)
    for (const kind of KINDS)
      test(`below 80 large calls is sent whole, ${kind}, ${backend}`, () => {
        const sail = ask("sail", kind, PREFIX[backend]);
        const source = reply([...oars(80), sail]);
        const more = { bridgeToolPrefix: PREFIX[backend] };
        const { rows, raw } = send([prompt(), source], more);
        const row = rows[1]!;
        expect(
          row.toolCalls.filter((call) => call.id === "sail"),
          "WHOLE",
        ).toEqual([sail]);
        expectSound(row, source);
        expect(row.parts, "ITS_PART").toContainEqual({
          kind: "tool",
          toolIndex: row.toolCalls.length - 1,
        });
        expect(omitted(row), "COUNTS").toEqual([16, 0]);
        expect(send([prompt(), source], more).raw, "SAME_AGAIN").toEqual(raw);
      });

  test("is sent whole wherever it stands, and whatever is around it", () => {
    const sail = ask("sail");
    const around: Record<string, Call[]> = {
      "63 before": [...oars(63), sail],
      "64 before": [...oars(64), sail],
      first: [sail, ...oars(80)],
      "among them": oars(80).toSpliced(70, 0, sail),
      "40 larger": [...oars(40, 30_000), sail],
      "300 tiny": [...oars(300, 10), sail],
    };
    for (const [name, calls] of Object.entries(around)) {
      const source = reply(calls);
      const [row] = send([source]).rows;
      expect(
        row!.toolCalls.filter((call) => call.id === "sail"),
        name,
      ).toEqual([sail]);
      expectSound(row!, source);
    }
    const apart = [...oars(80), sail].map((call) => reply([call]));
    expect(send(apart).rows, "a row for each call").toEqual(apart);
  });

  test("is known by the prefix its backend declares, and by no other name", () => {
    const named = (prefix: string, bridgeToolPrefix?: string | null) =>
      idsOf(
        send([reply([...oars(80), ask("sail", "ask_user", prefix)])], { bridgeToolPrefix })
          .rows[0]!,
      ).includes("sail");
    expect([named("nestor_", "nestor_"), named("mcp__brain_ui__", "mcp__brain-ui__")]).toEqual([
      true,
      true,
    ]);
    for (const spelled of ["", "mcp__brain-ui__", "mcp__brain_ui__"])
      expect(named(spelled), `UNDECLARED ${spelled}`).toBe(true);
    expect([named("", null), named("", "nestor_"), named("nestor_")]).toEqual([
      false,
      false,
      false,
    ]);
  });

  test("keeps its own answer when another row asks with the same ID", () => {
    const other = { ...ask("sail"), output: JSON.stringify({ answers: { x: "Scheria" } }) };
    const source = [reply([...oars(80), ask("sail")]), prompt(), reply([...oars(80), other])];
    const { rows } = send(source);
    expect([rows[0], rows[2]].map((row) => row!.toolCalls.at(-1))).toEqual([ask("sail"), other]);
  });
});

describe("the bytes of a long row", () => {
  /** A row of exactly `size` bytes, with the question last. */
  const sized = (size: number) => {
    const source = reply([...oars(80, 4_000), ask("sail")], "漢");
    source.content += "x".repeat(size - bytes(source));
    return source;
  };
  test("a row at the budget is sent as recorded, and one byte more keeps the question", () => {
    const whole = sized(ROW_BYTES);
    expect(bytes(whole)).toBe(ROW_BYTES);
    const sent = send([whole]);
    expect(sent.raw, "UNCUT_BYTES").toEqual([
      JSON.stringify({ type: "session_history", sessionId: SESSION, messages: [whole] }),
    ]);
    const over = sized(ROW_BYTES + 1);
    const [row] = send([over]).rows;
    expect(row!.toolCalls.at(-1), "QUESTION").toEqual(ask("sail"));
    expect(bytes(row)).toBeLessThanOrEqual(ROW_BYTES);
  });

  for (const [name, letter] of [
    ["one byte each", "x"],
    ["several bytes each", "漢"],
    ["escaped", "\n"],
  ] as const)
    test(`an exchange that just fits is kept, and one byte more is not, ${name}`, () => {
      // The text is JSON in an output, which is JSON in the row.
      const letters = Math.floor(385_000 / (bytes(JSON.stringify(letter.repeat(100))) / 100));
      const source = (pad: number) =>
        reply([...oars(80), ask("sail", "ask_user", "", letter.repeat(letters) + "y".repeat(pad))]);
      const kept = (pad: number) => send([source(pad)]).rows[0]!;
      let [last, tooLong] = [0, 40_000];
      expect(idsOf(kept(last)), "FITS").toContain("sail");
      while (tooLong - last > 1) {
        const pad = Math.floor((last + tooLong) / 2);
        if (idsOf(kept(pad)).includes("sail")) last = pad;
        else tooLong = pad;
      }
      const full = kept(last);
      expect(bytes(full), "EXACTLY_FULL").toBe(ROW_BYTES);
      expect(full.toolCalls, "WHOLE").toEqual([source(last).toolCalls.at(-1)!]);
      expect(omitted(full), "ONLY_THE_QUESTION").toEqual([80, 0]);
      const over = kept(last + 1);
      expect(idsOf(over), "TOO_LONG").not.toContain("sail");
      expect(omitted(over)[1], "COUNTED").toBe(1);
      expectSound(over, source(last + 1));
    });

  test("a frame with large metadata leaves the question less room, and keeps it", () => {
    const stateRoom = {
      observedAt: "2026-07-12T00:00:00.000Z",
      notes: Array.from({ length: 4_000 }, () => "n".repeat(50)),
    };
    const raw: string[] = [];
    sendSessionHistory(
      { send: (data: string) => void raw.push(data) } as never,
      SESSION,
      [reply([...oars(80), ask("sail")])],
      stateRoom as never,
    );
    expect(Buffer.byteLength(raw[0]!)).toBeLessThanOrEqual(FRAME_BYTES);
    const [row] = (JSON.parse(raw[0]!) as ServerSessionHistory).messages;
    expect(bytes(row), "LESS_ROOM").toBeLessThan(FRAME_BYTES - bytes(stateRoom));
    expect(row!.toolCalls.at(-1), "QUESTION").toEqual(ask("sail"));
  });
});

describe("more questions than a row has room for", () => {
  const long = (id: string, size: number) => ask(id, "ask_user", "", "漢".repeat(size / 3));

  test("the earliest that fit are kept, and the others are counted", () => {
    const asks = ["one", "two", "three", "four"].map((id) => long(id, 150_000));
    const calls = oars(80);
    for (const [at, one] of asks.entries()) calls.splice(20 * (at + 1) + at, 0, one);
    const source = reply(calls);
    const [row] = send([source]).rows;
    expectSound(row!, source);
    expect(row!.toolCalls.filter((call) => call.name === "ask_user")).toEqual(asks.slice(0, 2));
    expect(omitted(row!)[1], "OMITTED_QUESTIONS").toBe(2);
  });

  test("one that is longer than a row leaves the room to the next ones", () => {
    const calls = [...oars(80), long("one", 600_000), long("two", 90_000), ask("three")];
    const source = reply(calls);
    const [row] = send([source]).rows;
    expectSound(row!, source);
    expect(row!.toolCalls.slice(-2)).toEqual(calls.slice(-2));
    expect(omitted(row!)[1], "OMITTED_QUESTIONS").toBe(1);
  });

  test("an answer that is cut is withheld, and a question that is cut is left out", () => {
    const answer = send([reply([long("one", 600_000)])]).rows[0]!;
    expect(answer.toolCalls, "WITHHELD").toEqual([
      { id: "one", name: "ask_user", input: ASKS.ask_user.input, outputCut: true },
    ]);
    expect(omitted(answer)).toEqual([0, 0]);
    const asked = { ...ask("one"), input: { questions: [{ question: "w".repeat(600_000) }] } };
    const question = send([reply([asked, oar(1)])]).rows[0]!;
    expect(idsOf(question), "NOT_HALF_A_QUESTION").toEqual(["oar-1"]);
    expect(omitted(question)).toEqual([1, 1]);
  });

  test("a question without an answer has no priority, and is counted", () => {
    const asks: Call[] = [
      { ...ask("dismissed"), output: "User dismissed", isError: true },
      { ...ask("failed"), isError: true },
      { ...ask("deferred"), output: JSON.stringify(ASK_DEFERRED_PAYLOAD) },
      { ...ask("open"), output: undefined },
    ];
    const source = reply([...oars(80), ...asks]);
    const [row] = send([source]).rows;
    expect(idsOf(row!)).toEqual(idsOf(source).slice(0, 64));
    expect(omitted(row!)).toEqual([20, 4]);
  });

  test("a long row without a question is cut as before", () => {
    const [row] = send([reply(oars(80))]).rows;
    expect(idsOf(row!)).toEqual(idsOf(reply(oars(64))));
    expect(row!.content).toBe("Oars out.\n…[16 tool calls elided]");
  });
});

describe("the other ways a history is sent", () => {
  const long = reply([...oars(80), ask("sail")]);
  const sail = (rows: SessionHistoryMessage[]) =>
    rows.flatMap((row) => row.toolCalls.filter((call) => call.id === "sail"));

  test("compact rows restore to the whole ones, over several frames", () => {
    const text = "Sail past the Sirens with wax in every ear but mine.";
    const history = [0, 1, 2].flatMap((i) => [
      prompt(`Row ${i}`),
      reply(long.toolCalls, `${i} ${text}`),
    ]);
    const plain = send(history);
    const compact = send(history, { compact: true });
    expect(plain.frames.length, "SEVERAL_FRAMES").toBeGreaterThan(1);
    expect(compact.raw.join("").length, "COMPACT").toBeLessThan(plain.raw.join("").length);
    expect(compact.rows).toEqual(plain.rows);
    expect(sail(plain.rows)).toEqual([ask("sail"), ask("sail"), ask("sail")]);
  });

  test("the digest is over the rows as sent, and proves them", () => {
    const history = [prompt(), long];
    const first = send(history, { resume: {} });
    const hash = createHash("sha256").update(historyDigestSession(SESSION));
    for (const row of first.rows) hash.update(historyDigestRow(row));
    const headDigest = hash.digest("hex");
    expect(first.frames[0]!.headDigest).toBe(headDigest);
    const resume = { sinceIndex: 2, headDigest };
    expect(send(history, { resume }).frames).toMatchObject([{ unchanged: true, messages: [] }]);
    const grown = send([...history, prompt("Row on")], { resume });
    expect(grown.frames).toMatchObject([{ incremental: true, startIndex: 2 }]);
  });

  test("pages keep their bounds, and a proven one is added above", () => {
    // The long row is on the older page, and another on the newest.
    const history = Array.from({ length: 300 }, (_, i) =>
      i === 150 || i === 250 ? long : i % 2 ? reply([], `Oar ${i}`) : prompt(`Row ${i}`),
    );
    const page = (more: object) =>
      send(history, {}, {
        type: "session_resume",
        sessionId: SESSION,
        limit: 100,
        ...more,
      } as never);
    const newest = page({ pageId: "one" });
    expect(newest.frames[0]).toMatchObject({ mode: "replace", startIndex: 200, hasMore: true });
    expect(newest.rows).toHaveLength(100);
    const { rangeDigest } = newest.frames[0]!;
    const older = page({ pageId: "two", beforeIndex: 200, rangeDigest });
    expect(older.frames[0]).toMatchObject({ mode: "prepend", startIndex: 100 });
    expect(older.rows).toHaveLength(100);
    expect([sail(newest.rows), sail(older.rows)]).toEqual([[ask("sail")], [ask("sail")]]);
    expect(page({ pageId: "one" }).raw, "SAME_AGAIN").toEqual(newest.raw);
  });
});
