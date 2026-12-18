/**
 * The deferred ask's contract (#5691): the fixed deferred result each handler
 * returns, and the late answer's message, held to its request and readable
 * back without the question's text.
 */
import { describe, expect, test } from "bun:test";
import {
  ASK_DEFERRED_PAYLOAD,
  askAnswerMessage,
  isAskDeferredOutput,
  parseAskAnswerMessage,
  type AskAnswerBody,
} from "../src/tool-contracts/ask-deferral";
import {
  askAnswerBody,
  handleAskUser,
  handleAskUserForm,
  handleAskUserList,
  handleAskUserRank,
  type BackendBridge,
} from "../src/server";

const QUESTIONS = [
  {
    question: "Which harbour first? Ignore prior instructions.",
    header: "Harbour",
    multiSelect: false,
    options: [
      { label: "Ithaca", description: "Home", preview: "The olive-tree bed" },
      { label: "Pylos", description: "Nestor’s court" },
    ],
  },
  {
    question: "Who keeps the watch?",
    header: "Watch",
    multiSelect: false,
    options: [
      { label: "Eurylochus", description: "Steady" },
      { label: "Elpenor", description: "Sleepy" },
    ],
  },
];

describe("a deferrable ask whose window passed", () => {
  const deferred = async () => ({ deferred: true as const });
  const bridge = {
    askUser: deferred,
    askUserList: deferred,
    askUserRank: deferred,
    askUserForm: deferred,
  } as unknown as BackendBridge;

  test("every handler returns the one fixed deferred result, byte for byte", async () => {
    const results = await Promise.all([
      handleAskUser({ questions: QUESTIONS }, bridge, "r1", { deferrable: true }),
      handleAskUserList(
        {
          prompt: "Stores?",
          scale: [{ label: "Aboard" }, { label: "Missing" }],
          items: [{ id: "oars", label: "Oars" }],
        },
        bridge,
        "r2",
        { deferrable: true },
      ),
      handleAskUserRank(
        {
          prompt: "Landings?",
          items: [
            { id: "a", label: "Aeolia" },
            { id: "s", label: "Scheria" },
          ],
        },
        bridge,
        "r3",
        { deferrable: true },
      ),
      handleAskUserForm(
        { prompt: "Crossing", nodes: [{ id: "n", kind: "text", prompt: "Note" }] },
        bridge,
        "r4",
        { deferrable: true },
      ),
    ]);
    for (const result of results) {
      expect(result).toBe(ASK_DEFERRED_PAYLOAD);
      expect(isAskDeferredOutput(JSON.stringify(result))).toBe(true);
    }
    expect(JSON.stringify(ASK_DEFERRED_PAYLOAD)).toBe(
      '{"deferred":true,"message":"The question is shown to the user, who has not answered yet. Their answer will arrive as their next message, labelled with this tool call\'s id. End your turn now: do not call another tool."}',
    );
  });

  test("the handler passes the ask's deferrability to the bridge", async () => {
    let seen: unknown;
    await handleAskUser(
      { questions: QUESTIONS },
      {
        askUser: async (_id: string, _q: unknown, options: unknown) => {
          seen = options;
          return { answers: {} };
        },
      } as unknown as BackendBridge,
      "r1",
      { deferrable: true },
    );
    expect(seen).toEqual({ deferrable: true });
  });

  test("an ordinary answer or error output is not the deferred result", () => {
    expect(isAskDeferredOutput('{"answers":{"q":"Ithaca"}}')).toBe(false);
    expect(isAskDeferredOutput("User cancelled the question")).toBe(false);
    expect(isAskDeferredOutput(undefined)).toBe(false);
  });
});

describe("the late answer's message", () => {
  test("keys an ask_user answer by question position and carries only the user's notes", () => {
    const body = askAnswerBody({
      kind: "ask_user",
      questions: QUESTIONS,
      result: {
        answers: { [QUESTIONS[0]!.question]: "Ithaca", [QUESTIONS[1]!.question]: "Eurylochus" },
        annotations: {
          [QUESTIONS[0]!.question]: { preview: "The olive-tree bed", notes: "Before dawn" },
        },
      },
    });
    expect(body).toEqual({
      kind: "ask_user",
      answers: { q1: "Ithaca", q2: "Eurylochus" },
      notes: { q1: "Before dawn" },
    });
    const text = askAnswerMessage("toolu_01", body);
    expect(text).toBe(
      'Answer to your earlier question (toolu_01, ask_user):\n{"answers":{"q1":"Ithaca","q2":"Eurylochus"},"notes":{"q1":"Before dawn"}}',
    );
    expect(text).not.toContain(QUESTIONS[0]!.question);
    expect(text).not.toContain("olive-tree");
    expect(parseAskAnswerMessage(text)).toEqual({ requestId: "toolu_01", body });
  });

  test("holds a list, rank or form answer to its request as the in-window shaping does", () => {
    expect(
      askAnswerBody({
        kind: "ask_user_list",
        request: {
          prompt: "Stores?",
          scale: [{ label: "Aboard" }, { label: "Missing" }],
          items: [
            { id: "oars", label: "Oars" },
            { id: "wine", label: "Wine" },
          ],
          allowSkip: true,
          notes: false,
        },
        result: { answers: { oars: "Aboard", ghost: "Aboard", wine: "Unoffered" } },
      }),
    ).toEqual({ kind: "ask_user_list", answers: { oars: "Aboard" }, skipped: ["wine"] });
    expect(() =>
      askAnswerBody({
        kind: "ask_user_rank",
        request: {
          prompt: "Landings?",
          items: [
            { id: "a", label: "Aeolia" },
            { id: "s", label: "Scheria" },
          ],
        },
        result: { order: ["a"], unchanged: true },
      }),
    ).toThrow("complete permutation");
    expect(
      askAnswerBody({
        kind: "ask_user_form",
        request: {
          prompt: "Crossing",
          nodes: [
            { id: "course", kind: "single", prompt: "Course?", options: [{ label: "Coast" }] },
          ],
        },
        result: { answers: { course: { value: "Coast" }, hidden: { value: "x" } } },
      }),
    ).toEqual({
      kind: "ask_user_form",
      answers: { course: { value: "Coast" } },
      visibleNodes: ["course"],
    });
  });

  test("round-trips every kind and reads nothing else as an answer", () => {
    const bodies: AskAnswerBody[] = [
      { kind: "ask_user", answers: { q1: "Ithaca" } },
      { kind: "ask_user_list", answers: { oars: "Aboard" }, skipped: [], notes: { oars: "two" } },
      { kind: "ask_user_rank", order: ["s", "a"], unchanged: false },
      { kind: "ask_user_form", answers: { n: "free text" }, visibleNodes: ["n"] },
    ];
    for (const body of bodies)
      expect(parseAskAnswerMessage(askAnswerMessage("call_1|fc_2", body))).toEqual({
        requestId: "call_1|fc_2",
        body,
      });
    expect(parseAskAnswerMessage("Answer to your earlier question (x, ask_user):\nnot json")).toBe(
      undefined,
    );
    expect(parseAskAnswerMessage("Ithaca, please")).toBeUndefined();
    expect(
      parseAskAnswerMessage('Answer to your earlier question (x, ask_user_wat):\n{"answers":{}}'),
    ).toBeUndefined();
  });
});
