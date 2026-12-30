/**
 * How a drawn answer is split at the end of the steps that the host keeps above
 * it (#577), and made whole again for the next chunk of the replay. What the
 * page draws of it is in `failed-turn-replay.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  afterPublishedSteps,
  splitAnswer,
  takeBack,
  withPublishedSteps,
} from "../src/stores/chat-slices/published-steps.js";
import type { ChatMessage } from "../src/stores/chat-state.js";

let made = 0;
const it = (content: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `row-${++made}`,
  role: "assistant",
  content,
  parts: content ? [{ kind: "text", text: content }] : [],
  toolCalls: [],
  isStreaming: false,
  timestamp: 0,
  ...more,
});
const tool = (id: string) =>
  ({ id, name: "Bash", input: { command: id }, status: "done" }) as never;
const exchange = (requestId: string) => ({ requestId, questions: [] }) as never;

describe("an answer split at the steps the host keeps above it", () => {
  const whole = () =>
    it("Heave.Row.", {
      thinking: "Wind. Tide.",
      parts: [
        { kind: "thinking", text: "Wind. " },
        { kind: "text", text: "Heave." },
        { kind: "tool", toolIndex: 0 },
        { kind: "tool", toolIndex: 1 },
        { kind: "thinking", text: "Tide." },
        { kind: "tool", toolIndex: 2 },
        { kind: "text", text: "Row." },
      ],
      toolCalls: [tool("sail"), tool("port"), tool("oars")],
      askUserExchanges: [exchange("port"), exchange("oars")],
    });
  const step = () => it("Heave.", { thinking: "Wind. ", toolCalls: [tool("sail"), tool("port")] });

  test("has only what is below the steps, and is whole again with what they hold", () => {
    const live = whole();
    const split = splitAnswer(live, [], [step()], it("Row."))!;
    expect(split.row).toMatchObject({
      id: live.id,
      content: "Row.",
      thinking: "Tide.",
      toolCalls: [{ id: "oars" }],
      askUserExchanges: [{ requestId: "oars" }],
      parts: [
        { kind: "thinking", text: "Tide." },
        { kind: "tool", toolIndex: 0 },
        { kind: "text", text: "Row." },
      ],
    });
    expect(withPublishedSteps(split.row, split.published)).toEqual(live);
    expect(split.row).toEqual(afterPublishedSteps(live, [step()]));
  });

  test("is whole again with what it said since", () => {
    const { row, published } = splitAnswer(whole(), [], [step()], it("Row."))!;
    const more = {
      ...row,
      content: "Row. Rest.",
      parts: [...row.parts.slice(0, -1), { kind: "text" as const, text: "Row. Rest." }],
    };
    expect(withPublishedSteps(more, published).content).toBe("Heave.Row. Rest.");
    expect(withPublishedSteps(row)).toBe(row);
  });

  test("has no thinking and no question when it had none", () => {
    const live = it("Heave.Row.");
    const { row, published } = splitAnswer(live, [], [it("Heave.")], it("Row."))!;
    const again = withPublishedSteps(row, published);
    expect(again.content).toBe(live.content);
    expect(again.thinking).toBeUndefined();
    expect(again.askUserExchanges).toBeUndefined();
  });

  /** What is left of the drawn row; nothing when it does not say what the host says. */
  const cases: Record<
    string,
    [row: string, above: string[], steps: string[], last: string | undefined, left?: string]
  > = {
    "the same as the host": ["Heave.Row.", [], ["Heave."], "Row.", "Row."],
    "behind the host": ["Heave.", [], ["Heave."], "Row.", ""],
    "in the middle of a step": ["Hea", [], ["Heave."], "Row.", ""],
    "ahead of the host": ["Heave.Row. Rest.", [], ["Heave."], "Row.", "Row. Rest."],
    "white space where the host has none": ["Heave.\n\nRow.", [], ["Heave."], "Row.", "Row."],
    "white space that the host has too": ["Heave. Row.", [], ["Heave."], " Row.", " Row."],
    "white space in a step": ["He ave.Row.", [], ["Heave."], "Row.", "Row."],
    "its start is missing, and the host has the rest": ["ve.Row.", [], ["Heave."], "Row.", ""],
    "a part of a step is missing, and it is ahead": [
      "Hve.Row. Rest.",
      [],
      ["Heave."],
      "Row.",
      "Row. Rest.",
    ],
    "another answer": ["Anchor.", [], ["Heave."], "Row."],
    "another answer with the same last words": ["Anchor.Row.", [], ["Heave."], "Row."],
    "a row above it has the first step": [
      "Row.Rest.",
      ["Heave."],
      ["Heave.", "Row."],
      "Rest.",
      "Rest.",
    ],
    "a row above it has more than the steps": ["Rest.", ["Heave.Row."], ["Heave."], "Row.Rest."],
    "a part is missing, and nothing says how the host goes on": [
      "Hve.Row.",
      [],
      ["Heave.", "Row."],
      undefined,
    ],
    "all steps are above it": ["Heave.Row. Rest.", [], ["Heave.", "Row."], undefined, "Rest."],
  };
  for (const [name, [text, above, steps, last, left]] of Object.entries(cases))
    test(name, () => {
      const rows = (texts: string[]) => texts.map((one) => it(one));
      const split = splitAnswer(
        it(text),
        rows(above),
        rows(steps),
        last === undefined ? undefined : it(last),
      );
      expect(split?.row.content).toBe(left as string);
    });
});

describe("the words of a running turn that went to another turn's answer", () => {
  const live = (text: string, hostRow?: ChatMessage) =>
    it(`dawn.${text}`, {
      parts: [
        { kind: "text", text: "dawn." },
        { kind: "tool", toolIndex: 0 },
        ...(text ? [{ kind: "text" as const, text }] : []),
      ],
      toolCalls: [tool("oars")],
      hostRow,
    });

  test("are taken back, with its tools, and the host's row is as it was", () => {
    const host = it("dawn.", { fromHistory: true });
    const row = live("Heave.", host);
    const { restored, own } = takeBack(row, [])!;
    expect(restored).toEqual({ ...host, id: row.id });
    expect(own).toMatchObject({ content: "Heave.", toolCalls: [{ id: "oars" }] });
    expect(own.hostRow).toBeUndefined();
  });

  for (const [name, answer, left] of [
    ["all", ["Heave.\n", "Row."], ""],
    ["more than all", ["Heave.", "Row. Rest."], ""],
    ["all, spaced and split in another way", ["Heave.\n", "Row. Rest."], ""],
    ["the start", ["Heave."], "Row."],
    ["other words", ["Aye."], "Heave.Row."],
  ] as const)
    test(`lack what the host has of them by now (${name})`, () => {
      const row = live("Heave.Row.", it("dawn."));
      expect(
        takeBack(
          row,
          answer.map((text) => it(text)),
        )!.own.content,
      ).toBe(left);
    });

  test("stay when nothing says what the host had there", () => {
    expect(takeBack(live("Heave."), [])).toBeUndefined();
    expect(takeBack(live("Heave.", it("Set sail.")), [])).toBeUndefined();
  });
});
