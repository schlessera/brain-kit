/**
 * What a history replay does with a turn that failed on this page and that the
 * host's history does not hold (#577). The store is real; `history` stands in
 * for the host's rows as the frame handler hands them over. The client's side
 * is in `session-readiness.test.ts`, the browser's in
 * `connection-diagnostics-runtime.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { claimPrompt } from "../src/stores/chat-slices/claimed-prompts.js";
import {
  answersAbove,
  keepUnsaved,
  pairTurns,
  timesAsked,
  turnsIn,
  withItsPrompt,
  withoutUnsaved,
} from "../src/stores/chat-slices/unsaved-failures.js";
import type { ChatMessage } from "../src/stores/chat-state.js";

const VOYAGE = "odysseus-voyage";
const ASK = "Set sail for Scylla";
const NO_CREW = { errorClass: "worker_host", message: "No crew" };
let root: BrainUiRoot;
beforeEach(() => {
  root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
});
afterEach(() => root.dispose());

const chat = () => root.stores.chat.getState();
let saved = 0;
const row = (role: ChatMessage["role"], content: string, more = {}): ChatMessage => ({
  id: `saved-${++saved}`,
  fromHistory: true,
  role,
  content,
  parts: content ? [{ kind: "text", text: content }] : [],
  toolCalls: [],
  isStreaming: false,
  timestamp: 0,
  ...more,
});
const you = (text: string, more = {}) => row("user", text, more);
const it = (text: string, more = {}) => row("assistant", text, more);
/** A replay's chunks, up to the status that ends it. */
function replay(chunks: ChatMessage[][], running = false) {
  chunks.forEach((rows, at) =>
    at ? chat().appendMessages(VOYAGE, rows) : chat().setMessages(VOYAGE, rows),
  );
  chat().finishHistoryReplay(VOYAGE, running);
  apart();
}
/** No two drawn rows are one to the page. */
function apart() {
  const ids = chat().buffers[VOYAGE]!.messages.map((m) => m.id);
  expect(new Set(ids).size, "rows with an id of their own").toBe(ids.length);
}
/** A replay while the turn with this name runs. */
function replayDuring(turnId: string, rows: ChatMessage[], cut = 0) {
  chat().setMessages(VOYAGE, cut ? rows.slice(0, cut) : rows);
  if (cut) chat().appendMessages(VOYAGE, rows.slice(cut));
  chat().finishHistoryReplay(VOYAGE, true, turnId);
  apart();
}
/** The page sends a message, and its turn fails after saying `words`. */
function fail(text = ASK, turnId = "scylla-turn", words = "") {
  chat().addUserMessage(VOYAGE, text);
  chat().startAssistantMessage(VOYAGE);
  if (words) chat().appendText(VOYAGE, words);
  chat().failAssistantMessage(VOYAGE, NO_CREW, turnId);
}
/** The page sends a message, and its turn answers it. */
function answered(text: string, words: string) {
  chat().addUserMessage(VOYAGE, text);
  chat().startAssistantMessage(VOYAGE);
  chat().appendText(VOYAGE, words);
  chat().finishAssistantMessage(VOYAGE);
}
const drawn = () =>
  chat().buffers[VOYAGE]!.messages.map((m) => `${m.content}${m.failure ? "!" : ""}`);
const news = () => [
  you("What news from home?"),
  it("Penelope still weaves.", { turnId: "news-turn" }),
];
/** The older rows this page has not read yet. */
const PAGE = { startIndex: 2, totalMessages: 4 } as never;
const NEWS = ["What news from home?", "Penelope still weaves."];

describe("a failed turn the history does not hold", () => {
  beforeEach(() => replay([news()]));

  test("stays between the turns it was sent between, through later replays", () => {
    fail();
    answered("And the tide?", "It turns.");
    const later = () => [...news(), you("And the tide?"), it("It turns.")];
    const all = [...NEWS, ASK, "!", "And the tide?", "It turns."];
    replay([later()]);
    expect(drawn()).toEqual(all);
    const ids = chat().buffers[VOYAGE]!.messages.map((m) => m.id);
    replay([later()]);
    replay([later().slice(0, 2), later().slice(2)]);
    expect(drawn()).toEqual(all);
    expect(chat().buffers[VOYAGE]!.messages.map((m) => m.id)).toEqual(ids);
  });

  test("keeps its place when the host stores the answers before it in steps", () => {
    fail();
    const steps = [you("What news from home?"), it("Penelope still"), it(" weaves.")];
    replay([steps]);
    expect(drawn()).toEqual(["What news from home?", "Penelope still", " weaves.", ASK, "!"]);
    replay([[...steps, you("And the tide?"), it("It turns.")]]);
    expect(drawn().slice(3)).toEqual([ASK, "!", "And the tide?", "It turns."]);
  });

  test("stays above a running answer, which is drawn once", () => {
    fail();
    chat().addUserMessage(VOYAGE, "And the tide?");
    chat().startAssistantMessage(VOYAGE);
    chat().appendText(VOYAGE, "It tu");
    replay([[...news(), you("And the tide?")]], true);
    chat().appendText(VOYAGE, "rns.");
    expect(drawn()).toEqual([...NEWS, ASK, "!", "And the tide?", "It turns."]);
    expect(chat().buffers[VOYAGE]!.isStreaming).toBe(true);
  });

  test("is not taken for the same words sent again later", () => {
    fail();
    answered(ASK, "She is near.");
    replay([[...news(), you(ASK), it("She is near.")]]);
    expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, "She is near."]);
  });

  test("survives a replay that never ended, with its picture", () => {
    const revoke = spyOn(URL, "revokeObjectURL");
    try {
      const picture = [{ previewUrl: "blob:scylla", name: "scylla.png" }] as never;
      chat().addUserMessage(VOYAGE, ASK, "typed", picture);
      chat().failAssistantMessage(VOYAGE, NO_CREW, "scylla-turn");
      const later = () => [...news(), you("And the tide?"), it("It turns.")];
      chat().setMessages(VOYAGE, later());
      replay([later()]);
      expect(drawn()).toEqual([...NEWS, ASK, "!", "And the tide?", "It turns."]);
      expect(revoke).not.toHaveBeenCalled();
    } finally {
      revoke.mockRestore();
    }
  });

  test("keeps its picture through a replay in chunks", () => {
    const revoke = spyOn(URL, "revokeObjectURL");
    try {
      const picture = [{ previewUrl: "blob:scylla", name: "scylla.png" }] as never;
      chat().addUserMessage(VOYAGE, ASK, "typed", picture);
      chat().failAssistantMessage(VOYAGE, NO_CREW, "scylla-turn");
      replay([news(), [you("And the tide?"), it("It turns.")]]);
      expect(drawn()).toEqual([...NEWS, ASK, "!", "And the tide?", "It turns."]);
      expect(revoke).not.toHaveBeenCalled();
    } finally {
      revoke.mockRestore();
    }
  });

  test("stays when the page it is on is read again with the older rows", () => {
    chat().setMessages(VOYAGE, news(), PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    fail();
    chat().applyOlderHistory(VOYAGE, [you("Who sails?"), it("Odysseus."), ...news()], true);
    expect(drawn()).toEqual(["Who sails?", "Odysseus.", ...NEWS, ASK, "!"]);
  });

  test("does not hold a running answer back once later chunks pass it", () => {
    fail();
    chat().addUserMessage(VOYAGE, "And the tide?");
    chat().startAssistantMessage(VOYAGE);
    chat().appendText(VOYAGE, "It turns. It");
    replay([[...news(), you("And the tide?"), it("It turns.")], [you("When?")], [it("At dawn.")]]);
    expect(drawn()).toEqual([...NEWS, ASK, "!", "And the tide?", "It turns.", "When?", "At dawn."]);
  });

  test("keeps both failures of a turn that went on after its first", () => {
    fail(ASK, "scylla-turn", "The oars");
    chat().startAssistantMessage(VOYAGE, "scylla-turn");
    chat().appendText(VOYAGE, "bite.");
    chat().failAssistantMessage(VOYAGE, NO_CREW, "scylla-turn");
    replay([news()]);
    expect(drawn()).toEqual([...NEWS, ASK, "The oars!", "bite.!"]);
  });

  test("a failure that arrives during the replay stays too", () => {
    chat().addUserMessage(VOYAGE, ASK);
    chat().startAssistantMessage(VOYAGE);
    chat().setMessages(VOYAGE, news());
    chat().failAssistantMessage(VOYAGE, NO_CREW, "scylla-turn");
    chat().finishHistoryReplay(VOYAGE, false);
    expect(drawn()).toEqual([...NEWS, ASK, "!"]);
  });

  test("is gone with its conversation", () => {
    fail();
    root.stores.chat.setState({ buffers: {} });
    replay([news()]);
    expect(drawn()).toEqual(NEWS);
  });
});

describe("a turn that failed before the page had any history", () => {
  test("goes below the history that arrives, and above what was sent after it", () => {
    fail();
    replay([news()]);
    expect(drawn()).toEqual([...NEWS, ASK, "!"]);
    answered("And the tide?", "It turns.");
    replay([[...news(), you("And the tide?"), it("It turns.")]]);
    expect(drawn()).toEqual([...NEWS, ASK, "!", "And the tide?", "It turns."]);
  });

  test("goes above the first message both have", () => {
    fail();
    answered("And the tide?", "It turns.");
    replay([[...news(), you("And the tide?"), it("It turns.")]]);
    expect(drawn()).toEqual([...NEWS, ASK, "!", "And the tide?", "It turns."]);
  });
});

describe("a failed turn the history does hold", () => {
  beforeEach(() => replay([news()]));

  for (const named of [true, false])
    test(`is drawn once, with its failure (${named ? "named" : "unnamed"})`, () => {
      fail(ASK, "scylla-turn", "The oars");
      const turn = named ? { turnId: "scylla-turn" } : {};
      replay([[...news(), you(ASK), it("The oars bite.", turn)]]);
      expect(drawn()).toEqual([...NEWS, ASK, "The oars bite.!"]);
    });

  test("shows the host's account of the failure once there is one", () => {
    fail();
    const failure = { errorClass: "overloaded", message: "The crew is asleep" };
    replay([[...news(), you(ASK), it("", { turnId: "scylla-turn", failure })]]);
    expect(chat().buffers[VOYAGE]!.messages.at(-1)!.failure).toEqual(failure);
    replay([news()]);
    expect(drawn(), "history owns it now, and dropped it").toEqual(NEWS);
  });

  test("keeps the failure under a message whose answer is not stored", () => {
    fail(ASK, "scylla-turn", "The oars");
    replay([[...news(), you(ASK)]], true);
    expect(drawn()).toEqual([...NEWS, ASK, "The oars!"]);
    replay([[...news(), you(ASK), you("And the tide?"), it("It turns.")]]);
    expect(drawn()).toEqual([...NEWS, ASK, "The oars!", "And the tide?", "It turns."]);
  });

  test("recognizes its named turn under a message the host worded otherwise", () => {
    fail(ASK, "scylla-turn", "The oars");
    replay([[...news(), you("[picture]"), it("The oars bite.", { turnId: "scylla-turn" })]]);
    expect(drawn()).toEqual([...NEWS, "[picture]", "The oars bite.!"]);
  });

  test("leaves the host's own word on how it stopped alone", () => {
    fail(ASK, "scylla-turn", "The oars");
    const runtimeNotice = { reason: "aborted" } as never;
    replay([[...news(), you(ASK), it("The oars", { turnId: "scylla-turn", runtimeNotice })]]);
    expect(drawn()).toEqual([...NEWS, ASK, "The oars"]);
  });

  test("goes with a message the host dropped", () => {
    replay([[...news(), you(ASK)]], true);
    chat().failAssistantMessage(VOYAGE, NO_CREW, "scylla-turn");
    expect(drawn()).toEqual([...NEWS, ASK, "!"]);
    replay([[you("And the tide?"), it("It turns.")]]);
    expect(drawn()).toEqual(["And the tide?", "It turns."]);
  });

  test("puts no failure on another turn's answer", () => {
    fail();
    replay([[...news(), you(ASK), it("She is near.", { turnId: "retry-turn" })]]);
    expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, "She is near."]);
  });

  test("recognizes a long message the host shortened", () => {
    const long = `${ASK} ${"row ".repeat(40)}`;
    fail(long);
    const short = `${long.slice(0, 30)}\n…[${long.length - 30} chars elided]`;
    replay([[...news(), you(short), it("The oars bite.")]]);
    expect(drawn()).toEqual([...NEWS, long, "The oars bite.!"]);
  });
});

describe("another client's failed turn", () => {
  beforeEach(() => replay([news()]));

  test("keeps its failure where it happened", () => {
    chat().failAssistantMessage(VOYAGE, NO_CREW, "tide-turn");
    replay([news()]);
    expect(drawn()).toEqual([...NEWS, "!"]);
    replay([[...news(), you("And the tide?")]], true);
    expect(drawn(), "under the message the page learns only now").toEqual([
      ...NEWS,
      "And the tide?",
      "!",
    ]);
  });

  test("is not drawn twice when history brings its message and its text", () => {
    chat().startAssistantMessage(VOYAGE, "tide-turn");
    chat().appendText(VOYAGE, "It tu");
    chat().failAssistantMessage(VOYAGE, NO_CREW, "tide-turn");
    replay([[...news(), you("And the tide?"), it("It turns")]], true);
    expect(drawn()).toEqual([...NEWS, "And the tide?", "It turns!"]);
  });
});

/** Every way to cut the host's rows into a replay's chunks. */
function cuts(rows: ChatMessage[]): ChatMessage[][][] {
  return Array.from({ length: 2 ** Math.max(0, rows.length - 1) }, (_, mask) =>
    rows.reduce<ChatMessage[][]>(
      (chunks, next, at) => {
        if (at && mask & (1 << (at - 1))) chunks.push([]);
        chunks.at(-1)!.push(next);
        return chunks;
      },
      [[]],
    ),
  );
}

describe("a running answer that the host has in several rows, below a failed one", () => {
  const TIDE = "And the tide?";
  const tool = { id: "row", name: "Bash", input: {}, status: "done" };
  const stored = () => [
    ...news(),
    you(ASK),
    you(TIDE),
    it("Heave.", {
      toolCalls: [tool],
      parts: [
        { kind: "text", text: "Heave." },
        { kind: "tool", toolIndex: 0 },
      ],
    }),
    it("Row."),
    it("Rest."),
  ];
  for (let cut = 0; cut < cuts(stored()).length; cut++)
    test(`is drawn once whichever chunks bring it (${cut})`, () => {
      replay([news()]);
      fail();
      chat().addUserMessage(VOYAGE, TIDE);
      chat().startAssistantMessage(VOYAGE);
      chat().appendText(VOYAGE, "Heave.");
      chat().startToolCall(VOYAGE, "row", "Bash");
      chat().appendText(VOYAGE, "Row.Rest. ");
      const above = [...NEWS, ASK, "!", TIDE];
      let text = "Rest. ";
      for (let n = 0; n < 2; n++) {
        cuts(stored())[cut]!.forEach((rows, at) => {
          if (at) chat().appendMessages(VOYAGE, rows);
          else chat().setMessages(VOYAGE, rows);
          // Its words go on between the chunks.
          chat().appendText(VOYAGE, "Hard. ");
          text += "Hard. ";
        });
        chat().finishHistoryReplay(VOYAGE, true, "tide-turn");
        apart();
        expect(drawn()).toEqual([...above, "Heave.", "Row.", text]);
        const rows = chat().buffers[VOYAGE]!.messages;
        expect(rows.flatMap(({ toolCalls }) => toolCalls.map(({ id }) => id))).toEqual(["row"]);
        expect(rows.at(-1)!.isStreaming).toBe(true);
      }
    });
  for (let cut = 0; cut < cuts(stored()).length; cut++)
    test(`keeps the rest of it with its failure, whichever chunks bring it (${cut})`, () => {
      replay([news()]);
      fail();
      chat().addUserMessage(VOYAGE, TIDE);
      chat().startAssistantMessage(VOYAGE);
      chat().appendText(VOYAGE, "Heave.");
      chat().startToolCall(VOYAGE, "row", "Bash");
      chat().appendText(VOYAGE, "Row.Rest.");
      replayDuring("tide-turn", stored());
      chat().appendText(VOYAGE, " Hard.");
      chat().failAssistantMessage(VOYAGE, NO_CREW, "tide-turn");
      for (let n = 0; n < 3; n++) {
        replay([...cuts(stored())[cut]!, [you("When?"), it("At dawn.")]]);
        const answer = ["Heave.", "Row.", "Rest.", "Hard.!"];
        expect(drawn()).toEqual([...NEWS, ASK, "!", TIDE, ...answer, "When?", "At dawn."]);
      }
    });
});

describe("the same words sent more than once, however the replay is cut", () => {
  const LONG = `${ASK} ${"row ".repeat(40)}`;
  const short = (text: string) => `${text.slice(0, 30)}\n…[${text.length - 30} chars elided]`;
  const [PART, TIDE, TURNS] = ["The oars", "And the tide?", "It turns."];
  const tide = () => [you(TIDE), it(TURNS)];
  /** What the page did, what the host holds of it, and what is drawn. */
  const cases: [string, () => void, () => ChatMessage[], string[]][] = [
    [
      "kept with part of its answer, then refused",
      () => (fail(ASK, "scylla-turn", PART), fail(ASK, "refused-turn")),
      () => [you(ASK), it(PART)],
      [ASK, `${PART}!`, ASK, "!"],
    ],
    [
      "refused, then kept with part of its answer",
      () => (fail(ASK, "refused-turn"), fail(ASK, "scylla-turn", PART)),
      () => [you(ASK), it(`${PART} bite.`)],
      [ASK, "!", ASK, `${PART} bite.!`],
    ],
    [
      "lost with part of its answer, then answered",
      () => (fail(ASK, "", PART), answered(ASK, "She is near.")),
      () => [you(ASK), it("She is near.")],
      [ASK, `${PART}!`, ASK, "She is near."],
    ],
    [
      "kept without an answer, then refused after another turn",
      () => (fail(), answered(TIDE, TURNS), fail(ASK, "refused-turn")),
      () => [you(ASK), ...tide()],
      [ASK, "!", TIDE, TURNS, ASK, "!"],
    ],
    [
      "refused, then kept without an answer after another turn",
      () => (fail(ASK, "refused-turn"), answered(TIDE, TURNS), fail()),
      () => [...tide(), you(ASK)],
      [ASK, "!", TIDE, TURNS, ASK, "!"],
    ],
    [
      "refused, answered, kept without its partial answer, refused",
      () => (fail(ASK, "a"), answered(ASK, "She is near."), fail(ASK, "b", PART), fail(ASK, "c")),
      () => [you(ASK), it("She is near."), you(ASK)],
      [ASK, "!", ASK, "She is near.", ASK, `${PART}!`, ASK, "!"],
    ],
    [
      "long, shortened by the host, and refused after another turn",
      () => (fail(LONG), answered(TIDE, TURNS), fail(LONG, "refused-turn")),
      () => [you(short(LONG)), ...tide()],
      [LONG, "!", TIDE, TURNS, LONG, "!"],
    ],
    [
      "refused, before a longer message the host shortened to the same words",
      () => (fail(LONG, "refused-turn"), fail(`${LONG}now`, "scylla-turn", PART)),
      () => [you(short(`${LONG}now`)), it(PART)],
      [LONG, "!", `${LONG}now`, `${PART}!`],
    ],
  ];
  for (const [name, act, stored, expected] of cases)
    test(name, () => {
      for (let cut = 0; cut < cuts([...news(), ...stored()]).length; cut++) {
        root.stores.chat.setState({ buffers: {} });
        replay([news()]);
        act();
        const chunks = () => cuts([...news(), ...stored()])[cut]!;
        const check = (when: string) => {
          expect(drawn(), `cut ${cut}, ${when}`).toEqual([...NEWS, ...expected]);
          const ids = chat().buffers[VOYAGE]!.messages.map((m) => m.id);
          expect(new Set(ids).size, `cut ${cut}, ids ${when}`).toBe(ids.length);
        };
        replay(chunks());
        check("first replay");
        // A replay that is lost after its first chunk, and the one after it.
        chat().setMessages(VOYAGE, chunks()[0]!);
        replay(chunks());
        check("after a lost replay");
        replay([[...news(), ...stored()]]);
        check("whole");
      }
    });

  test("a later replay corrects which of them the host has", () => {
    replay([news()]);
    fail(ASK, "refused-turn");
    chat().addUserMessage(VOYAGE, ASK);
    chat().startAssistantMessage(VOYAGE);
    replay([[...news(), you(ASK)]], true);
    expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, ""]);
    chat().appendText(VOYAGE, "She is near.");
    chat().finishAssistantMessage(VOYAGE);
    for (const chunks of cuts([...news(), you(ASK), it("She is near.")])) {
      replay(chunks);
      expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, "She is near."]);
    }
  });

  test("an answer that began belongs to the message the host has", () => {
    replay([news()]);
    fail(ASK, "refused-turn");
    chat().addUserMessage(VOYAGE, ASK);
    chat().startAssistantMessage(VOYAGE);
    chat().appendText(VOYAGE, "She is");
    replay([[...news(), you(ASK)]]);
    expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, "She is"]);
  });

  test("each keeps its own request, so that no unsent copy is drawn beside it", () => {
    const send = (requestId: string, words: string) => {
      chat().addUserMessage(VOYAGE, ASK, "typed", undefined, { requestId });
      chat().startAssistantMessage(VOYAGE);
      if (words) chat().appendText(VOYAGE, words);
      chat().failAssistantMessage(VOYAGE, NO_CREW, `${requestId}-turn`);
    };
    for (const stored of [[you(ASK), it(PART)], [you(ASK)]])
      for (const chunks of cuts([...news(), ...stored])) {
        root.stores.chat.setState({ buffers: {} });
        replay([news()]);
        send("kept", PART);
        send("refused", "");
        const requests = () => chat().buffers[VOYAGE]!.messages.flatMap((m) => m.requestId ?? []);
        const last = chunks.pop()!;
        chunks.forEach((rows, at) =>
          at ? chat().appendMessages(VOYAGE, rows) : chat().setMessages(VOYAGE, rows),
        );
        if (chunks.length) chat().appendMessages(VOYAGE, last);
        else chat().setMessages(VOYAGE, last);
        expect(requests(), "before the replay is over").toContain("kept");
        chat().finishHistoryReplay(VOYAGE, false);
        expect(requests()).toEqual(["kept", "refused"]);
        replay([[...news(), ...stored]]);
        expect(requests()).toEqual(["kept", "refused"]);
      }
  });

  test("a longer one that only starts the same is another message", () => {
    replay([news()]);
    fail(LONG, "refused-turn");
    const other = short(`${LONG}now`);
    replay([[...news(), you(other), it(PART, { turnId: "other-turn" })]]);
    expect(drawn()).toEqual([...NEWS, LONG, "!", other, PART]);
  });

  test("a second one that fails during the replay does not take the first one's place", () => {
    for (const chunks of cuts([...news(), you(ASK)])) {
      root.stores.chat.setState({ buffers: {} });
      replay([news()]);
      fail(ASK, "refused-turn");
      chat().addUserMessage(VOYAGE, ASK);
      chat().startAssistantMessage(VOYAGE, "scylla-turn");
      chunks.forEach((rows, at) =>
        at ? chat().appendMessages(VOYAGE, rows) : chat().setMessages(VOYAGE, rows),
      );
      chat().failAssistantMessage(VOYAGE, NO_CREW, "scylla-turn");
      chat().finishHistoryReplay(VOYAGE, false);
      expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, "!"]);
      const ids = chat().buffers[VOYAGE]!.messages.map((m) => m.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  test("keeps a failure on an answer the host stored in steps, once", () => {
    replay([news()]);
    fail(ASK, "", "The oars bite.");
    fail(ASK, "refused-turn");
    const stored = () => [...news(), you(ASK), it("The oars"), it(" bite.")];
    const expected = [...NEWS, ASK, "The oars", " bite.!", ASK, "!"];
    for (const chunks of cuts(stored())) {
      replay(chunks);
      expect(drawn()).toEqual(expected);
    }
  });

  test("a message like one in the older rows is still only the page's", () => {
    chat().setMessages(VOYAGE, news(), PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    fail(ASK, "scylla-turn", PART);
    fail(ASK, "refused-turn");
    const all = [you(ASK), it("Odysseus."), ...news(), you(ASK), it(PART)];
    chat().applyOlderHistory(VOYAGE, all, true);
    expect(drawn()).toEqual([ASK, "Odysseus.", ...NEWS, ASK, `${PART}!`, ASK, "!"]);
    const ids = chat().buffers[VOYAGE]!.messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("one in the older rows is not the page's, whose first row is an answer", () => {
    const half = { startIndex: 1, totalMessages: 2 } as never;
    chat().setMessages(VOYAGE, [it("Odysseus.")], half);
    chat().finishHistoryReplay(VOYAGE, false);
    fail();
    chat().applyOlderHistory(VOYAGE, [you(ASK), it("Odysseus.")], true);
    expect(drawn()).toEqual([ASK, "Odysseus.", ASK, "!"]);
  });

  test("the rows after it stay the same ones when the older rows come", () => {
    chat().setMessages(VOYAGE, news(), PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    fail();
    answered(TIDE, TURNS);
    const all = { startIndex: 2, totalMessages: 6 } as never;
    chat().setMessages(VOYAGE, [...news(), ...tide()], all);
    chat().finishHistoryReplay(VOYAGE, false);
    const ids = chat().buffers[VOYAGE]!.messages.map((m) => m.id);
    chat().applyOlderHistory(
      VOYAGE,
      [you("Who sails?"), it("Odysseus."), ...news(), ...tide()],
      true,
    );
    expect(drawn()).toEqual(["Who sails?", "Odysseus.", ...NEWS, ASK, "!", TIDE, TURNS]);
    expect(
      chat()
        .buffers[VOYAGE]!.messages.map((m) => m.id)
        .slice(2),
    ).toEqual(ids);
  });

  test("a named answer is drawn once when the replay starts below its message", () => {
    replay([news()]);
    fail(ASK, "scylla-turn", PART);
    chat().setMessages(VOYAGE, [it(PART, { turnId: "scylla-turn" })], PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    expect(drawn()).toEqual([`${PART}!`]);
  });

  test("a failure stays through a chunk that ends at its own answer", () => {
    fail(ASK, "scylla-turn", PART);
    const stored = () => [...news(), you(ASK), it(PART, { turnId: "scylla-turn" })];
    replay([stored()]);
    for (const chunks of cuts([...stored(), ...tide()])) {
      replay([stored()]);
      replay(chunks);
      expect(drawn()).toEqual([...NEWS, ASK, `${PART}!`, TIDE, TURNS]);
    }
  });
});

describe("the same words under another turn's name", () => {
  const PART = "The oars";
  const NEAR = "She is near.";
  const LONG = `${ASK} ${"row ".repeat(40)}`;
  const short = `${LONG.slice(0, 30)}\n…[${LONG.length - 30} chars elided]`;
  const other = (more = {}) => ({ turnId: "other-turn", ...more });
  const scroll = { id: "read-chart", name: "Read", input: {}, status: "complete" } as never;
  const check = (chunks: ChatMessage[][], expected: string[]) => {
    replay(chunks);
    expect(drawn()).toEqual(expected);
  };

  /** Another client's turn as the host holds it, and as it is drawn. */
  const hosts: [string, () => ChatMessage[], string[]][] = [
    ["answered", () => [you(ASK), it(NEAR, other())], [ASK, NEAR]],
    [
      "that starts with the same text",
      () => [you(ASK), it(`${PART} bite.`, other())],
      [ASK, `${PART} bite.`],
    ],
    ["in steps", () => [you(ASK), it("She is"), it(" near.", other())], [ASK, "She is", " near."]],
    ["with only a tool", () => [you(ASK), it("", other({ toolCalls: [scroll] }))], [ASK, ""]],
    [
      "between other turns",
      () => [you(ASK), it(NEAR, other()), you("And the tide?"), it("It turns.")],
      [ASK, NEAR, "And the tide?", "It turns."],
    ],
  ];
  for (const [name, stored, shown] of hosts)
    for (const words of ["", PART])
      test(`another client's turn ${name} is not the page's ${words ? "partial answer" : "refusal"}`, () => {
        for (let cut = 0; cut < cuts([...news(), ...stored()]).length; cut++) {
          root.stores.chat.setState({ buffers: {} });
          replay([news()]);
          fail(ASK, "scylla-turn", words);
          const chunks = () => cuts([...news(), ...stored()])[cut]!;
          const expected = [...NEWS, ASK, `${words}!`, ...shown];
          check(chunks(), expected);
          chat().setMessages(VOYAGE, chunks()[0]!);
          check(chunks(), expected);
          check([[...news(), ...stored()]], expected);
        }
      });

  test("a shortened message is told apart by its turn too", () => {
    replay([news()]);
    fail(LONG, "scylla-turn", PART);
    for (const chunks of cuts([...news(), you(short), it(NEAR, other())]))
      check(chunks, [...NEWS, LONG, `${PART}!`, short, NEAR]);
  });

  test("each finds its own turn among several with the same words", () => {
    const stored = () => [
      ...news(),
      you(ASK),
      it(NEAR, other()),
      you(ASK),
      it(`${PART} bite.`, { turnId: "scylla-turn" }),
      you(ASK),
      it(NEAR, { turnId: "third-turn" }),
    ];
    for (const chunks of cuts(stored())) {
      root.stores.chat.setState({ buffers: {} });
      replay([news()]);
      fail(ASK, "scylla-turn", PART);
      fail(ASK, "refused-turn");
      check(chunks, [...NEWS, ASK, NEAR, ASK, `${PART} bite.!`, ASK, "!", ASK, NEAR]);
    }
  });

  test("a message the host kept is not the running turn's with the same words", () => {
    const rows = [...news(), you(ASK), you("And the tide?"), it("It turns."), you(ASK)];
    for (const cut of [0, 1, 2, 3, 4, 5]) {
      root.stores.chat.setState({ buffers: {} });
      replay([news()]);
      fail(ASK, "refused-turn");
      fail(ASK, "scylla-turn", PART);
      replay([[...news(), you(ASK)]]);
      const kept = [...NEWS, ASK, "!", ASK, `${PART}!`];
      expect(drawn()).toEqual(kept);
      replayDuring("other-turn", rows, cut);
      expect(drawn()).toEqual([...kept, "And the tide?", "It turns.", ASK]);
      replayDuring("other-turn", [...rows, it("She is")], cut);
      expect(drawn()).toEqual([...kept, "And the tide?", "It turns.", ASK, "She is"]);
    }
  });

  test("a message the host kept stays one while it has not stored the running turn", () => {
    replay([news()]);
    fail(ASK, "scylla-turn", PART);
    replay([[...news(), you(ASK)]]);
    replayDuring("other-turn", [...news(), you(ASK)]);
    expect(drawn()).toEqual([...NEWS, ASK, `${PART}!`]);
  });

  test("the running turn's name leaves no second copy of a message the last chunk moved", () => {
    const rows = [...news(), you(ASK), you(ASK), it("She is")];
    for (const cut of [0, 1, 2, 3, 4]) {
      root.stores.chat.setState({ buffers: {} });
      replay([news()]);
      fail(ASK, "refused-turn");
      fail(ASK, "second-turn");
      fail(ASK, "scylla-turn", PART);
      replayDuring("other-turn", rows, cut);
      const all = [...NEWS, ASK, "!", ASK, "!", ASK, `${PART}!`, ASK, "She is"];
      expect(drawn(), `chunk one has ${cut || "all"} rows`).toEqual(all);
    }
  });

  test("the page's own running turn can fail while it is read", () => {
    replay([news()]);
    fail(ASK, "refused-turn");
    chat().addUserMessage(VOYAGE, ASK);
    chat().startAssistantMessage(VOYAGE, "scylla-turn");
    chat().setMessages(VOYAGE, [...news(), you(ASK)]);
    chat().failAssistantMessage(VOYAGE, NO_CREW, "scylla-turn");
    chat().finishHistoryReplay(VOYAGE, true, "scylla-turn");
    apart();
    expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, "!"]);
  });

  test("an answer that says the same under another name is no evidence", () => {
    replay([news()]);
    fail(ASK, "scylla-turn", PART);
    replay([[...news(), you(ASK), you(ASK)]]);
    for (const chunks of cuts([...news(), you(ASK), you(ASK), it(PART, other())]))
      check(chunks, [...NEWS, ASK, `${PART}!`, ASK, PART]);
  });

  test("an answer that says the same later in the history does not move a kept message", () => {
    replay([news()]);
    fail(ASK, "scylla-turn", PART);
    answered("And the tide?", "It turns.");
    const kept = () => [...news(), you(ASK), you("And the tide?"), it("It turns.")];
    replay([kept()]);
    for (const chunks of cuts([...kept(), you(ASK), it(PART)]))
      check(chunks, [...NEWS, ASK, `${PART}!`, "And the tide?", "It turns.", ASK, PART]);
  });

  test("a running answer whose message the page never had is not the failed turn's", () => {
    replay([news()]);
    fail(ASK, "");
    chat().startAssistantMessage(VOYAGE, "other-turn");
    chat().appendText(VOYAGE, NEAR);
    chat().finishAssistantMessage(VOYAGE);
    const wind = [...news(), you("And the wind?"), it(NEAR, other())];
    check([wind], [...NEWS, ASK, "!", "And the wind?", NEAR]);
  });

  test("a failure without a name is not put on an answer the host names", () => {
    replay([news()]);
    fail(ASK, "");
    for (let n = 0; n < 2; n++)
      check([[...news(), you(ASK), it(NEAR, other())]], [...NEWS, ASK, "!", ASK, NEAR]);
  });

  test("a failure without a name stays below an answer the host names, under a stored message", () => {
    replay([news()]);
    fail(ASK, "");
    replay([[...news(), you(ASK)]]);
    for (let n = 0; n < 2; n++)
      check([[...news(), you(ASK), it(NEAR, other())]], [...NEWS, ASK, NEAR, "!"]);
  });

  test("of two failures the message the host has is the one that got an answer", () => {
    replay([news()]);
    fail(ASK, "refused-turn");
    fail(ASK, "", PART);
    fail(ASK, "third-turn");
    replay([[...news(), you(ASK)]]);
    replay([[...news(), you(ASK), it(PART)]]);
    expect(drawn()).toEqual([...NEWS, ASK, "!", ASK, `${PART}!`, ASK, "!"]);
  });

  test("two shortened messages of another length are two messages", () => {
    const more = `${LONG}row`;
    const cut = `${more.slice(0, 30)}\n…[${more.length - 30} chars elided]`;
    replay([news()]);
    fail(LONG, "refused-turn");
    check([[...news(), you(cut)]], [...NEWS, LONG, "!", cut]);
  });

  for (const named of [true, false])
    test(`a read that has the message but not its answer yet loses nothing (${named ? "named" : "unnamed"})`, () => {
      const turn = named ? { turnId: "second-turn" } : {};
      const whole = () => [...news(), you(ASK), it(NEAR, turn)];
      for (const chunks of cuts(whole())) {
        root.stores.chat.setState({ buffers: {} });
        replay([news()]);
        fail(ASK, "scylla-turn", PART);
        chat().addUserMessage(VOYAGE, ASK);
        chat().startAssistantMessage(VOYAGE, turn.turnId);
        chat().appendText(VOYAGE, NEAR);
        chat().finishAssistantMessage(VOYAGE);
        check([whole().slice(0, 3)], [...NEWS, ASK, `${PART}!`, ASK]);
        chat().setMessages(VOYAGE, whole().slice(0, 3));
        check(chunks, [...NEWS, ASK, `${PART}!`, ASK, NEAR]);
        check([whole()], [...NEWS, ASK, `${PART}!`, ASK, NEAR]);
      }
    });

  test("a first guess that the message was the host's is taken back by its turn's name", () => {
    replay([news()]);
    fail(ASK, "scylla-turn", PART);
    check([[...news(), you(ASK)]], [...NEWS, ASK, `${PART}!`]);
    for (const chunks of cuts([...news(), you(ASK), it(NEAR, other())]))
      check(chunks, [...NEWS, ASK, `${PART}!`, ASK, NEAR]);
  });

  test("a message the host kept without an answer stays its first one", () => {
    const TIDE = "And the tide?";
    fail(TIDE, "tide-turn");
    fail(ASK, "scylla-turn");
    check([[you(ASK)]], [TIDE, "!", ASK, "!"]);
    check([[you(ASK), you(ASK)]], [TIDE, "!", ASK, "!", ASK]);
    for (const chunks of cuts([you(ASK), you(ASK), it(NEAR, other())]))
      check(chunks, [TIDE, "!", ASK, "!", ASK, NEAR]);
  });

  test("an answer with the same text at the same place gives no other turn its name", () => {
    const TIDE = "And the tide?";
    const stored = () => [
      you("Who sails?"),
      it(PART, other()),
      you(ASK),
      you(TIDE),
      it(PART, { turnId: "tide-turn" }),
    ];
    for (const chunks of cuts(stored())) {
      root.stores.chat.setState({ buffers: {} });
      fail(ASK, "scylla-turn", PART);
      answered(TIDE, PART);
      check(chunks, ["Who sails?", PART, ASK, `${PART}!`, TIDE, PART]);
    }
  });

  test("another client's turn that still runs does not take the page's failure", () => {
    replay([news()]);
    fail(ASK, "scylla-turn", PART);
    chat().startAssistantMessage(VOYAGE, "other-turn");
    chat().appendText(VOYAGE, "She is");
    replay([[...news(), you(ASK), it("She is", other())]], true);
    chat().appendText(VOYAGE, " near.");
    expect(drawn()).toEqual([...NEWS, ASK, `${PART}!`, ASK, NEAR]);
    chat().finishAssistantMessage(VOYAGE);
    check([[...news(), you(ASK), it(NEAR, other())]], [...NEWS, ASK, `${PART}!`, ASK, NEAR]);
  });

  test("the older rows hold another turn with the same words", () => {
    chat().setMessages(VOYAGE, news(), PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    fail(ASK, "scylla-turn", PART);
    chat().applyOlderHistory(VOYAGE, [you(ASK), it(NEAR, other()), ...news()], true);
    expect(drawn()).toEqual([ASK, NEAR, ...NEWS, ASK, `${PART}!`]);
  });

  test("a failure kept early in a long conversation is not compared with every later turn", () => {
    const TURNS = 1500;
    let reads = 0;
    const host = (named: boolean, same: boolean) => [
      ...news(),
      ...Array.from({ length: TURNS }, (_, i) => {
        const asked = you(same ? "Row on" : `Day ${i}`);
        return [
          Object.defineProperty(asked, "fromHistory", {
            enumerable: true,
            get: () => (reads++, true),
          }),
          it(`At sea, day ${i}.`, named ? { turnId: `day-${i}` } : {}),
        ];
      }).flat(),
    ];
    for (const [named, same] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      const rows = host(named, same);
      const page: ChatMessage[] = [
        ...rows.slice(0, 2),
        { ...you(ASK), fromHistory: undefined },
        it("", {
          fromHistory: undefined,
          turnId: "scylla-turn",
          failure: NO_CREW,
          failureReceived: true,
        }),
        ...rows.slice(2),
      ];
      reads = 0;
      const { unsaved, pairs } = withoutUnsaved(page, host(named, same), true);
      expect(unsaved.map(({ at }) => at)).toEqual([2]);
      expect(pairs.size).toBe(TURNS + 1);
      expect(reads, `named ${named}, same words ${same}`).toBeLessThan(TURNS * 10);
    }
  });
});

describe("a turn runs that the host has not stored yet, after a kept message without an answer", () => {
  const PART = "The oars";
  const TIDE = "And the tide?";
  const held = () => [...news(), you(ASK)];
  const mine = [...NEWS, ASK, `${PART}!`];
  const failed = () => {
    replay([news()]);
    fail(ASK, "scylla-turn", PART);
  };
  /** The page sends another message, whose turn the host is still admitting. */
  const send = (turnId?: string, text = TIDE) => {
    chat().addUserMessage(VOYAGE, text, "typed", undefined, { requestId: "tide" });
    chat().startAssistantMessage(VOYAGE, turnId);
  };
  const ids = () => chat().buffers[VOYAGE]!.messages.map((m) => m.id);

  for (const name of ["tide-turn", undefined])
    test(`the page's own message stays, however the replay is cut (${name ? "named" : "unnamed"})`, () => {
      for (const cut of [0, 1, 2]) {
        root.stores.chat.setState({ buffers: {} });
        failed();
        send(name);
        const before = ids();
        for (const lost of [false, true, false]) {
          if (lost) chat().setMessages(VOYAGE, held().slice(0, cut || 3));
          replayDuring("tide-turn", held(), cut);
          expect(drawn(), `chunk one has ${cut || "all"} rows`).toEqual([...mine, TIDE, ""]);
          expect(ids().slice(4), "no row is drawn anew").toEqual(before.slice(4));
        }
        chat().failAssistantMessage(VOYAGE, NO_CREW, "tide-turn");
        for (const chunks of cuts(held())) {
          replay(chunks);
          expect(drawn()).toEqual([...mine, TIDE, "!"]);
        }
      }
    });

  test("the page's own message stays when the older rows come", () => {
    chat().setMessages(VOYAGE, news(), PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    fail(ASK, "scylla-turn", PART);
    send("tide-turn");
    chat().setMessages(VOYAGE, held(), { startIndex: 2, totalMessages: 5 } as never);
    chat().finishHistoryReplay(VOYAGE, true, "tide-turn");
    chat().applyOlderHistory(VOYAGE, [you("Who sails?"), it("Odysseus."), ...held()], true);
    apart();
    expect(drawn()).toEqual(["Who sails?", "Odysseus.", ...mine, TIDE, ""]);
  });

  test("a follow-up in the failed one's words waits its turn", () => {
    failed();
    send("tide-turn");
    chat().addUserMessage(VOYAGE, ASK);
    replayDuring("tide-turn", held());
    expect(drawn()).toEqual([...mine, TIDE, "", ASK]);
  });

  test("a follow-up waits its turn also when the running message was asked before", () => {
    const asked = () => [you(TIDE), it("It turns.")];
    replay([[...news(), ...asked()]]);
    fail(ASK, "scylla-turn", PART);
    send("tide-turn");
    chat().addUserMessage(VOYAGE, ASK);
    replayDuring("tide-turn", [...news(), ...asked(), you(ASK)]);
    const before = [...NEWS, TIDE, "It turns.", ASK, `${PART}!`];
    expect(drawn()).toEqual([...before, TIDE, "", ASK]);
  });

  test("a follow-up the host stored too is not the failed one", () => {
    failed();
    send("tide-turn");
    chat().appendText(VOYAGE, "It tu");
    chat().addUserMessage(VOYAGE, ASK, "typed", undefined, { requestId: "again" });
    replayDuring("tide-turn", [...held(), you(TIDE), it("It tu"), you(ASK)]);
    expect(drawn()).toEqual([...mine, TIDE, "It tu", ASK]);
    const requests = chat().buffers[VOYAGE]!.messages.flatMap((m) => m.requestId ?? []);
    expect(requests).toEqual(["tide", "again"]);
  });

  test("the page's own message in the failed one's words keeps the answer the host has so far", () => {
    failed();
    send("tide-turn", ASK);
    for (const cut of [0, 1, 2, 3]) {
      replayDuring("tide-turn", [...held(), it("It tu")], cut);
      expect(drawn()).toEqual([...mine, ASK, "It tu"]);
    }
    chat().appendText(VOYAGE, "rns.");
    expect(drawn()).toEqual([...mine, ASK, "It turns."]);
  });

  test("the host's words for the running message can be shortened", () => {
    const long = `${ASK} ${"row ".repeat(40)}`;
    failed();
    send(undefined, long);
    const short = `${long.slice(0, 30)}\n…[${long.length - 30} chars elided]`;
    replayDuring("tide-turn", [...held(), you(short)]);
    expect(drawn()).toEqual([...mine, long, ""]);
  });

  test("a message the page has no receipt for is drawn elsewhere, and can be what runs", () => {
    const long = `${TIDE} ${"row ".repeat(40)}`;
    for (const [sent, unsure] of [
      [[TIDE], []],
      [[long], []],
      [[], [ASK]],
      [[ASK], [ASK]],
      [[TIDE, ASK], [ASK]],
    ]) {
      root.stores.chat.setState({ buffers: {} });
      failed();
      chat().setMessages(VOYAGE, held());
      chat().finishHistoryReplay(
        VOYAGE,
        true,
        "tide-turn",
        sent!.map((text) => ({ text, below: chat().buffers[VOYAGE]!.messages })),
      );
      expect(drawn(), `without a receipt: ${sent}`).toEqual([...mine, ...unsure!]);
      replay([held()]);
      expect(drawn()).toEqual(mine);
    }
  });

  /** How another client's turn ends, in the host's rows, and what is drawn. */
  const ends: [string, () => ChatMessage[], string[]][] = [
    ["is refused", held, mine],
    ["answers other words", () => [...held(), you(TIDE), it("It turns.")], [TIDE, "It turns."]],
    [
      "answers the same words",
      () => [...held(), it("She is near.", { turnId: "their-turn" })],
      [ASK, "She is near."],
    ],
    [
      "answers the same words after the kept one",
      () => [...held(), you(ASK), it("She is near.", { turnId: "their-turn" })],
      [ASK, "She is near."],
    ],
  ];
  for (const [name, end, after] of ends)
    test(`a message that can be another client's is drawn once when their turn ${name}`, () => {
      const expected = after === mine ? mine : [...mine, ...after];
      for (const chunks of cuts(end())) {
        root.stores.chat.setState({ buffers: {} });
        failed();
        for (const cut of [0, 1, 2]) {
          replayDuring("their-turn", held(), cut);
          expect(drawn(), "nothing says yet whose it is").toEqual([...mine, ASK]);
        }
        replay(chunks);
        expect(drawn()).toEqual(expected);
        replay([end()]);
        expect(drawn()).toEqual(expected);
      }
    });

  test("a refusal of another client's turn is not put under the failed one's words", () => {
    failed();
    replayDuring("their-turn", held());
    chat().startAssistantMessage(VOYAGE, "their-turn");
    chat().failAssistantMessage(VOYAGE, NO_CREW, "their-turn");
    for (let again = 0; again < 2; again++) {
      replay([held()]);
      expect(drawn()).toEqual([...mine, "!"]);
    }
  });

  test("a message that can be another client's stays one when the older rows come", () => {
    chat().setMessages(VOYAGE, news(), PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    fail(ASK, "scylla-turn", PART);
    chat().setMessages(VOYAGE, held(), { startIndex: 2, totalMessages: 5 } as never);
    chat().finishHistoryReplay(VOYAGE, true, "their-turn");
    const older = [you("Who sails?"), it("Odysseus.")];
    chat().applyOlderHistory(VOYAGE, [...older, ...held()], true);
    expect(drawn()).toEqual(["Who sails?", "Odysseus.", ...mine, ASK]);
    replay([[...older, ...held()]]);
    expect(drawn()).toEqual(["Who sails?", "Odysseus.", ...mine]);
  });

  test("the older rows can say that the message was the failed one's", () => {
    chat().setMessages(VOYAGE, news(), PAGE);
    chat().finishHistoryReplay(VOYAGE, false);
    fail(ASK, "scylla-turn", PART);
    chat().setMessages(VOYAGE, held(), { startIndex: 2, totalMessages: 5 } as never);
    chat().finishHistoryReplay(VOYAGE, true, "their-turn");
    chat().startAssistantMessage(VOYAGE, "their-turn");
    chat().appendText(VOYAGE, "It turns.");
    chat().finishAssistantMessage(VOYAGE);
    const answered = [you(TIDE), it("It turns.", { turnId: "their-turn" })];
    const older = [you("Who sails?"), it("Odysseus."), ...held()];
    chat().applyOlderHistory(VOYAGE, [...older, ...answered], true);
    expect(drawn()).toEqual(["Who sails?", "Odysseus.", ...mine, TIDE, "It turns."]);
  });
});

test("only a row of nothing but cards, and of the same turn, belongs to the failure below it", () => {
  const aside = (above: Partial<ChatMessage>, turnId = "scylla-turn") =>
    withoutUnsaved(
      [
        you(ASK, { fromHistory: false }),
        it("", { turnId: "scylla-turn", ...above }),
        it("", { turnId, failure: NO_CREW, failureReceived: true, fromHistory: false }),
      ],
      [you("Who sails?")],
      true,
    ).unsaved.map(({ rows }) => rows.length);
  expect(aside({ turnShell: true })).toEqual([3]);
  expect(aside({ turnShell: true }, "their-turn")).toEqual([1]);
  // Words of the turn are an answer, which the host can have.
  expect(aside({ content: "Aye." })).toEqual([1]);
});

test("a live answer below a stored one is apart only when the host has both", () => {
  const live = it("More.", { turnId: "one", fromHistory: false });
  const rows = (saved: ChatMessage[], below = live) =>
    turnsIn([you(ASK), it("Aye."), below], turnsIn(saved))[0]!.rows.length;
  expect(rows([you(ASK), it("Aye."), you("Row!"), it("More.", { turnId: "one" })])).toBe(1);
  expect(rows([you(ASK), it("Aye."), you("Row!"), it("More.")])).toBe(1);
  // The host's own rows are below their message.
  const stored = it("More.", { turnId: "one" });
  expect(rows([you(ASK), it("Aye."), you(ASK), it("Aye."), stored], stored)).toBe(2);
  // A shared beginning, or the same words below another message, does not say so.
  expect(rows([you(ASK), it("Aye."), you("Row!"), it("More. Heave.")])).toBe(2);
  expect(rows([you("Row!"), it("Aye."), you(ASK), it("Aye. More.", { turnId: "one" })])).toBe(2);
  expect(rows([you(ASK), it("Aye.", { turnId: "one" })])).toBe(2);
});

test("a turn below a message without a receipt starts below the host's whole answer to that", () => {
  const above = [you("Who rows?"), it("We all do.")];
  const host = [...above, you("When does the tide turn?"), it("At dusk."), it("Not before.")];
  const mine = (role: ChatMessage["role"], content: string, more = {}) =>
    row(role, content, { fromHistory: undefined, ...more });
  const failed = [
    mine("user", "Who steers?"),
    mine("assistant", "", { failure: NO_CREW, failureReceived: true }),
  ];
  const next = [mine("user", ASK), mine("assistant", "We sail.")];
  const live = [
    mine("user", "Where is Charybdis?"),
    mine("assistant", "", { isStreaming: true, streamTurnId: "charybdis" }),
  ];
  const { rest } = withoutUnsaved([...above, ...failed, ...next, ...live], host, true, {
    turn: "charybdis",
    sent: [{ text: "When does the tide turn?", below: [...above, ...failed] }],
  });
  expect(rest).toEqual([...host, ...next, ...live]);
});

describe("the pairs of drawn turns and the host's", () => {
  const pairs = (drawn: ChatMessage[], saved: ChatMessage[]) =>
    [...pairTurns(turnsIn(drawn), turnsIn(saved))].map(([at, turn]) => [at, turn.at]);

  test("an equal answer does not make one of two turns with different names", () => {
    const aye = (turnId: string) => [you(ASK), it("Aye.", { turnId })];
    expect(pairs(aye("scylla-turn"), aye("their-turn"))).toEqual([]);
    expect(pairs(aye("scylla-turn"), aye("scylla-turn"))).toEqual([[0, 0]]);
  });

  test("a shared tool makes one of a named answer and a failure without a name or words", () => {
    const failed = (id: string) =>
      it("", { toolCalls: calls(id), failure: NO_CREW, failureReceived: true, fromHistory: false });
    const saved = [you(ASK), it("Aye.", { turnId: "one", toolCalls: calls("wind") })];
    const asked = you(ASK, { fromHistory: false });
    expect(pairs([asked, failed("wind")], saved)).toEqual([[0, 0]]);
    expect(pairs([asked, failed("oars")], saved)).toEqual([]);
  });

  const here = { fromHistory: false };
  const calls = (id: string) => [{ id, name: "Read", args: {}, status: "completed" as const }];

  // This page can have missed a part of what runs. It does not make up another text.
  const says: Record<string, [host: ChatMessage[], known: boolean, prompt?: object]> = {
    "another text": [[you(ASK), it("Slack water.")], false],
    "more text": [[you(ASK), it("The tide turns at dusk.")], true],
    "less text": [[you(ASK), it("turns")], true],
    "another text under its name": [[you(ASK), it("Slack water.", { turnId: "two" })], true],
    "another text with its tool": [
      [you(ASK), it("Let me look.", { toolCalls: calls("row") })],
      true,
    ],
    "another text to a message it had before": [
      [you(ASK), it("Let me look.")],
      true,
      { fromHistory: true },
    ],
  };
  for (const [what, [host, known, prompt = here]] of Object.entries(says))
    test(`the running turn is ${known ? "" : "not "}the host's last one that has ${what}`, () => {
      const answer = { ...here, turnId: "two", isStreaming: true, toolCalls: calls("row") };
      const drawn = [you(ASK, prompt), it("The tide turns.", answer)];
      const pairs = pairTurns(turnsIn(drawn), turnsIn(host), { turn: "two" });
      expect([...pairs.keys()]).toEqual(known ? [0] : []);
    });

  test("a finished answer is the host's shorter one unless a failed turn can have it", () => {
    const failed = { ...here, turnId: "one", failure: NO_CREW, failureReceived: true };
    const ended = [you(ASK, here), it("Aye. More.", { ...here, turnId: "two" })];
    const host = [you(ASK), it("Aye.")];
    expect(pairs(ended, host)).toEqual([[0, 0]]);
    expect(pairs([you(ASK, here), it("Aye.", failed), ...ended], host)).toEqual([[0, 0]]);
    // Not one with other words or another answer, or one that did not fail.
    expect(pairs([you("Row!", here), it("Aye.", failed), ...ended], host)).toEqual([[2, 0]]);
    expect(pairs([you(ASK, here), it("Heave.", failed), ...ended], host)).toEqual([[2, 0]]);
    const other = it("Aye. No.", { ...here, turnId: "one" });
    expect(pairs([you(ASK, here), other, ...ended], host)).toEqual([[0, 0]]);
  });

  test("never cross, also when the host has the turns in another order", () => {
    const [first, second] = [
      [you(ASK), it("Aye.")],
      [you("Row!"), it("Heave.")],
    ];
    expect(pairs([...first!, ...second!], [...second!, ...first!])).toHaveLength(1);
    expect(pairs([...first!, ...second!], [...first!, ...second!])).toEqual([
      [0, 0],
      [2, 2],
    ]);
  });
});

// The page does not know here what was drawn when the message was sent.
test("a card names no message for a late receipt, and a failure on its row does", () => {
  const card = { fromHistory: undefined, turnShell: true as const, turnId: "two" };
  const claims = (more: Partial<ChatMessage>) => {
    const rows = [you(ASK), it("", { ...card, ...more }), you("And the tide?")];
    const claim = { requestId: "second", text: ASK, turnId: "two", failed: true };
    return claimPrompt(rows, claim, () => it(""))?.messages.map((row) => row.requestId);
  };
  expect(claims({})).toBeUndefined();
  expect(claims({ failure: NO_CREW, failureReceived: true })?.[0]).toBe("second");
});

describe("the row that a late receipt takes among those with its words", () => {
  const originals = (...ids: string[]): object => ({
    attachmentFiles: ids.map((fileId) => ({ fileId })),
  });
  const tracks = (...paths: string[]) => ({ files: paths.map((path) => ({ path })) });
  const picture = (fileId: string) => ({ attachments: [{ previewUrl: "data:,", fileId }] });
  const cases: [name: string, rows: object[], shown: object, taken: number][] = [
    ["not one with another original", [originals("b")], originals("a"), -1],
    ["not one with more originals", [originals("a", "b")], originals("a"), -1],
    ["not one with fewer originals", [originals("a")], originals("a", "b"), -1],
    ["the one with its originals", [originals("a", "b")], originals("b", "a"), 0],
    ["its own above a newer one", [originals("a"), originals("b")], originals("a"), 0],
    ["its own below an older one", [originals("b"), originals("a")], originals("a"), 1],
    ["not one without its picture's original", [originals("b")], picture("a"), -1],
    ["the one with its picture's original", [originals("a")], picture("a"), 0],
    ["not one with another track", [tracks("b")], tracks("a"), -1],
    ["the one with its track", [tracks("a")], tracks("a"), 0],
    ["its own above one without known files", [originals("a"), {}], originals("a"), 0],
    ["one whose files are not known", [{}], originals("a"), 0],
    ["one with files when its own are not known", [originals("b")], {}, 0],
  ];
  for (const turnId of [undefined, "two"])
    for (const [name, files, shown, taken] of cases)
      test(`is ${name} (${turnId ? "the turn is named" : "no turn is named"})`, () => {
        const rows = files.map((more) => you(ASK, more));
        const claim = {
          requestId: "second",
          text: ASK,
          below: [],
          shown: shown as Partial<ChatMessage>,
          ...(turnId ? { turnId } : {}),
        };
        const messages = claimPrompt(rows, claim, () => it(""))?.messages ?? rows;
        const asked = messages.filter((m) => m.role === "user");
        expect(asked.findIndex((m) => m.requestId === "second")).toBe(taken);
        expect(asked.map((m) => m.id)).toEqual(rows.map((m) => m.id));
        for (const [n, row] of rows.entries()) if (n !== taken) expect(asked[n]).toBe(row);
      });

  test("is not that of the turn it names when that has another original", () => {
    const rows = [you(ASK, originals("b")), it("Aye.", { turnId: "two" })];
    const shown = originals("a") as Partial<ChatMessage>;
    const claim = { requestId: "second", text: ASK, turnId: "two", shown };
    expect(claimPrompt(rows, claim, () => it(""))).toBeUndefined();
    expect(claimPrompt(rows, { ...claim, shown: {} }, () => it(""))).toBeDefined();
  });
});

describe("the answer that a failure without its message goes to", () => {
  const TIDE = "And the tide?";
  const here = { fromHistory: false };
  const live = { turnId: undefined, streamTurnId: "two", isStreaming: true };
  /** The turn "two", asked TIDE where that is known, says something on the first answer. */
  const cases: Record<string, [above: boolean, asked: string | undefined, rows: ChatMessage[]]> = {
    "another question": [true, TIDE, [you(ASK), it("Aye.", live)]],
    "its own question": [false, TIDE, [you(TIDE), it("Aye.", live)]],
    "an unknown question": [false, undefined, [you(ASK), it("Aye.", live)]],
    "its own question, joined with another": [
      false,
      TIDE,
      [you(`${ASK}\n\n${TIDE}`), it("Aye.", live)],
    ],
    "its own question, shortened": [
      false,
      `${TIDE} ${"oar ".repeat(9)}`,
      [you(`${TIDE}\n…[37 chars elided]`), it("Aye.", live)],
    ],
    "no question": [false, TIDE, [it("Aye.", live)]],
    "another question, on this page's own row": [
      false,
      TIDE,
      [you(ASK, here), it("Aye.", { ...live, ...here })],
    ],
    "a question with its own again below it": [true, ASK, [you(ASK), it("Aye.", live), you(ASK)]],
    "another question with its own and another turn's answer below it": [
      true,
      TIDE,
      [you(ASK), it("Aye.", live), you(TIDE), it("It turns.", { turnId: "three" })],
    ],
    "an unknown question with another below it": [
      false,
      undefined,
      [you(ASK), it("Aye.", live), you(TIDE)],
    ],
    "an unknown question with another and its answer below it": [
      true,
      undefined,
      [you(ASK), it("Aye.", live), you(TIDE), it("It turns.")],
    ],
    "an unknown question with one of this page below it": [
      false,
      undefined,
      [you(ASK), it("Aye.", live), you(TIDE, here), it("It turns.")],
    ],
    "an unknown question with a live answer below it": [
      false,
      undefined,
      [you(ASK), it("Aye.", live), you(TIDE), it("It turns.", here)],
    ],
    "an unknown question with another turn's answer below it": [
      false,
      undefined,
      [you(ASK), it("Aye.", live), you(TIDE), it("It turns.", { turnId: "three" })],
    ],
  };
  for (const [name, [above, asked, rows]] of Object.entries(cases))
    test(`is ${above ? "an earlier turn's" : "its own"} below ${name}`, () => {
      const index = rows.findIndex((one) => one.role === "assistant");
      const prompt = asked === undefined ? undefined : you(asked, { requestId: "two" });
      expect(answersAbove(rows, index, "two", prompt)).toBe(above);
    });

  test("ends as it is when nothing says what the host had of it", () => {
    chat().setMessages(VOYAGE, [you(ASK), it("Aye.", live)]);
    root.stores.chat.setState(({ buffers }) => ({
      buffers: {
        ...buffers,
        [VOYAGE]: {
          ...buffers[VOYAGE]!,
          asked: { turn: "two", prompt: you(TIDE, { requestId: "two", sentBelow: 1 }) },
        },
      },
    }));
    chat().failAssistantMessage(VOYAGE, NO_CREW, "two");
    expect(drawn()).toEqual([ASK, "Aye.", TIDE, "!"]);
    const rows = chat().buffers[VOYAGE]!.messages;
    expect(rows.some((m) => m.isStreaming)).toBe(false);
    expect(rows.map((m) => !!m.fromHistory)).toEqual([true, true, false, false]);
  });

  test("is told by the receipt of the message it names, not by the newest", () => {
    replay([[you(ASK), it("Aye.")]]);
    chat().addUserMessage(VOYAGE, TIDE, "typed", undefined, { requestId: "first" });
    chat().addUserMessage(VOYAGE, "Row!", "typed", undefined, { requestId: "second" });
    chat().noteAsked(VOYAGE, "first", "two");
    expect(chat().buffers[VOYAGE]!.asked).toMatchObject({
      turn: "two",
      prompt: { content: TIDE, requestId: "first", sentBelow: 0 },
    });
    chat().noteAsked(VOYAGE, "another page's", "three");
    expect(chat().buffers[VOYAGE]!.asked).toMatchObject({
      turn: "two",
      prompt: { content: TIDE, requestId: "first", sentBelow: 0 },
    });
  });
});

describe("the message above an answer that failed", () => {
  const TIDE = "And the tide?";
  const here = { fromHistory: undefined };
  const mine = (more = {}) => you(TIDE, { ...here, requestId: "two", sentBelow: 0, ...more });
  const stopped = it("", { ...here, turnId: "two", failure: NO_CREW, failureReceived: true });
  const shell = it("", { ...here, turnId: "two", turnShell: true });
  const texts = (rows: ChatMessage[]) => rows.map((m) => m.content || (m.failure ? "!" : "card"));
  /** What is drawn once the last of `rows` has failed. */
  const after = (rows: ChatMessage[], asked?: ChatMessage) =>
    texts(withItsPrompt(rows, rows.length - 1, asked));

  test("comes back above its cards when a replay took it away", () => {
    const rows = [you(ASK), it("Aye."), shell, stopped];
    expect(after(rows, mine())).toEqual([ASK, "Aye.", TIDE, "card", "!"]);
    expect(after(rows)).toEqual(texts(rows));
    const back = withItsPrompt(rows, 3, mine({ fromHistory: true }))[2]!;
    expect([back.requestId, back.fromHistory]).toEqual(["two", undefined]);
  });

  test("does not come back when it is there, or when the host has one more like it", () => {
    for (const rows of [
      [mine(), stopped],
      [you(TIDE), it("Aye."), stopped],
      [you(`${ASK}\n\n${TIDE}`), stopped],
    ])
      expect(after(rows, mine())).toEqual(texts(rows));
    // It is there, though the host dropped the earlier one.
    const own = [mine({ sentBelow: 1 }), stopped];
    expect(after(own, mine({ sentBelow: 1 }))).toEqual(texts(own));
    const earlier = [you(TIDE), it("Aye."), stopped];
    expect(after(earlier, mine({ sentBelow: 1 }))).toEqual([TIDE, "Aye.", TIDE, "!"]);
  });

  test("is one with the host's copy right above it", () => {
    const rows = [you(TIDE, { id: "host" }), mine(), shell, stopped];
    expect(after(rows)).toEqual([TIDE, "card", "!"]);
    const [one] = withItsPrompt(rows, 3, undefined);
    expect([one!.id, one!.requestId, one!.fromHistory]).toEqual(["host", "two", true]);
  });

  test("stays beside a row above it that is not the host's copy", () => {
    for (const rows of [
      [you(ASK), mine(), stopped],
      [you(TIDE, here), mine(), stopped],
      [it(TIDE), mine(), stopped],
      [you(TIDE), it("Aye."), you(ASK), mine(), stopped],
      // It was sent below the one that is there.
      [you(TIDE), mine({ sentBelow: 1 }), stopped],
      // Nothing says how many there were before.
      [you(TIDE), mine({ sentBelow: undefined }), stopped],
      [you(TIDE), you(TIDE, { sentBelow: 0 }), stopped],
    ])
      expect(after(rows)).toEqual(texts(rows));
  });

  test("is not the host's row that has other pictures or files", () => {
    const files = (...ids: string[]) => ({ attachmentFiles: ids.map((fileId) => ({ fileId })) });
    const one = { attachmentCount: 1 };
    const both = (host: object, own: object) => {
      const rows = [you(TIDE, host), mine(own), stopped];
      return after(rows).length === rows.length;
    };
    expect(both(one, one)).toBe(false);
    expect(both({}, one)).toBe(true);
    expect(both(one, {})).toBe(true);
    expect(both({ ...one, ...files("a") }, { ...one, ...files("a") })).toBe(false);
    expect(both({ ...one, ...files("b") }, { ...one, ...files("a") })).toBe(true);
    expect(both({ ...one, ...files("a") }, one)).toBe(false);
    expect(both(one, { ...one, ...files("a") })).toBe(false);
  });

  test("counts one that is drawn twice as one", () => {
    const twice = [you(TIDE), mine({ requestId: "one" })];
    expect(timesAsked(twice, TIDE)).toBe(1);
    expect(timesAsked([...twice, it("Aye."), ...twice.slice(0, 1)], TIDE)).toBe(2);
    // It was sent below the one that is there.
    expect(timesAsked([you(TIDE), mine({ sentBelow: 1 })], TIDE)).toBe(2);
    expect(timesAsked([you(TIDE), it("Aye."), mine()], TIDE)).toBe(2);
    expect(timesAsked([mine(), mine({ sentBelow: 1 })], TIDE)).toBe(2);
    // The next one failed, and the host has no copy of it yet or has one.
    const next = [mine({ sentBelow: 1 }), stopped];
    expect(after([...twice, it("Aye."), ...next])).toHaveLength(5);
    expect(after([...twice, it("Aye."), you(TIDE), ...next])).toHaveLength(5);
  });

  test("knows how many were like it when it was sent, once the host's history is here", () => {
    const send = (requestId?: string) =>
      chat().addUserMessage(
        VOYAGE,
        TIDE,
        "typed",
        undefined,
        requestId ? { requestId } : undefined,
      );
    const counts = () => chat().buffers[VOYAGE]!.messages.map((m) => m.sentBelow);
    send("early");
    expect(counts()).toEqual([undefined]);
    chat().setMessages(VOYAGE, []);
    chat().finishHistoryReplay(VOYAGE, false);
    replay([[you(TIDE), it("Aye.")]]);
    const held = counts().length;
    send("one");
    send("two");
    send();
    expect(counts().slice(held)).toEqual([held - 1, held, undefined]);
    // A new chat has no history to wait for.
    chat().addUserMessage(null, TIDE, "typed", undefined, { requestId: "first" });
    expect(chat().draft!.messages[0]!.sentBelow).toBe(0);
  });

  /** The page's message with a picture, which a receipt gave the turn of this name. */
  const pictured = (name: string) => {
    const picture = [{ previewUrl: `blob:${name}`, name: `${name}.png` }] as never;
    chat().addUserMessage(VOYAGE, TIDE, "typed", picture, { requestId: name });
    chat().noteAsked(VOYAGE, name, name);
  };
  const gone = (name: string) =>
    !chat().buffers[VOYAGE]!.messages.some((m) => m.requestId === name);
  /** The object URLs that the page let go of. */
  const released = (act: () => void) => {
    const revoke = spyOn(URL, "revokeObjectURL");
    try {
      act();
      return [...new Set(revoke.mock.calls.flat())];
    } finally {
      revoke.mockRestore();
    }
  };
  const HOST = () => [you(ASK), it("Aye.")];

  test("lets go of an older one's picture, not of its own", () => {
    replay([HOST()]);
    expect(released(() => ["one", "two"].forEach(pictured))).toEqual([]);
    // Both are gone; only the newest can come back.
    expect(
      released(() => {
        replay([HOST()], true);
        replay([HOST()]);
      }),
    ).toEqual(["blob:one"]);
    expect([gone("one"), gone("two")]).toEqual([true, true]);
    expect(released(() => pictured("three"))).toEqual(["blob:two"]);
  });

  test("keeps its picture when a later part of a replay takes it away", () => {
    replay([HOST()]);
    pictured("two");
    expect(
      released(() => {
        chat().setMessages(VOYAGE, HOST());
        chat().appendMessages(VOYAGE, [you("Heave!"), it("Ho.")]);
      }),
    ).toEqual([]);
    expect(gone("two")).toBe(true);
  });

  for (const earlier of [false, true])
    test(`keeps its picture when the older rows take it away (${earlier ? "below a failed one" : "alone"})`, () => {
      const newest = { startIndex: 2, totalMessages: 4 } as never;
      chat().setMessages(VOYAGE, HOST(), newest);
      chat().finishHistoryReplay(VOYAGE, false);
      if (earlier) fail("Bail!", "bail-turn");
      pictured("two");
      chat().startAssistantMessage(VOYAGE, "two", "two");
      // Another client's turn came in the meantime.
      const all = [you("Who sails?"), it("Odysseus."), ...HOST(), you("Heave!"), it("Ho.")];
      const own = () =>
        chat().buffers[VOYAGE]!.messages.filter((m) => m.role === "user" && m.content === TIDE);
      const lost = released(() => {
        chat().applyOlderHistory(VOYAGE, all, true);
        expect(own()).toEqual([]);
        chat().failAssistantMessage(VOYAGE, NO_CREW, "two");
        for (let n = 0; n < 3; n++) {
          expect(own().map((m) => m.attachments?.[0]?.previewUrl)).toEqual(["blob:two"]);
          expect(texts(chat().buffers[VOYAGE]!.messages).slice(-4)).toEqual([
            "Heave!",
            "Ho.",
            TIDE,
            "!",
          ]);
          replay([all]);
        }
      });
      expect(lost).toEqual([]);
    });

  test("lets go of its picture with the chat", () => {
    replay([HOST()]);
    pictured("two");
    replay([HOST()]);
    expect(gone("two")).toBe(true);
    expect(
      released(() => {
        for (let n = 0; n < 9; n++) chat().setMessages(`harbour-${n}`, HOST());
      }),
    ).toEqual(["blob:two"]);
    expect(chat().buffers[VOYAGE]).toBeUndefined();
  });
});

describe("a failed answer below a part of it that the host has", () => {
  const calls = (id: string) => [{ id, name: "Read", args: {}, status: "completed" as const }];
  const live = { fromHistory: false, failure: NO_CREW, failureReceived: true };
  const host = [you(ASK), it("With the "), it("ebb.")];
  const after = (above: object, text: string, more: object, history = host) =>
    keepUnsaved(
      history,
      [history[0]!, it("With the ", above), it(text, { ...live, ...more })],
      history,
    ).map((m) => `${m.content}${m.failure ? "!" : ""}`);
  const two = { turnId: "two" };

  test("goes on the host's answer when that has all its words", () => {
    for (const text of ["With the ebb.", "With the e"])
      expect(after(two, text, two)).toEqual([ASK, "With the ", "ebb.!"]);
  });

  test("stays when nothing names its turn", () => {
    expect(after({}, "With the ebb.", {})).toEqual([ASK, "With the ", "ebb.", "With the ebb.!"]);
  });

  test("stays when it has a tool that the host's answer has not", () => {
    const kept = after(two, "With the ebb.", { ...two, toolCalls: calls("row") });
    expect(kept).toEqual([ASK, "With the ", "ebb.", "With the ebb.!"]);
    const same = [host[0]!, host[1]!, it("ebb.", { toolCalls: calls("row") })];
    expect(after(two, "With the ebb.", { ...two, toolCalls: calls("row") }, same)).toEqual([
      ASK,
      "With the ",
      "ebb.!",
    ]);
  });
});
