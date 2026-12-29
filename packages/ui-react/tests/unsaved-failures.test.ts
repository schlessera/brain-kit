/**
 * What a history replay does with a turn that failed on this page and that the
 * host's history does not hold (#577). The store is real; `history` stands in
 * for the host's rows as the frame handler hands them over. The client's side
 * is in `session-readiness.test.ts`, the browser's in
 * `connection-diagnostics-runtime.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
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
    expect(drawn()).toEqual([...NEWS, ASK, "She is near."]);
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
