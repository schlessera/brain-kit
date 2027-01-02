// The host's phases on screen and in words (#4311), driven by the frames a
// host sends through the real client. Timers and `Date.now` are a clock the
// test moves. Queries come from `render()`, never `screen`
// (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import {
  HOST_TIMEOUT_OUTCOME_DETAIL,
  hostStopOutcomeDetail,
  type ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";

import { PhaseRow, TurnPhaseAnnouncer } from "../../src/components/chat/turn-phase.js";
import { TurnStatus } from "../../src/components/chat/turn-status.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { activeChat, useChatStore } from "../../src/stores/chat-store.js";
import { hostFinishing } from "../../src/stores/chat-state.js";
import { handleSocketClose } from "../../src/ws-client/account.js";
import { requestFrame } from "../ask-request-fixtures.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const SESSION = "odysseus-ogygia";
const OTHER = "odysseus-aeolia";
const TURN = "turn-raft";
const REQUEST = "req-raft";

const real = (["setTimeout", "clearTimeout"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
);
const realNow = Object.getOwnPropertyDescriptor(Date, "now")!;
let now = 0;
let timers: { id: number; at: number; run: () => void }[] = [];
beforeEach(() => {
  let seq = 0;
  now = 60_000_000;
  timers = [];
  Object.defineProperty(globalThis, "setTimeout", {
    ...real[0]![1],
    value: (run: () => void, delay = 0) => {
      timers.push({ id: ++seq, at: now + delay, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...real[1]![1],
    value: (id: number) => {
      timers = timers.filter((timer) => timer.id !== id);
    },
  });
  Object.defineProperty(Date, "now", { ...realNow, value: () => now });
});
const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  for (const [key, descriptor] of real) Object.defineProperty(globalThis, key, descriptor);
  Object.defineProperty(Date, "now", realNow);
});
/** Time passes and every timer fires when it is due. */
function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const next = timers.toSorted((a, b) => a.at - b.at)[0];
    if (!next || next.at > end) break;
    timers = timers.filter((timer) => timer !== next);
    now = Math.max(now, next.at);
    act(() => next.run());
  }
  now = end;
}

function Turn() {
  const reply = useChatStore((s) =>
    (s.activeSessionId ? s.buffers[s.activeSessionId] : s.draft)?.messages.findLast(
      (message) => message.role === "assistant",
    ),
  );
  if (!reply) return null;
  return reply.parts.length > 0 ? (
    <PhaseRow message={reply} />
  ) : (
    <TurnStatus message={reply} mode="thinking" />
  );
}

/** The host's work under every reply, so a test sees which one it is drawn on. */
function Replies() {
  const messages = useChatStore((s) => activeChat(s).messages);
  return (
    <>
      {messages
        .filter((message) => message.role === "assistant")
        .map((message) => (
          <div key={message.id} data-reply={message.id}>
            <PhaseRow message={message} />
          </div>
        ))}
    </>
  );
}

/** A chat whose person just sent a message, as the composer leaves it, or one this page opened later. */
function open(session: string | null = SESSION, sent = true) {
  const root = createBrainUiRoot({ storage: null });
  roots.push(root);
  const chat = () => root.stores.chat.getState();
  chat().setActiveSession(session);
  if (session) chat().setMessages(session, []);
  const view = render(
    <BrainUiProvider root={root}>
      <div data-turn="">
        <Turn />
      </div>
      <Replies />
      <TurnPhaseAnnouncer />
    </BrainUiProvider>,
  );
  const send = (text: string, requestId: string) =>
    act(() => {
      chat().addUserMessage(session, text, undefined, undefined, { requestId });
      chat().startAssistantMessage(session, undefined, requestId);
    });
  if (sent) send("Check the raft lashings.", REQUEST);
  const deliver = (frame: object) =>
    act(() => {
      root.connection.handleServerMessage({
        ...(session ? { sessionId: session } : {}),
        requestId: REQUEST,
        turnId: TURN,
        ...frame,
      } as ServerMessage);
      root.connection.flushChatDeltas();
    });
  const phase = (name?: string, over: object = {}) =>
    deliver({ type: "status", status: "thinking", ...(name ? { phase: name } : {}), ...over });
  return {
    root,
    chat,
    deliver,
    phase,
    send,
    rows: () => (session ? chat().buffers[session] : chat().draft)!.messages,
    /** The replies the host's last work is drawn under. */
    finishingUnder: () =>
      [...view.container.querySelectorAll<HTMLElement>("[data-reply]")]
        .filter((row) => row.textContent?.includes("finishing up"))
        .map((row) => row.dataset.reply),
    reply: () =>
      (session ? chat().buffers[session] : chat().draft)!.messages.findLast(
        (message) => message.role === "assistant",
      )!,
    shown: () => view.container.querySelector("[data-turn]")!.textContent ?? "",
    said: () => view.container.querySelector("[data-turn-announcement]")!.textContent,
    /** The backend is done; the host is not. */
    answer: () => {
      deliver({ type: "text_delta", text: "The lashings hold." });
      deliver({ type: "status", status: "idle", requestId: undefined });
    },
    result: (over: object = {}) =>
      deliver({
        type: "result",
        costUsd: 0,
        durationMs: 1,
        numTurns: 1,
        isError: false,
        requestId: undefined,
        ...over,
      }),
    idle: () => deliver({ type: "status", status: "idle", hostTurnComplete: true }),
  };
}

test("a phase that lasts is painted within 150 ms in its own word, and held 600 ms", () => {
  const t = open();
  expect(t.shown()).toContain("thinking");
  t.phase("preparing");
  advance(149);
  expect(t.shown(), "not before its entry delay").toContain("thinking");
  advance(1);
  expect(t.shown()).toContain("getting ready");

  // The next phase starts at once: the painted word keeps its dwell.
  t.phase("starting");
  advance(599);
  expect(t.shown()).toContain("getting ready");
  advance(1);
  expect(t.shown()).toContain("starting the agent");
  advance(2000);
  t.phase("model");
  advance(150);
  expect(t.shown()).toContain("reading the conversation");
});

test("a phase that is over within 100 ms is never painted", () => {
  const t = open();
  t.phase("preparing");
  advance(1000);
  t.phase("starting");
  advance(100);
  t.phase("model");
  const seen = new Set<string>();
  for (let ms = 0; ms < 1000; ms += 10) {
    advance(10);
    seen.add(t.shown());
  }
  expect([...seen].some((word) => word.includes("starting the agent"))).toBe(false);
  expect(t.shown()).toContain("reading the conversation");
});

test("content takes the row at once, whatever the dwell", () => {
  const t = open();
  t.phase("model");
  advance(150);
  expect(t.shown()).toContain("reading the conversation");
  t.deliver({ type: "text_delta", text: "The lashings hold." });
  expect(t.shown(), "in the same render, no timer").toBe("");
  expect(t.reply().hostPhase).toBeUndefined();
  advance(5000);
  expect(t.shown()).toBe("");
});

test("a phase this client does not know, and a status that names none, read as thinking", () => {
  const t = open();
  t.phase("preparing");
  advance(150);
  t.phase("consulting-tiresias");
  advance(600);
  expect(t.shown()).toContain("thinking");
  expect(t.shown()).not.toContain("tiresias");
  t.phase("starting");
  advance(600);
  expect(t.shown()).toContain("starting the agent");
  t.phase();
  advance(600);
  expect(t.shown()).toContain("thinking");
});

test("recording shows under a finished tool until the model works again", () => {
  const t = open();
  t.deliver({ type: "tool_use_start", toolUseId: "tool-knots", toolName: "Edit", toolInput: {} });
  t.deliver({ type: "tool_use_complete", toolUseId: "tool-knots", output: "ok", isError: false });
  expect(t.shown()).toBe("");
  t.phase("recording");
  advance(150);
  expect(t.shown()).toContain("recording changes");
  t.phase("model");
  advance(600);
  expect(t.shown(), "the model's own wait shows no row once content exists").toBe("");
});

test("finishing follows the answer, keeps its dwell past the host's idle, then goes", () => {
  const t = open();
  t.answer();
  t.phase("finishing");
  expect(hostFinishing(t.chat().buffers[SESSION])).toBe(true);
  expect(t.chat().runStates[SESSION], "the turn does not run again").toBeUndefined();
  advance(150);
  expect(t.shown()).toContain("finishing up");
  t.result();
  advance(100);
  t.idle();
  expect(hostFinishing(t.chat().buffers[SESSION])).toBe(false);
  advance(499);
  expect(t.shown()).toContain("finishing up");
  advance(1);
  expect(t.shown()).toBe("");
});

test("a host that finishes within its entry delay shows nothing", () => {
  const t = open();
  t.answer();
  t.phase("finishing");
  advance(100);
  t.idle();
  advance(2000);
  expect(t.shown()).toBe("");
});

test("a dropped connection ends every phase: no later frame may come to end it", () => {
  const t = open();
  t.answer();
  t.phase("finishing");
  expect(hostFinishing(t.chat().buffers[SESSION])).toBe(true);
  act(() => {
    handleSocketClose(
      { stores: t.root.stores, authLock: t.root.authLock, recheckVpn: () => {} },
      { opened: true, code: 1006, reason: "" },
      { revoked: () => {} },
    );
  });
  expect(hostFinishing(t.chat().buffers[SESSION])).toBe(false);
  expect(t.chat().draft, "no empty chat is created for it").toBeNull();
});

test("a phase belongs to its own turn, in a new chat and in a known one", () => {
  const fresh = open(null);
  fresh.phase("preparing", { turnId: undefined, requestId: "req-someone-else" });
  expect(fresh.reply().hostPhase).toBeUndefined();
  fresh.phase("preparing", { turnId: undefined });
  expect(fresh.reply().hostPhase?.name).toBe("preparing");
  cleanup();

  const known = open();
  known.phase("starting", { sessionId: OTHER });
  expect(known.reply().hostPhase, "another chat's").toBeUndefined();
  known.phase("model");
  known.answer();
  known.phase("finishing", { turnId: "turn-before" });
  expect(known.reply().hostPhase, "another turn's").toBeUndefined();
  known.phase("starting");
  expect(known.reply().hostPhase, "nothing starts after the answer").toBeUndefined();
});

test("the start, a long phase once, and the end are announced; short phases are not", () => {
  const t = open();
  expect(t.said(), "nothing before the host accepts").toBe("");
  t.phase("preparing");
  expect(t.said()).toBe("Brain is working");
  advance(1000);
  t.phase("starting");
  advance(1000);
  t.phase("model");
  advance(2999);
  expect(t.said(), "no phase lasted three seconds").toBe("Brain is working");
  advance(1);
  expect(t.said()).toBe("Still reading the conversation");
  advance(60_000);
  expect(t.said()).toBe("Still reading the conversation");
  t.answer();
  t.phase("finishing");
  expect(t.said(), "the answer is not complete before its result").not.toBe("Answer complete");
  t.result();
  t.idle();
  expect(t.said()).toBe("Answer complete");
});

test("a retry is announced once, however often it is tried again", () => {
  const t = open();
  t.phase("model");
  for (const attempt of [2, 3]) {
    t.phase(undefined, { retry: { attempt } });
    expect(t.said()).toBe("Retrying");
    expect(t.shown()).toContain("thinking");
  }
});

test("a cancelled or failed turn is not announced as complete, nor is a chat merely opened", () => {
  for (const over of [{ outcome: "cancelled" }, { outcome: "error", isError: true }]) {
    const t = open();
    t.phase("preparing");
    t.answer();
    t.result(over);
    t.idle();
    expect(t.said()).toBe("Brain is working");
    cleanup();
  }
  const t = open();
  t.phase("preparing");
  t.answer();
  t.result();
  t.idle();
  act(() => {
    t.chat().setMessages(OTHER, []);
    t.chat().setActiveSession(OTHER);
  });
  act(() => t.chat().setActiveSession(SESSION));
  expect(t.said()).toBe("");
});

const EARLIER = "turn-winds";
const FOLLOW_UP = { turnId: "turn-sail", requestId: "req-sail" };
type Chat = ReturnType<typeof open>;

/** What the host sends first to a page that opens the chat while `TURN` runs: nothing of its answer is saved. */
function reopened(): Chat {
  const t = open(SESSION, false);
  t.deliver({
    type: "session_history",
    requestId: undefined,
    turnId: undefined,
    messages: saved(),
  });
  return t;
}
/** The host sends an earlier turn's question again: it still awaits its answer. */
function earlierQuestion(t: Chat) {
  t.deliver({ ...requestFrame("ask_user", "ask-winds", EARLIER, SESSION), awaiting: true });
  const row = t.rows().find((m) => m.turnId === EARLIER);
  expect(row?.askUserExchanges?.[0]?.awaiting, "EARLIER_QUESTION_HAS_ITS_OWN_ROW").toBe(true);
}
const turnsOf = (t: Chat) => t.rows().map((m) => (m.role === "user" ? "prompt" : m.turnId));
const answerOf = (t: Chat) => t.rows().find((m) => m.content === "The lashings hold.")!;

test("a follow-up sent while the host finishes the turn before takes neither its turn nor its question", () => {
  const t = reopened();
  t.deliver(requestFrame("ask_user", "ask-knots", TURN, SESSION));
  t.phase("model");
  // The question's grace window passed: the turn ends, and its card still waits.
  t.deliver({
    type: "tool_result",
    toolUseId: "ask-knots",
    output: JSON.stringify(ASK_DEFERRED_PAYLOAD),
    isError: false,
  });
  t.deliver({ type: "status", status: "idle", requestId: undefined });
  expect(turnsOf(t), "the turn is a question alone").toEqual(["prompt", TURN]);

  // Sent before the host says that it is finishing.
  t.send("Then set the sail.", FOLLOW_UP.requestId);
  const own = t.reply();
  t.phase("finishing");
  expect(turnsOf(t), "FOLLOW_UP_KEEPS_ITS_OWN_REPLY").toEqual([
    "prompt",
    TURN,
    "prompt",
    undefined,
  ]);
  expect(t.reply(), "FOLLOW_UP_STILL_WAITS").toMatchObject({ id: own.id, isStreaming: true });
  expect(t.reply().askUserExchanges, "FOLLOW_UP_TAKES_NO_QUESTION").toBeUndefined();
  expect(t.rows()[1]!.askUserExchanges, "QUESTION_STAYS_WITH_ITS_TURN").toMatchObject([
    { requestId: "ask-knots", turnId: TURN, awaiting: true },
  ]);
  advance(1000);
  expect(t.shown()).toContain("thinking");
  expect(t.finishingUnder(), "no finished answer to stand under").toEqual([]);

  // Its own turn then starts on that same reply.
  t.phase("preparing", FOLLOW_UP);
  advance(600);
  expect(t.shown(), "FOLLOW_UP_SHOWS_ITS_OWN_PHASE").toContain("getting ready");
  t.deliver({ type: "text_delta", text: "The sail is set.", ...FOLLOW_UP });
  expect(t.reply(), "FOLLOW_UP_IS_NAMED_BY_ITS_OWN_TEXT").toMatchObject({
    id: own.id,
    turnId: FOLLOW_UP.turnId,
    content: "The sail is set.",
  });
});

/** Where an earlier turn's question can stand beside the reply the host still works on. */
const PLACES: [string, () => Chat, (string | undefined)[]][] = [
  [
    "alone",
    () => {
      const t = open();
      t.phase("model");
      t.answer();
      return t;
    },
    ["prompt", TURN],
  ],
  [
    "above an earlier turn's question",
    () => {
      const t = open();
      t.phase("model");
      t.answer();
      earlierQuestion(t);
      return t;
    },
    ["prompt", TURN, EARLIER],
  ],
  [
    "in two rows around an earlier turn's question",
    () => {
      const t = reopened();
      // Sent again in the host's order: approvals, then questions, then the running status.
      t.deliver({
        type: "tool_approval_request",
        toolUseId: "tool-knots",
        toolName: "Edit",
        input: { file_path: "workspaces/raft/knots.ts" },
      });
      earlierQuestion(t);
      t.phase("model");
      t.deliver({ type: "tool_result", toolUseId: "tool-knots", output: "ok", isError: false });
      t.answer();
      return t;
    },
    ["prompt", TURN, EARLIER, TURN],
  ],
];

for (const [place, arrange, order] of PLACES) {
  test(`the host's last work stays with its reply, ${place}`, () => {
    const t = arrange();
    expect(turnsOf(t), "ROWS_AS_ARRANGED").toEqual(order);
    const { id } = answerOf(t);
    expect(t.said()).toBe("Brain is working");
    t.phase("finishing");
    expect(hostFinishing(t.chat().buffers[SESSION]), "HOST_IS_FINISHING").toBe(true);
    advance(150);
    expect(t.finishingUnder(), "FINISHING_STANDS_UNDER_THE_ANSWER").toEqual([id]);
    t.result();
    expect(
      t.rows().flatMap((m) => (m.answered ? [m.id] : [])),
      "ONLY_THE_ANSWER_IS_ANSWERED",
    ).toEqual([id]);
    expect(t.said(), "not before the host is done").toBe("Brain is working");
    t.idle();
    expect(hostFinishing(t.chat().buffers[SESSION])).toBe(false);
    expect(t.said(), "ANSWER_IS_ANNOUNCED").toBe("Answer complete");
    advance(600);
    expect(t.finishingUnder(), "the word goes after its dwell").toEqual([]);
    expect(t.said(), "nothing is announced again").toBe("Answer complete");
  });

  test(`a cancelled turn is not announced as complete, ${place}`, () => {
    const t = arrange();
    t.phase("finishing");
    t.result({ outcome: "cancelled" });
    t.idle();
    advance(600);
    expect(t.said()).toBe("Brain is working");
    expect(t.rows().some((m) => m.answered)).toBe(false);
  });

  test(`a later prompt is no longer the finished reply's, ${place}`, () => {
    const t = arrange();
    t.phase("finishing");
    t.send("Then set the sail.", FOLLOW_UP.requestId);
    expect(hostFinishing(t.chat().buffers[SESSION]), "LATER_REPLY_IS_NOT_FINISHING").toBe(false);
    t.phase("preparing", FOLLOW_UP);
    advance(150);
    expect(t.shown()).toContain("getting ready");
    expect(t.reply().hostPhase?.name, "LATER_REPLY_HAS_ITS_OWN_PHASE").toBe("preparing");
  });
}

const saved = () => [{ role: "user", content: "Check the raft lashings.", toolCalls: [] }];
/** The next message leaves the composer once the backend is idle. The host has neither started nor queued it. */
function sendNext(t: Chat) {
  const text = "Then set the sail.";
  const { requestId } = FOLLOW_UP;
  const drafts = t.root.stores.drafts.getState();
  act(() =>
    drafts.beginSnapshotSend({
      requestId,
      draftId: drafts.idFor(SESSION),
      sessionId: SESSION,
      text,
      attachments: [],
      draftRef: null,
      message: { type: "chat_message", sessionId: SESSION, text, requestId },
    }),
  );
  t.send(text, requestId);
  const own = t.reply();
  expect(own, "FOLLOW_UP_OPENS_ITS_OWN_REPLY").toMatchObject({ requestId, isStreaming: true });
  expect(own.turnId, "the host has not named its turn").toBeUndefined();
  return own;
}
/** Nothing the host said of the turn before reached the message sent since. */
function expectWaiting(t: Chat, own: ReturnType<typeof sendNext>, when: string) {
  expect(t.rows().at(-1), `FOLLOW_UP_REPLY_IS_UNTOUCHED ${when}`).toEqual(own);
  expect(t.chat().buffers[SESSION]!.isStreaming, `CHAT_STILL_STREAMS ${when}`).toBe(true);
  expect(t.root.stores.drafts.getState().sends[FOLLOW_UP.requestId]?.state).toBe("pending");
  expect(t.said(), `NOTHING_IS_COMPLETE ${when}`).not.toBe("Answer complete");
}
/** The host then runs the message's own turn: only that turn's end ends its reply. */
function runNext(t: Chat, own: ReturnType<typeof sendNext>) {
  const { turnId } = FOLLOW_UP;
  t.deliver({ type: "session_info", isNew: false, ...FOLLOW_UP });
  t.phase("preparing", FOLLOW_UP);
  t.deliver({ type: "text_delta", text: "The sail is set.", ...FOLLOW_UP });
  t.deliver({ type: "status", status: "idle", requestId: undefined, turnId });
  expect(t.said(), "not complete before its own result").toBe("Brain is working");
  expect(t.reply().answered, "NOT_ANSWERED_BEFORE_ITS_OWN_RESULT").toBeUndefined();
  t.result({ turnId });
  t.deliver({ type: "status", status: "idle", hostTurnComplete: true, ...FOLLOW_UP });
  expect(t.reply(), "FOLLOW_UP_ENDS_ON_ITS_OWN_ROW").toMatchObject({
    id: own.id,
    turnId,
    content: "The sail is set.",
    isStreaming: false,
    answered: true,
  });
  expect(t.chat().buffers[SESSION]!.isStreaming).toBe(false);
  expect(t.said(), "FOLLOW_UP_IS_ANNOUNCED").toBe("Answer complete");
}

for (const [place, arrange] of PLACES)
  test(`a message sent before the result of the turn before keeps its own reply, ${place}`, () => {
    const t = arrange();
    const { id } = answerOf(t);
    const own = sendNext(t);
    t.phase("finishing");
    expectWaiting(t, own, "while the host finishes");
    t.result({ costUsd: 0.42 });
    expectWaiting(t, own, "after that turn's result");
    expect(
      t.rows().flatMap((m) => (m.answered ? [m.id] : [])),
      "THE_ANSWER_BEFORE_IS_ANSWERED",
    ).toEqual([id]);
    t.deliver({
      type: "turn_journal",
      journal: { state: "complete", costUsd: 0.42, costIsEstimate: false },
    });
    t.idle();
    expectWaiting(t, own, "after the host's idle");
    const { journals } = t.chat().buffers[SESSION]!;
    expect(journals?.[TURN]?.costUsd, "COST_STAYS_WITH_ITS_TURN").toBe(0.42);
    expect(journals?.[FOLLOW_UP.turnId]).toBeUndefined();
    runNext(t, own);
    expect(t.rows().find((m) => m.id === id)).toMatchObject({
      content: "The lashings hold.",
      turnId: TURN,
      answered: true,
    });
  });

test("a message sent before the result of a turn that only asked leaves the question its end", () => {
  const t = reopened();
  t.deliver(requestFrame("ask_user", "ask-knots", TURN, SESSION));
  t.phase("model");
  t.deliver({
    type: "tool_result",
    toolUseId: "ask-knots",
    output: JSON.stringify(ASK_DEFERRED_PAYLOAD),
    isError: false,
  });
  t.deliver({ type: "status", status: "idle", requestId: undefined });
  const own = sendNext(t);
  t.phase("finishing");
  t.result();
  expectWaiting(t, own, "after that turn's result");
  expect(turnsOf(t)).toEqual(["prompt", TURN, "prompt", undefined]);
  expect(t.rows()[1], "THE_QUESTION_IS_ITS_TURNS_REPLY").toMatchObject({
    answered: true,
    askUserExchanges: [{ requestId: "ask-knots", turnId: TURN, awaiting: true }],
  });
  t.idle();
  expectWaiting(t, own, "after the host's idle");
  runNext(t, own);
});

const FAILURE = { errorClass: "overloaded", message: "The winds are against us." };
/** What the page holds of the turn that ends. Its row, if it gets one, stands right below its prompt. */
const BEFORE: [string, () => Chat][] = [
  ["with an answer", PLACES[0]![1]],
  [
    "with an empty reply that names no turn",
    () => {
      const t = open();
      t.phase("model");
      t.deliver({ type: "status", status: "idle", requestId: undefined });
      expect(turnsOf(t), "ROWS_AS_ARRANGED").toEqual(["prompt", undefined]);
      return t;
    },
  ],
  [
    "with no reply on this page",
    () => {
      const t = reopened();
      t.phase("model");
      t.deliver({ type: "status", status: "idle", requestId: undefined });
      expect(turnsOf(t), "ROWS_AS_ARRANGED").toEqual(["prompt"]);
      return t;
    },
  ],
];
/** How that turn can end, and what its own row then says. */
const ENDS: [string, object, object | null][] = [
  ["is cancelled", { outcome: "cancelled" }, null],
  [
    "times out",
    { outcome: "cancelled", outcomeDetail: HOST_TIMEOUT_OUTCOME_DETAIL },
    { runtimeNotice: { cause: "timeout" } },
  ],
  [
    "is stopped by the host",
    { outcome: "cancelled", outcomeDetail: hostStopOutcomeDetail("change_journal") },
    { runtimeNotice: { cause: "host_stop", hostStop: "change_journal" } },
  ],
  [
    "fails",
    {
      outcome: "error",
      isError: true,
      failure: FAILURE,
      retryOfTurnId: TURN,
      retrySentAt: 59_000_000,
    },
    { turnId: TURN, failure: FAILURE, retryOfTurnId: TURN, retrySentAt: 59_000_000 },
  ],
  [
    "fails on a host that names no outcome",
    { isError: true, failure: FAILURE },
    { turnId: TURN, failure: FAILURE },
  ],
];
for (const [held, arrange] of BEFORE)
  for (const [ends, over, says] of ENDS)
    test(`a turn ${held} that ${ends} says so above the message sent since`, () => {
      const t = arrange();
      const own = sendNext(t);
      t.phase("finishing");
      t.result(over);
      expectWaiting(t, own, "after that turn's result");
      t.idle();
      expectWaiting(t, own, "after the host's idle");
      if (says) expect(t.rows()[1], "THE_TURN_SAYS_HOW_IT_ENDED").toMatchObject(says);
      const contents = t.rows().flatMap((m) => (m.role === "user" ? [m.content] : []));
      expect(contents).toEqual(["Check the raft lashings.", "Then set the sail."]);
      expect(t.rows().at(-2)!.role, "THE_MESSAGE_STANDS_ABOVE_ITS_REPLY").toBe("user");
      expect(t.rows().some((m) => m.answered)).toBe(false);
      runNext(t, own);
    });

for (const [held, arrange] of BEFORE)
  test(`an error of a turn ${held} is not the message's sent since`, () => {
    const t = arrange();
    const own = sendNext(t);
    t.phase("finishing");
    t.deliver({ type: "error", code: "BACKEND_ERROR", message: FAILURE.message });
    expectWaiting(t, own, "after that turn's error");
    expect(t.rows()[1], "THE_ERROR_STANDS_WITH_ITS_TURN").toMatchObject({
      turnId: TURN,
      failure: { message: FAILURE.message },
    });
    t.result({ outcome: "error", isError: true });
    t.idle();
    expectWaiting(t, own, "after that turn's end");
    expect(t.rows().filter((m) => m.failure)).toHaveLength(1);
    runNext(t, own);
  });

test("a history read after that result keeps the message sent since and its reply", () => {
  const t = reopened();
  t.phase("model");
  t.answer();
  const own = sendNext(t);
  t.phase("finishing");
  t.result();
  t.idle();
  const contents = () => t.rows().map((m) => [m.role, m.content]);
  const before = [
    ["user", "Check the raft lashings."],
    ["assistant", "The lashings hold."],
    ["user", "Then set the sail."],
  ];
  for (const frame of [
    {
      type: "session_history",
      messages: [
        ...saved(),
        { role: "assistant", content: "The lashings hold.", toolCalls: [], turnId: TURN },
      ],
    },
    { type: "status", status: "idle", detail: "Session loaded" },
  ])
    t.deliver({ ...frame, requestId: undefined, turnId: undefined });
  expect(contents(), "REPLAY_KEEPS_THE_MESSAGE").toEqual([...before, ["assistant", ""]]);
  expect(t.reply(), "REPLAY_KEEPS_ITS_REPLY_OPEN").toMatchObject({
    requestId: FOLLOW_UP.requestId,
    isStreaming: true,
  });
  runNext(t, { ...own, id: t.reply().id });
  expect(contents()).toEqual([...before, ["assistant", "The sail is set."]]);
});

/** Ends that are the sent message's own, or that name no turn: each still closes its reply. */
const OWN_ENDS: [string, object[], object][] = [
  [
    "of the turn the host named for it",
    [{ type: "session_info", isNew: false, ...FOLLOW_UP }],
    { turnId: FOLLOW_UP.turnId, outcome: "success" },
  ],
  [
    "of the turn that writes it, its receipt unseen",
    [{ type: "text_delta", text: "The sail is set.", ...FOLLOW_UP }],
    { turnId: FOLLOW_UP.turnId, outcome: "success" },
  ],
  ["on a host that names no turns", [], { turnId: undefined }],
];
for (const [name, frames, over] of OWN_ENDS)
  test(`a result ${name} ends the sent message's reply`, () => {
    const t = PLACES[0]![1]();
    const own = sendNext(t);
    for (const frame of frames) t.deliver(frame);
    t.result(over);
    expect(t.reply(), "OWN_RESULT_ENDS_THE_REPLY").toMatchObject({
      id: own.id,
      isStreaming: false,
      answered: true,
    });
    expect(t.chat().buffers[SESSION]!.isStreaming).toBe(false);
    expect(t.said()).toBe("Answer complete");
  });

test("a failed result on a host that names no turns fails the sent message's reply", () => {
  const t = PLACES[0]![1]();
  const own = sendNext(t);
  t.result({ turnId: undefined, isError: true, failure: FAILURE });
  expect(t.reply(), "OWN_FAILURE_ENDS_THE_REPLY").toMatchObject({
    id: own.id,
    isStreaming: false,
    failure: FAILURE,
  });
  expect(t.reply().answered).toBeUndefined();
  expect(t.chat().buffers[SESSION]!.isStreaming).toBe(false);
});
