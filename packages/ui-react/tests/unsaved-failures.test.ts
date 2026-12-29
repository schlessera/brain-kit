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
