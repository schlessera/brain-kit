// The host's phases on screen and in words (#4311), driven by the frames a
// host sends through the real client. Timers and `Date.now` are a clock the
// test moves. Queries come from `render()`, never `screen`
// (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";

import { PhaseRow, TurnPhaseAnnouncer } from "../../src/components/chat/turn-phase.js";
import { TurnStatus } from "../../src/components/chat/turn-status.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { useChatStore } from "../../src/stores/chat-store.js";
import { hostFinishing } from "../../src/stores/chat-state.js";
import { handleSocketClose } from "../../src/ws-client/account.js";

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

/** A chat whose person just sent a message, as the composer leaves it. */
function open(session: string | null = SESSION) {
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
      <TurnPhaseAnnouncer />
    </BrainUiProvider>,
  );
  act(() => {
    chat().addUserMessage(session, "Check the raft lashings.", undefined, undefined, {
      requestId: REQUEST,
    });
    chat().startAssistantMessage(session, undefined, REQUEST);
  });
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
