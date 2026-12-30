// The cross-backend handoff review (#61), rendered against a real root whose
// socket is fake: what is asserted is the frames this client sent, what the
// sheet shows, and the store it leaves behind.
import { registerHandoffDom, unregisterHandoffDom } from "./handoff-dom.js";
registerHandoffDom();

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";

// `screen` binds to the document at import, before this file registers one.
const screen = {
  get q() {
    return within(document.body);
  },
};

import {
  composeHandoffText,
  composeRetriedHandoffText,
  HANDOFF_RETRIED_HEADING,
  HANDOFF_RETRY_CAPABILITY,
  HANDOFF_RETRY_NOT_FIRST,
  PROTOCOL_REV,
  type AttachmentFile,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { TurnError } from "../../src/components/chat/turn-error.js";
import { HandoffSheet } from "../../src/components/chat/handoff-sheet.js";
import { HandoffCard, sentAtLabel } from "../../src/components/chat/handoff-links.js";
import { StateRoomNotice } from "../../src/components/chat/state-room-notice.js";
import { retryLength } from "../../src/components/chat/handoff-sheet.js";
import { failedAsk, withoutFailedAsk } from "../../src/lib/handoff.js";
import { clockTime } from "../../src/lib/format-time.js";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import type { ChatMessage } from "../../src/stores/chat-state.js";
import { useChatStore } from "../../src/stores/chat-store.js";
import { permitImage, photoSetFile, recorded, SET_ID } from "../photo-set-fixtures.js";

afterEach(cleanup);
afterAll(unregisterHandoffDom);

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  constructor() {
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  frames(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw));
  }
}

const realWebSocket = globalThis.WebSocket;
beforeEach(() => {
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  globalThis.WebSocket = realWebSocket;
});

const roots: BrainUiRoot[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.dispose();
});

/** Like ChatPage: re-renders the sheet whenever any session's run state moves. */
function Page() {
  useChatStore((s) => s.runStates);
  return <HandoffSheet />;
}

let n = 0;
const message = (role: "user" | "assistant", content: string): ChatMessage => ({
  id: `m${++n}`,
  role,
  content,
  toolCalls: [],
  parts: [],
  isStreaming: false,
  timestamp: 0,
});

function setup(opts: { summarize?: boolean; holdHello?: boolean; local?: boolean } = {}) {
  const root = createBrainUiRoot({ storage: null, storagePrefix: "handoff-test" });
  roots.push(root);
  Object.assign(root.api, {
    fileResolve: async (path: string) => ({
      path,
      ancestors: [],
      exists: path !== "plans/missing.md",
      type: "file",
    }),
    sessions: async () => ({ sessions: [] }),
  });
  root.connection.connect();
  const socket = FakeSocket.instances.at(-1)!;
  act(() => socket.open());
  if (!opts.holdHello)
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: opts.local ? { handoffSummary: false } : {},
      }),
    );
  root.stores.provider.setState({
    available: [
      { id: "claude", label: "Claude Opus", backendId: "claude" },
      { id: "codex", label: "Codex", backendId: "pi", billingMode: "api" },
    ],
    backends: {
      claude: {
        id: "claude",
        capabilities: {
          concurrentSessions: true,
          followUp: false,
          autonomous: opts.summarize !== false,
        },
      },
      pi: {
        id: "pi",
        capabilities: { concurrentSessions: true, followUp: true, autonomous: false },
      },
    },
    pinnedId: "claude",
    loaded: true,
  });
  const chat = root.stores.chat.getState();
  chat.setActiveSession("src");
  chat.setSessionBackend("src", "claude");
  chat.setMessages("src", [
    message("user", "Plan the return to Ithaca, see plans/ithaca.md."),
    message("assistant", "Sail past the Sirens."),
  ]);
  render(
    <BrainUiProvider root={root}>
      <Page />
    </BrainUiProvider>,
  );
  return { root, socket };
}

function open(root: BrainUiRoot, handoffId = "h-ithaca-0001") {
  act(() => root.stores.handoff.getState().open("src", handoffId));
}

const textarea = () => screen.q.getByLabelText("Handoff · edit freely") as HTMLTextAreaElement;
const start = () => screen.q.getByRole("button", { name: /Start new chat on/ });
/**
 * React's input polyfill (see tests/render/dom.ts) reads a change through
 * the focused field on a key event, as a reader's typing produces.
 */
function typeInto(field: HTMLElement, value: string) {
  act(() => field.focus());
  fireEvent.change(field, { target: { value } });
  fireEvent.keyUp(field, { key: "a" });
}
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

describe("opening the review", () => {
  test("session_too_large preselects the source profile, even after other profiles in the roster", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      root.stores.provider.setState({
        available: [
          { id: "codex", label: "Codex", backendId: "pi" },
          { id: "sonnet", label: "Claude Sonnet", backendId: "claude" },
          { id: "claude", label: "Claude Opus", backendId: "claude" },
        ],
      }),
    );
    const failed: ChatMessage = {
      ...message("assistant", ""),
      failure: {
        errorClass: "session_too_large",
        message: "Conversation exceeds runtime state capacity",
      },
    };
    render(
      <BrainUiProvider root={root}>
        <TurnError message={failed} latest />
      </BrainUiProvider>,
    );
    fireEvent.click(screen.q.getByRole("button", { name: "Continue in a new conversation" }));
    await flush();
    const select = screen.q.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("claude");
    expect(select.selectedOptions[0]!.textContent).toBe("Claude Opus · new conversation · claude");
    expect(socket.frames().some((f) => f.type === "chat_message")).toBe(false);
    fireEvent.click(start());
    const sent = socket.frames().filter((f) => f.type === "chat_message");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ providerId: "claude", handoff: { sourceSessionId: "src" } });
    expect(sent[0]!.sessionId).toBeUndefined();
  });

  test("the long-chat notice opens the review on the source profile and starts a linked chat; the source is unchanged (#5695)", async () => {
    const { root, socket } = setup({ summarize: false });
    Object.assign(root.api, { status: async () => ({}) });
    act(() =>
      root.stores.provider.setState({
        available: [
          { id: "codex", label: "Codex", backendId: "pi" },
          { id: "sonnet", label: "Claude Sonnet", backendId: "claude" },
          { id: "claude", label: "Claude Opus", backendId: "claude" },
        ],
      }),
    );
    act(() =>
      root.stores.chat.getState().setContextSize("src", {
        promptTokens: 720_000,
        baselineTokens: 82_000,
        observedAt: Date.now(),
      }),
    );
    const source = root.stores.chat.getState().buffers.src!.messages;
    render(
      <BrainUiProvider root={root}>
        <StateRoomNotice onDismissFocus={() => {}} />
      </BrainUiProvider>,
    );
    expect(document.querySelector('[data-long-chat-notice="size"]')?.textContent).toContain(
      "re-reads about 720K tokens with every message",
    );
    fireEvent.click(screen.q.getByRole("button", { name: "Continue in a new conversation" }));
    await flush();
    expect(root.stores.handoff.getState().sheet).toMatchObject({
      sourceSessionId: "src",
      preferSourceProfile: true,
    });
    expect((screen.q.getByRole("combobox") as HTMLSelectElement).value).toBe("claude");
    fireEvent.click(start());
    const sent = socket.frames().filter((f) => f.type === "chat_message");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ providerId: "claude", handoff: { sourceSessionId: "src" } });
    expect(sent[0]!.sessionId).toBeUndefined();
    expect(root.stores.chat.getState().buffers.src!.messages, "the source is untouched").toBe(
      source,
    );
  });

  test("a single-backend host can start a reviewed handoff on its own profile", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      root.stores.provider.setState({
        available: [{ id: "claude", label: "Claude Opus", backendId: "claude" }],
      }),
    );
    open(root);
    await flush();
    expect((screen.q.getByRole("combobox") as HTMLSelectElement).value).toBe("claude");
    fireEvent.click(start());
    expect(
      socket
        .frames()
        .filter((f) => f.type === "chat_message")
        .map((f) => f.providerId),
    ).toEqual(["claude"]);
  });

  test("drafts without a model first, then runs one summary on the source's backend and shows it, with its cost", async () => {
    const { root, socket } = setup();
    open(root);
    await flush();
    expect(textarea().value).toBe(
      "Asked: Plan the return to Ithaca, see plans/ithaca.md.\n\nAnswer: Sail past the Sirens.",
    );
    const prepare = socket.frames().filter((f) => f.type === "handoff_prepare");
    expect(prepare).toEqual([
      { type: "handoff_prepare", handoffId: "h-ithaca-0001-p1", sourceSessionId: "src", turns: 1 },
    ]);
    expect(screen.q.getByText("Drafting a summary with Claude Opus · spends")).toBeTruthy();
    // Nothing reaches a destination before Start.
    expect(socket.frames().some((f) => f.type === "chat_message")).toBe(false);

    act(() =>
      socket.deliver({
        type: "handoff_draft",
        handoffId: "h-ithaca-0001-p1",
        state: "ready",
        text: "Odysseus is sailing home.",
        costUsd: 0.03,
      }),
    );
    expect(textarea().value).toBe("Odysseus is sailing home.");
    expect(screen.q.getByText("summarized by Claude Opus · $0.03")).toBeTruthy();
    expect(screen.q.getByText("plans/ithaca.md")).toBeTruthy();
    expect(screen.q.getByRole("combobox")).toBe(document.activeElement as HTMLElement);
    expect((screen.q.getByRole("combobox") as HTMLSelectElement).value).toBe("codex");
    // The source profile is offered; ordinary entry keeps its other-backend default.
    expect(
      [...screen.q.getByRole("combobox").querySelectorAll("option")].map((o) => o.textContent),
    ).toEqual(["Claude Opus · new conversation · claude", "Codex · pi · spends"]);
  });

  test("an unknown cost reads unknown, never $0", async () => {
    const { root, socket } = setup();
    open(root);
    await flush();
    act(() =>
      socket.deliver({
        type: "handoff_draft",
        handoffId: "h-ithaca-0001-p1",
        state: "ready",
        text: "Sailing.",
      }),
    );
    expect(screen.q.getByText("summarized by Claude Opus · cost unknown")).toBeTruthy();
  });

  test("typing stops the run and keeps what was written; a late summary does not overwrite it", async () => {
    const { root, socket } = setup();
    open(root);
    await flush();
    typeInto(textarea(), "My own words.");
    expect(socket.frames().filter((f) => f.type === "handoff_prepare_cancel")).toEqual([
      { type: "handoff_prepare_cancel", handoffId: "h-ithaca-0001-p1" },
    ]);
    act(() =>
      socket.deliver({
        type: "handoff_draft",
        handoffId: "h-ithaca-0001-p1",
        state: "ready",
        text: "Late summary.",
      }),
    );
    expect(textarea().value).toBe("My own words.");
  });

  test("a backend that cannot summarize gets the labelled no-model draft and no run", async () => {
    const { root, socket } = setup({ summarize: false });
    open(root);
    await flush();
    expect(socket.frames().some((f) => f.type === "handoff_prepare")).toBe(false);
    expect(screen.q.getByText("drafted from the last 6 messages · no model")).toBeTruthy();
  });

  // Local mode refuses every summary (#3135), whatever the backend can do.
  const LOCAL_NOTE = "No summary: This action is not available in local mode.";
  for (const summarize of [true, false])
    test(`a local server's ${summarize ? "capable" : "incapable"} backend: the no-model draft with the reason, and nothing asked for`, async () => {
      const { root, socket } = setup({ local: true, summarize });
      open(root);
      await flush();
      expect(textarea().value).toContain("Answer: Sail past the Sirens.");
      expect(screen.q.getByText("drafted from the last 6 messages · no model")).toBeTruthy();
      expect(screen.q.getByText(LOCAL_NOTE)).toBeTruthy();
      expect(screen.q.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(textarea().getAttribute("aria-busy")).toBeNull();

      // Writing and starting work as ever, and still ask for no summary.
      typeInto(textarea(), "My own words.");
      expect(screen.q.getByText("your text")).toBeTruthy();
      act(() => start().click());
      expect(
        socket.frames().filter((f) => f.type === "chat_message" || f.type.startsWith("handoff")),
      ).toEqual([
        expect.objectContaining({ type: "chat_message", text: "My own words.", source: "handoff" }),
      ]);
    });

  test("a local server's Refresh takes the new messages and asks for no summary", async () => {
    const { root, socket } = setup({ local: true });
    open(root);
    await flush();
    act(() => {
      const chat = root.stores.chat.getState();
      chat.setMessages("src", [
        ...chat.buffers.src!.messages,
        message("user", "And Scylla?"),
        message("assistant", "Keep to her side."),
      ]);
    });
    act(() => screen.q.getByRole("button", { name: "Refresh draft" }).click());
    await flush();
    expect(textarea().value).toContain("Answer: Keep to her side.");
    expect(screen.q.getByText(LOCAL_NOTE)).toBeTruthy();
    expect(socket.frames().some((f) => f.type.startsWith("handoff"))).toBe(false);
  });

  test("a refused summary keeps the no-model draft and says why; a new connection's hello decides again", async () => {
    const { root, socket } = setup();
    open(root);
    await flush();
    act(() =>
      socket.deliver({
        type: "handoff_draft",
        handoffId: "h-ithaca-0001-p1",
        state: "failed",
        message: "The brain directory was replaced after the server started.",
      }),
    );
    expect(screen.q.getByText("drafted from the last 6 messages · no model")).toBeTruthy();
    expect(
      screen.q.getByText("No summary: The brain directory was replaced after the server started."),
    ).toBeTruthy();
    expect(root.stores.handoff.getState().summarySupported).toBe(true);
    act(() => socket.close());
    expect(root.stores.handoff.getState().summarySupported).toBeNull();
  });

  test("over the limit, Start is disabled with the reason", async () => {
    const { root } = setup({ summarize: false });
    open(root);
    await flush();
    typeInto(textarea(), "x".repeat(4001));
    expect(start().getAttribute("aria-disabled")).toBe("true");
    expect(screen.q.getByText(/shorten the handoff/)).toBeTruthy();
  });
});

describe("a configured profile that cannot run (#1044)", () => {
  const proxy = {
    id: "ithaca-proxy",
    label: "Ithaca proxy",
    reason: "needs-credentials" as const,
    backendId: "claude",
  };
  const options = () => [...screen.q.getByRole("combobox").querySelectorAll("option")];

  /** Source on pi, so Claude's profiles are the destinations. */
  function fromPi(available: Array<{ id: string; label: string; backendId: string }>) {
    const ctx = setup({ summarize: false });
    act(() => {
      ctx.root.stores.provider.setState({ available, unavailable: [proxy], pinnedId: "codex" });
      ctx.root.stores.chat.getState().setSessionBackend("src", "pi");
    });
    open(ctx.root);
    return ctx;
  }

  test("is listed after the runnable ones, disabled, reading needs credentials, and cannot be chosen", async () => {
    const { socket } = fromPi([
      { id: "claude", label: "Claude Opus", backendId: "claude" },
      { id: "codex", label: "Codex", backendId: "pi" },
    ]);
    await flush();
    expect(options().map((o) => [o.textContent, o.disabled])).toEqual([
      ["Claude Opus · claude", false],
      ["Codex · new conversation · pi", false],
      ["Ithaca proxy · claude — needs credentials", true],
    ]);
    const select = screen.q.getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "ithaca-proxy" } });
    expect(select.value).toBe("claude");
    typeInto(textarea(), "Odysseus is sailing home.");
    fireEvent.click(start());
    expect(
      socket
        .frames()
        .filter((f) => f.type === "chat_message")
        .map((f) => f.providerId),
    ).toEqual(["claude"]);
  });

  test("as the only choice, Start stays disabled with the reason and nothing is sent", async () => {
    const { socket } = fromPi([]);
    await flush();
    expect(options().map((o) => [o.textContent, o.disabled])).toEqual([
      ["Ithaca proxy · claude — needs credentials", true],
    ]);
    typeInto(textarea(), "Odysseus is sailing home.");
    expect(start().getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.q.getByText(/Nothing is sent until you start it\. · needs credentials/),
    ).toBeTruthy();
    fireEvent.click(start());
    expect(socket.frames().some((f) => f.type === "chat_message")).toBe(false);
  });

  test("own-backend profiles are offered, with unavailable ones disabled", async () => {
    setup({ summarize: false });
    const root = roots.at(-1)!;
    act(() => root.stores.provider.setState({ unavailable: [proxy] }));
    open(root);
    await flush();
    expect(options().map((o) => [o.textContent, o.disabled])).toEqual([
      ["Claude Opus · new conversation · claude", false],
      ["Codex · pi · spends", false],
      ["Ithaca proxy · claude — needs credentials", true],
    ]);
  });
});

describe("starting the new chat", () => {
  test("an open transport without hello cannot consume the reviewed handoff", async () => {
    const { root, socket } = setup({ summarize: false, holdHello: true });
    open(root);
    await flush();
    typeInto(textarea(), "Odysseus is sailing home.");
    fireEvent.click(start());
    expect(root.stores.handoff.getState().phase.kind).toBe("review");
    expect(socket.frames().filter((f) => f.type === "chat_message")).toHaveLength(0);
    act(() =>
      socket.deliver({ type: "server_hello", protocolRev: PROTOCOL_REV, capabilities: {} }),
    );
    fireEvent.click(start());
    expect(socket.frames().filter((f) => f.type === "chat_message")).toHaveLength(1);
  });

  test("sends exactly the reviewed text and readable references, keyed by the handoff; a missing reference is listed, not sent", async () => {
    const { root, socket } = setup({ summarize: false });
    open(root);
    await flush();
    fireEvent.click(screen.q.getByRole("button", { name: "+ add a file" }));
    typeInto(screen.q.getByLabelText("Brain file path"), "plans/missing.md");
    fireEvent.submit(screen.q.getByLabelText("Brain file path").closest("form")!);
    await flush();
    expect(screen.q.getAllByText(/plans\/missing\.md/).length).toBeGreaterThan(1); // chip and Not carried over
    typeInto(textarea(), "Odysseus is sailing home.");
    fireEvent.click(start());
    const sent = socket.frames().filter((f) => f.type === "chat_message");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      text: "Odysseus is sailing home.",
      providerId: "codex",
      source: "handoff",
      draftId: "h-ithaca-0001",
      handoff: {
        handoffId: "h-ithaca-0001",
        sourceSessionId: "src",
        references: ["plans/ithaca.md"],
      },
    });
    expect(screen.q.getByText("Starting new chat on Codex…")).toBeTruthy();

    // The destination names itself: its buffer holds the reviewed message as a handoff, and the view follows.
    act(() =>
      socket.deliver({
        type: "session_info",
        sessionId: "dst",
        isNew: true,
        backendId: "pi",
        providerId: "codex",
        draftId: "h-ithaca-0001",
        requestId: sent[0]!.requestId,
      }),
    );
    const chat = root.stores.chat.getState();
    expect(chat.activeSessionId).toBe("dst");
    expect(chat.buffers.dst!.messages[0]).toMatchObject({
      role: "user",
      source: "handoff",
      content: "Odysseus is sailing home.\n\nReferences:\n- plans/ithaca.md",
    });
    // The source is untouched and gains a forward link.
    expect(chat.buffers.src!.messages).toHaveLength(2);
    expect(root.stores.handoff.getState().forward.src?.map((l) => l.sessionId)).toEqual(["dst"]);
    expect(root.stores.handoff.getState().sheet).toBeNull();
  });

  test("a refusal keeps the text and offers Try again with the same key", async () => {
    const { root, socket } = setup({ summarize: false });
    open(root);
    await flush();
    fireEvent.click(start());
    const first = socket.frames().find((f) => f.type === "chat_message")!;
    act(() =>
      socket.deliver({
        type: "error",
        code: "HANDOFF_REJECTED",
        message: "Not readable by pi: plans/ithaca.md.",
        requestId: first.requestId,
      }),
    );
    expect(screen.q.getByText(/Couldn't start the new chat: Not readable by pi/)).toBeTruthy();
    expect(textarea().value).toContain("Asked:");
    fireEvent.click(screen.q.getByRole("button", { name: "Try again" }));
    const sends = socket.frames().filter((f) => f.type === "chat_message");
    expect(sends).toHaveLength(2);
    expect(sends[1]!.handoff.handoffId).toBe(first.handoff.handoffId);
    expect(sends[1]!.requestId).not.toBe(first.requestId);
  });

  test("a lost acknowledgement turns uncertain; Check again asks without creating and opens what it finds", async () => {
    const { root, socket } = setup({ summarize: false });
    open(root);
    await flush();
    fireEvent.click(start());
    act(() => socket.close(1006));
    expect(screen.q.getByText(/Didn't hear back/)).toBeTruthy();
    // The client reconnects; everything sent from here on is new.
    act(() => {
      root.connection.reconnectNow();
      FakeSocket.instances.at(-1)!.open();
    });
    const next = FakeSocket.instances.at(-1)!;
    act(() => next.deliver({ type: "server_hello", protocolRev: PROTOCOL_REV, capabilities: {} }));
    const before = next.frames().length;
    fireEvent.click(screen.q.getByRole("button", { name: "Check again" }));
    const after = () => next.frames().slice(before);
    expect(after().filter((f) => f.type === "handoff_status")).toEqual([
      { type: "handoff_status", handoffId: "h-ithaca-0001" },
    ]);
    expect(after().some((f) => f.type === "chat_message")).toBe(false);
    act(() =>
      next.deliver({
        type: "handoff_receipt",
        handoffId: "h-ithaca-0001",
        state: "created",
        sessionId: "dst",
      }),
    );
    expect(root.stores.chat.getState().activeSessionId).toBe("dst");
    expect(after().filter((f) => f.type === "session_resume")).toEqual([
      { type: "session_resume", sessionId: "dst" },
    ]);
    expect(
      [...new Set([socket, next])]
        .flatMap((s) => s.frames())
        .filter((f) => f.type === "chat_message"),
    ).toHaveLength(1);
  });

  test("Esc cancels and stops a running summary", async () => {
    const { root, socket } = setup();
    open(root);
    await flush();
    // A real Escape reaches the field that holds focus; focus it first, as
    // typeInto does. Unfocused, happy-dom's change polyfill (tests/render/dom.ts)
    // depends on whichever field an earlier test left it tracking.
    act(() => textarea().focus());
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(root.stores.handoff.getState().sheet).toBeNull();
    expect(socket.frames().filter((f) => f.type === "handoff_prepare_cancel")).toHaveLength(1);
  });
});

describe("review findings: the run's lifetime and the snapshot's freshness", () => {
  test("an ordinary re-render (a source reply streaming) does not stop the summary", async () => {
    const { root, socket } = setup();
    open(root);
    await flush();
    expect(socket.frames().filter((f) => f.type === "handoff_prepare")).toEqual([
      { type: "handoff_prepare", handoffId: "h-ithaca-0001-p1", sourceSessionId: "src", turns: 1 },
    ]);
    act(() => {
      root.stores.chat.getState().setRunState("other", "streaming");
      root.stores.chat.getState().setRunState("other", "idle");
    });
    await flush();
    expect(socket.frames().filter((f) => f.type === "handoff_prepare_cancel")).toEqual([]);
  });

  test("a dropped socket settles the running summary into the no-model draft without restarting it", async () => {
    const { root, socket } = setup();
    open(root);
    await flush();
    act(() => socket.close(1006));
    await flush();
    expect(screen.q.getByText("drafted from the last 6 messages · no model")).toBeTruthy();
    expect(screen.q.getByText(/The connection dropped/)).toBeTruthy();
    expect(socket.frames().filter((f) => f.type === "handoff_prepare")).toHaveLength(1);
  });

  test("a source opened for the review is snapshotted from its replayed history, not its cached buffer", async () => {
    const { root, socket } = setup();
    act(() => root.stores.handoff.getState().open("src", "h-fresh-00001", { awaitHistory: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(socket.frames().filter((f) => f.type === "handoff_prepare")).toHaveLength(0);
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
          { role: "user", content: "Then?", toolCalls: [] },
          { role: "assistant", content: "Scylla.", toolCalls: [] },
        ],
      }),
    );
    // As the host's resume does: history, then the session's status.
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(
      socket
        .frames()
        .filter((f) => f.type === "handoff_prepare")
        .map((f) => f.turns),
    ).toEqual([2]);
  });
});

describe("the destination's handoff card", () => {
  test("links back to its source and says what the chat knows", () => {
    const root = createBrainUiRoot({ storage: null, storagePrefix: "handoff-card" });
    roots.push(root);
    root.stores.chat.getState().setActiveSession("dst");
    root.stores.handoff
      .getState()
      .addLink(
        "src",
        { sessionId: "dst", title: null },
        { sessionId: "src", title: "Ithaca return", backendId: "claude" },
      );
    render(
      <BrainUiProvider root={root}>
        <HandoffCard content={"Odysseus is sailing home.\n\nReferences:\n- plans/ithaca.md"} />
      </BrainUiProvider>,
    );
    expect(screen.q.getByRole("button", { name: "Open source chat: Ithaca return" })).toBeTruthy();
    expect(screen.q.getByText("This chat only knows what is in this card.")).toBeTruthy();
    expect(screen.q.getByRole("list", { name: "References" }).textContent).toContain(
      "plans/ithaca.md",
    );
  });
});

describe("carrying the source's attachments (#5708)", () => {
  const file = (
    fileId: string,
    name: string,
    kind: string,
    reader: string,
    bytes = 18_000,
  ): NonNullable<ChatMessage["attachmentFiles"]>[number] =>
    ({
      fileId,
      name,
      path: `.brain-ui/attachments/${fileId}/${name}`,
      mediaType: "application/octet-stream",
      bytes,
      sha256: "a".repeat(64),
      kind,
      reader,
    }) as NonNullable<ChatMessage["attachmentFiles"]>[number];
  const voyage = file(
    "11111111-1111-4111-8111-111111111111",
    "ithaca-voyage.docx",
    "archive",
    "none",
  );
  const permit = file("22222222-2222-4222-8222-222222222222", "aeolus-permit.pdf", "pdf", "pdf");
  // A kind and reader this client does not know yet, as a later host might report them.
  const chart = file(
    "33333333-3333-4333-8333-333333333333",
    "star-chart.xyz",
    "spreadsheet",
    "xlsx",
  );
  const scratch = file("44444444-4444-4444-8444-444444444444", "scratch-notes.txt", "text", "text");

  /**
   * A host that carries attachments says so, then replays the source through
   * the real frame parser: a kind and reader this client does not know arrive
   * unchanged.
   */
  function withAttachments(socket: FakeSocket, capable = true, more: AttachmentFile[] = []) {
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: capable ? { handoffAttachments: true } : {},
      }),
    );
    const entry = (role: "user" | "assistant", content: string, files?: unknown[]) => ({
      role,
      content,
      toolCalls: [],
      ...(files ? { attachmentFiles: files } : {}),
    });
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          entry("user", "Plan the return to Ithaca.", [voyage, permit]),
          // An assistant output naming a file is never offered.
          entry("assistant", "Here is a draft route.", [scratch]),
          // The same original sent again is listed once.
          entry("user", "And the star chart.", [chart, voyage, ...more]),
          entry("assistant", "Noted."),
        ],
      }),
    );
    // As the host's resume does: history, then the session's status.
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
  }
  const boxes = () => screen.q.getAllByRole("checkbox");

  test("lists only the user's attachments, all checked, and sends the checked ones by id alone", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket);
    open(root);
    await flush();
    const group = screen.q.getByRole("group", { name: "Attached files" });
    expect(
      within(group)
        .getAllByRole("checkbox")
        .map((box) => box.textContent),
    ).toEqual([
      "ithaca-voyage.docxArchive · 18 KB",
      "aeolus-permit.pdfPDF · 18 KB",
      "star-chart.xyzFile · 18 KB",
    ]);
    expect(boxes().every((box) => box.getAttribute("aria-checked") === "true")).toBe(true);
    expect(screen.q.queryByText(/scratch-notes/)).toBeNull();

    fireEvent.click(within(group).getByRole("checkbox", { name: /aeolus-permit\.pdf/ }));
    expect(screen.q.getByText("aeolus-permit.pdf · unchecked")).toBeTruthy();
    fireEvent.click(start());
    const sent = socket.frames().find((f) => f.type === "chat_message")!;
    expect(sent.handoff.attachmentRefs).toEqual([
      { kind: "attachment", fileId: voyage.fileId },
      { kind: "attachment", fileId: chart.fileId },
    ]);
    expect(sent.attachmentRefs).toBeUndefined();
    expect(sent.attachments).toBeUndefined();
    // What the destination's first bubble draws keeps the host's values, unknown ones included.
    expect(root.stores.handoff.getState().pendingSend!.attachmentFiles).toEqual([voyage, chart]);
  });

  test("a photo set is one entry with its size, and unchecking it leaves out the whole set (#6586)", async () => {
    const { root, socket } = setup({ summarize: false });
    // More than the 25 MB that `AttachmentFile.bytes` can say.
    withAttachments(socket, true, [photoSetFile(200, 148_000_000)]);
    open(root);
    await flush();
    const entry = screen.q.getByRole("checkbox", { name: /200 photos/ });
    expect(entry.textContent).toBe("200 photosPhoto set · 141.1 MB");
    expect(boxes()).toHaveLength(4);
    fireEvent.click(entry);
    expect(screen.q.getByText("200 photos · unchecked")).toBeTruthy();
    fireEvent.click(start());
    const sent = socket.frames().find((f) => f.type === "chat_message")!;
    expect(sent.handoff.attachmentRefs.map((ref: { fileId: string }) => ref.fileId)).toEqual([
      voyage.fileId,
      permit.fileId,
      chart.fileId,
    ]);
    expect(JSON.stringify(sent)).not.toContain(SET_ID);
  });

  test("nothing is carried once every attachment is unchecked, and a chat without any lists none", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket);
    open(root);
    await flush();
    for (const box of boxes()) fireEvent.click(box);
    fireEvent.click(start());
    const sent = socket.frames().find((f) => f.type === "chat_message")!;
    expect(sent.handoff.attachmentRefs).toBeUndefined();
    cleanup();
    const plain = setup({ summarize: false });
    open(plain.root, "h-ithaca-0002");
    await flush();
    expect(screen.q.queryByRole("group", { name: "Attached files" })).toBeNull();
  });

  test("a host that does not say it carries attachments is offered none, and sent none", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket, false);
    open(root);
    await flush();
    expect(screen.q.queryByRole("group", { name: "Attached files" })).toBeNull();
    fireEvent.click(start());
    const sent = socket.frames().find((f) => f.type === "chat_message")!;
    expect(sent.handoff.attachmentRefs).toBeUndefined();
    expect(root.stores.handoff.getState().pendingSend!.attachmentFiles).toBeUndefined();
  });

  test("a dropped connection forgets that the host carries attachments until the next hello says so", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket);
    expect(root.stores.handoff.getState().attachmentsSupported).toBe(true);
    act(() => socket.close(1006));
    expect(root.stores.handoff.getState().attachmentsSupported, "CAPABILITY_RESET").toBeNull();
    open(root);
    await flush();
    expect(screen.q.queryByRole("group", { name: "Attached files" })).toBeNull();
  });

  test("a reviewed handoff with attachments can't start until the host's hello says whether it carries them", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket);
    // A reconnect: connected again, its hello not here yet.
    act(() => root.stores.handoff.getState().setAttachmentsSupported(null));
    open(root);
    await flush();
    expect(start().getAttribute("aria-disabled"), "AWAIT_HELLO").toBe("true");
    expect(screen.q.getByText(/waiting for the host/)).toBeTruthy();
    fireEvent.click(start());
    expect(socket.frames().some((f) => f.type === "chat_message")).toBe(false);
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    await flush();
    fireEvent.click(start());
    const sent = socket.frames().find((f) => f.type === "chat_message")!;
    expect(sent.handoff.attachmentRefs).toHaveLength(3);
  });

  test("a source still replaying can't be handed off before its attachments are listed", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    // Opened from Sessions: the source's history has not replayed yet.
    act(() => root.stores.handoff.getState().open("src", "h-replaying-01", { awaitHistory: true }));
    await flush();
    typeInto(textarea(), "Odysseus is sailing home.");
    expect(start().getAttribute("aria-disabled"), "AWAIT_SOURCE").toBe("true");
    expect(screen.q.getByText(/loading this chat/)).toBeTruthy();
    fireEvent.click(start());
    expect(socket.frames().some((f) => f.type === "chat_message")).toBe(false);
  });

  test("a chunked replay that pauses between chunks is listed whole, once the host says it is done", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    act(() => root.stores.handoff.getState().open("src", "h-chunked-0001", { awaitHistory: true }));
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return to Ithaca.", toolCalls: [] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    // The next chunk is slow to arrive.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        append: true,
        messages: [
          {
            role: "user",
            content: "And the star chart.",
            toolCalls: [],
            attachmentFiles: [chart],
          },
          { role: "assistant", content: "Noted.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      screen.q.queryByRole("checkbox", { name: /star-chart\.xyz/ }),
      "WHOLE_REPLAY_LISTED",
    ).toBeTruthy();
    fireEvent.click(start());
    const sent = socket.frames().find((f) => f.type === "chat_message")!;
    expect(sent.handoff.attachmentRefs).toEqual([{ kind: "attachment", fileId: chart.fileId }]);
  });

  test("a review opened while the open chat is still replaying waits for the whole replay", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return to Ithaca.", toolCalls: [] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    // From the open chat's composer: not awaited, but its replay is not whole yet.
    open(root, "h-open-replay-01");
    await flush();
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        append: true,
        messages: [
          { role: "user", content: "And the star chart.", toolCalls: [], attachmentFiles: [chart] },
          { role: "assistant", content: "Noted.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      screen.q.queryByRole("checkbox", { name: /star-chart\.xyz/ }),
      "OPEN_REPLAY_WHOLE",
    ).toBeTruthy();
  });

  test("a live progress status before the awaited replay does not count as the replay", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    act(() =>
      root.stores.handoff.getState().open("src", "h-progress-0001", { awaitHistory: true }),
    );
    act(() => socket.deliver({ type: "status", sessionId: "src", status: "thinking" }));
    await flush();
    typeInto(textarea(), "Odysseus is sailing home.");
    expect(screen.q.queryByText(/loading this chat/), "PROGRESS_NOT_REPLAY").toBeTruthy();
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [], attachmentFiles: [chart] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(screen.q.queryByRole("checkbox", { name: /star-chart\.xyz/ })).toBeTruthy();
  });

  test("a replay that lands after the wait still lists the source's attachments", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    act(() => root.stores.handoff.getState().open("src", "h-late-replay1", { awaitHistory: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5_100));
    });
    expect(screen.q.getByText(/Couldn't load this chat's history/)).toBeTruthy();
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [], attachmentFiles: [chart] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      screen.q.queryByRole("checkbox", { name: /star-chart\.xyz/ }),
      "LATE_REPLAY_LISTED",
    ).toBeTruthy();
  }, 15_000);

  test("a cached chat refreshed after the review opened lists what the refreshed source holds", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    // The cached buffer from setup() has no attachments; the review snapshots it.
    open(root, "h-refreshed-001");
    await flush();
    expect(screen.q.queryByRole("group", { name: "Attached files" })).toBeNull();
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [], attachmentFiles: [chart] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      screen.q.queryByRole("checkbox", { name: /star-chart\.xyz/ }),
      "REFRESHED_SOURCE_LISTED",
    ).toBeTruthy();
  });

  test("Start stays held while a replay is open, even past the history wait", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    act(() => root.stores.handoff.getState().open("src", "h-held-replay1", { awaitHistory: true }));
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [], attachmentFiles: [chart] },
        ],
      }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5_100));
    });
    typeInto(textarea(), "Odysseus is sailing home.");
    expect(start().getAttribute("aria-disabled"), "REPLAY_HOLDS_START").toBe("true");
    fireEvent.click(start());
    expect(socket.frames().some((f) => f.type === "chat_message")).toBe(false);
  }, 15_000);

  test("a replay that lands while the new chat is being started starts no summary", async () => {
    const { root, socket } = setup({ summarize: true });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: false },
      }),
    );
    act(() => root.stores.handoff.getState().open("src", "h-late-start01", { awaitHistory: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5_100));
    });
    typeInto(textarea(), "Odysseus is sailing home.");
    fireEvent.click(start());
    expect(socket.frames().filter((f) => f.type === "chat_message")).toHaveLength(1);
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [{ role: "user", content: "Plan the return.", toolCalls: [] }],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      socket.frames().filter((f) => f.type === "handoff_prepare"),
      "NO_LATE_SUMMARY",
    ).toHaveLength(0);
  }, 15_000);

  test("a source that reads as running for a moment still offers every attachment its user messages sent", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket);
    open(root, "h-running-0001");
    await flush();
    // A reconnect's first frame can mark the source running before its history arrives.
    act(() => root.stores.chat.getState().setRunState("src", "streaming"));
    await flush();
    expect(
      boxes().map((box) => box.textContent?.split(/(Archive|PDF|File) ·/)[0]),
      "RUNNING_ASK_LISTED",
    ).toEqual(["ithaca-voyage.docx", "aeolus-permit.pdf", "star-chart.xyz"]);
    act(() => root.stores.chat.getState().setRunState("src", "idle"));
    fireEvent.click(start());
    const sent = socket.frames().find((f) => f.type === "chat_message")!;
    expect(sent.handoff.attachmentRefs).toHaveLength(3);
  });

  test("an attachment kind named like an inherited property reads as a plain file", async () => {
    const { root, socket } = setup({ summarize: false });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    const odd = file("55555555-5555-4555-8555-555555555555", "ship-log.bin", "constructor", "none");
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "The log.", toolCalls: [], attachmentFiles: [odd] },
          { role: "assistant", content: "Read.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    open(root, "h-odd-kind-0001");
    await flush();
    expect(
      screen.q.getByRole("checkbox", { name: /ship-log\.bin/ }).textContent,
      "INHERITED_KIND_PLAIN",
    ).toBe("ship-log.binFile · 18 KB");
  });

  test("a replay that lands after the owner started writing starts no summary (R1)", async () => {
    const { root, socket } = setup();
    act(() => root.stores.handoff.getState().open("src", "h-typed-late01", { awaitHistory: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5_100));
    });
    typeInto(textarea(), "Odysseus is sailing home.");
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      socket.frames().filter((f) => f.type === "handoff_prepare"),
      "TYPED_NO_SUMMARY",
    ).toHaveLength(0);
    expect(textarea().value).toBe("Odysseus is sailing home.");
  }, 15_000);

  test("typing before the history wait ends also keeps a later replay from starting a summary (R1)", async () => {
    const { root, socket } = setup();
    act(() => root.stores.handoff.getState().open("src", "h-typed-early1", { awaitHistory: true }));
    await flush();
    typeInto(textarea(), "Odysseus is sailing home.");
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      socket.frames().filter((f) => f.type === "handoff_prepare"),
      "TYPED_EARLY_NO_SUMMARY",
    ).toHaveLength(0);
  });

  test("a replay that lands after a refused send is listed, and Try again carries it", async () => {
    const { root, socket } = setup();
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { handoffAttachments: true },
      }),
    );
    act(() =>
      root.stores.handoff.getState().open("src", "h-refused-late1", { awaitHistory: true }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5_100));
    });
    typeInto(textarea(), "Odysseus is sailing home.");
    fireEvent.click(start());
    const first = socket.frames().find((f) => f.type === "chat_message")!;
    act(() =>
      socket.deliver({
        type: "error",
        code: "HANDOFF_REJECTED",
        message: "Choose an available profile.",
        requestId: first.requestId,
      }),
    );
    act(() =>
      socket.deliver({
        type: "session_history",
        sessionId: "src",
        messages: [
          { role: "user", content: "Plan the return.", toolCalls: [], attachmentFiles: [chart] },
          { role: "assistant", content: "Sirens first.", toolCalls: [] },
        ],
      }),
    );
    act(() =>
      socket.deliver({
        type: "status",
        sessionId: "src",
        status: "idle",
        detail: "Session loaded",
      }),
    );
    await flush();
    expect(
      screen.q.queryByRole("checkbox", { name: /star-chart\.xyz/ }),
      "REFUSED_TAKES_REPLAY",
    ).toBeTruthy();
    fireEvent.click(screen.q.getByRole("button", { name: "Try again" }));
    const again = socket.frames().filter((f) => f.type === "chat_message")[1]!;
    expect(again.handoff.attachmentRefs).toEqual([{ kind: "attachment", fileId: chart.fileId }]);
    expect(socket.frames().filter((f) => f.type === "handoff_prepare")).toHaveLength(0);
  }, 15_000);

  test("the destination's handoff card holds the carried files and says the chat knows them too", () => {
    const { root } = setup({ summarize: false });
    void root;
    render(
      <BrainUiProvider root={root}>
        <HandoffCard content="Odysseus is sailing home." files={<span>ithaca-voyage.docx</span>} />
      </BrainUiProvider>,
    );
    const card = screen.q.getAllByRole("region", { name: "Handoff" }).at(-1)!;
    expect(within(card).getByText("ithaca-voyage.docx")).toBeTruthy();
    expect(
      within(card).getByText(
        "This chat only knows what is in this card and the files attached to it.",
      ),
      "CARD_NAMES_FILES",
    ).toBeTruthy();
  });

  test("a destination an earlier send created is not drawn with the files of a later one", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket);
    open(root);
    await flush();
    fireEvent.click(start());
    const first = socket.frames().find((f) => f.type === "chat_message")!;
    // No acknowledgement: the reader goes back, unchecks a file and sends again under the same key.
    act(() => root.stores.handoff.getState().setPhase({ kind: "uncertain" }));
    fireEvent.click(screen.q.getByRole("button", { name: "Back to edit" }));
    fireEvent.click(screen.q.getByRole("checkbox", { name: /aeolus-permit\.pdf/ }));
    fireEvent.click(start());
    const second = socket.frames().filter((f) => f.type === "chat_message")[1]!;
    expect(second.requestId).not.toBe(first.requestId);
    // The first send's destination announces itself late.
    act(() =>
      socket.deliver({
        type: "session_info",
        sessionId: "dest-1",
        isNew: true,
        draftId: first.draftId,
        requestId: first.requestId,
      }),
    );
    await flush();
    expect(
      root.stores.chat.getState().buffers["dest-1"]?.messages ?? [],
      "LATE_SEND_NOT_DRAWN",
    ).toEqual([]);
  });

  test("the host's refusal of a carried file shows on the sheet, and the review is kept", async () => {
    const { root, socket } = setup({ summarize: false });
    withAttachments(socket);
    open(root);
    await flush();
    fireEvent.click(start());
    const first = socket.frames().find((f) => f.type === "chat_message")!;
    act(() =>
      socket.deliver({
        type: "error",
        code: "HANDOFF_REJECTED",
        message: "ithaca-voyage.docx is no longer stored. Uncheck it and try again.",
        requestId: first.requestId,
      }),
    );
    expect(
      screen.q.getByText(
        "Couldn't start the new chat: ithaca-voyage.docx is no longer stored. Uncheck it and try again. Your handoff is kept.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.q.getByRole("button", { name: "Back to edit" }));
    fireEvent.click(screen.q.getByRole("checkbox", { name: /ithaca-voyage\.docx/ }));
    fireEvent.click(start());
    const again = socket.frames().filter((f) => f.type === "chat_message")[1]!;
    expect(again.handoff.handoffId).toBe(first.handoff.handoffId);
    expect(again.handoff.attachmentRefs).toEqual([
      { kind: "attachment", fileId: permit.fileId },
      { kind: "attachment", fileId: chart.fileId },
    ]);
  });
});

describe("retry on another profile (#5692)", () => {
  const LIMIT = {
    errorClass: "rate_limit",
    status: 429,
    message: "You've hit your weekly limit",
    // A weekly reset days away.
    resetsAt: Date.now() + 6 * 24 * 3600_000,
  } as const;

  /**
   * A chat whose last message failed on the weekly limit on `claude`, with the host retaining it. With `earlier`,
   * an answered exchange comes first, so the failed message is not the chat's first.
   */
  function failedChat(
    opts: {
      earlier?: boolean;
      others?: boolean;
      supported?: boolean;
      askImages?: number;
      askTracks?: boolean;
      /** The chat is as the host replays it after a reload, with this as the failed message. */
      replayed?: SessionHistoryMessage;
      /** The request the failure names, and the one the row before it was sent as. */
      requestIds?: { failure?: string; ask: string };
      /** The failure arrived live in this tab. */
      live?: boolean;
      /** The host's text for the request, when the row before it merged an earlier message. */
      retryText?: string;
      /** The failed message is a handoff's first message: a reviewed one, or a Retry-on's at this offset. */
      askHandoff?: { retriedOffset?: number };
      /** The profile this chat's own session_info named; null leaves it unknown. Default `claude`. */
      profile?: string | null;
    } = {},
  ) {
    const { root, socket } = setup();
    act(() => {
      root.stores.provider.setState({
        available: [
          { id: "claude", label: "Claude Opus", backendId: "claude" },
          ...(opts.others === false
            ? []
            : [
                { id: "sonnet-team", label: "Claude Sonnet (team)", backendId: "claude" },
                { id: "codex", label: "Codex", backendId: "pi", billingMode: "api" as const },
              ]),
        ],
        unavailable:
          opts.others === false
            ? []
            : [{ id: "gemma", label: "Gemma", backendId: "pi", reason: "needs-credentials" }],
      });
    });
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: opts.supported === false ? {} : { [HANDOFF_RETRY_CAPABILITY]: true },
      }),
    );
    const ask: ChatMessage = {
      ...message("user", "Draft a pre-call brief from this council transcript."),
      ...(opts.askImages ? { attachmentCount: opts.askImages } : {}),
      ...(opts.requestIds ? { requestId: opts.requestIds.ask } : {}),
      ...(opts.askHandoff
        ? {
            source: "handoff" as const,
            ...(opts.askHandoff.retriedOffset !== undefined
              ? { retried: { offset: opts.askHandoff.retriedOffset } }
              : {}),
          }
        : {}),
      ...(opts.askTracks
        ? {
            files: [
              {
                path: "tracks/ithaca-approach.gpx",
                name: "ithaca-approach.gpx",
                bytes: 2048,
                detected: "gpx",
                summary: { points: 120 },
              } as unknown as NonNullable<ChatMessage["files"]>[number],
            ],
          }
        : {}),
    };
    const failure = {
      failure: LIMIT,
      retryOfTurnId: "turn-failed",
      retrySentAt: Date.parse("2026-07-12T09:14:00Z"),
    };
    let failed: ChatMessage = {
      ...message("assistant", ""),
      ...failure,
      ...(opts.requestIds?.failure ? { requestId: opts.requestIds.failure } : {}),
      ...(opts.live ? { failureLive: true } : {}),
      ...(opts.retryText ? { retryText: opts.retryText } : {}),
    };
    act(() =>
      root.stores.chat
        .getState()
        .setMessages("src", [
          ...(opts.earlier
            ? [
                message("user", "Who called the council? See plans/council.md."),
                message("assistant", "Telemachus called it."),
              ]
            : []),
          ask,
          failed,
        ]),
    );
    if (opts.replayed) {
      const answer = (content: string) => ({ role: "assistant" as const, content, toolCalls: [] });
      const messages = [
        ...(opts.earlier ? [recorded([], 0), answer("Telemachus called it.")] : []),
        opts.replayed,
        { ...answer(""), ...failure },
      ];
      act(() => socket.deliver({ type: "session_history", sessionId: "src", messages }));
      failed = root.stores.chat.getState().buffers.src!.messages.at(-1)!;
    }
    if (opts.profile !== null)
      act(() => root.stores.chat.getState().setSessionProfile("src", opts.profile ?? "claude"));
    render(
      <BrainUiProvider root={root}>
        <TurnError message={failed} latest />
      </BrainUiProvider>,
    );
    return { root, socket, failed };
  }
  const actionLabels = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        '[data-turn-failure] [data-kit-turn-error-actions] [role="button"]',
      ),
    ]
      // A countdown moves between renders: only its shape is compared.
      .map((button) =>
        button.textContent
          ?.trim()
          .replace(/ in \d+s$/, " in Ns")
          .replace(/ resets .+$/, " resets later"),
      );

  test("offers every other runnable profile, another backend's first, and never an unavailable one", () => {
    failedChat();
    const labels = actionLabels();
    expect(labels.filter((label) => label?.startsWith("Retry on"))).toEqual([
      "Retry on Codex",
      "Retry on Claude Sonnet (team)",
    ]);
    expect(labels.some((label) => label?.includes("Gemma"))).toBe(false);
    expect(labels.some((label) => label?.includes("Claude Opus"))).toBe(false);
  });

  test("the profile that failed is the chat's own, never another chat's pin left behind", () => {
    // Another chat's pin is still in the picker: this chat's own profile decides.
    const { root } = failedChat();
    act(() => root.stores.provider.setState({ pinnedId: "sonnet-team" }));
    expect(actionLabels().filter((label) => label?.startsWith("Retry on"))).toEqual([
      "Retry on Codex",
      "Retry on Claude Sonnet (team)",
    ]);
    cleanup();
    // Before this chat's own profile is known, nothing on its backend is offered: never the one that failed.
    const unknown = failedChat({ profile: null });
    act(() => unknown.root.stores.provider.setState({ pinnedId: "codex" }));
    expect(actionLabels().filter((label) => label?.startsWith("Retry on"))).toEqual([
      "Retry on Codex",
    ]);
  });

  test("with no other runnable profile, or a host that can't, the card is as it was", () => {
    failedChat({ others: false });
    const without = actionLabels();
    cleanup();
    failedChat({ supported: false });
    expect(actionLabels()).toEqual(without);
    expect(without.some((label) => label?.startsWith("Retry on"))).toBe(false);
    expect(without).toHaveLength(2);
    expect(without[0]).toBe("Retry · resets later");
    expect(without[1]).toBe("Copy details");
  });

  test("a chat's first message goes in one click, by reference, with no review and no summary", async () => {
    const { root, socket } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sent = socket.frames().filter((f) => f.type === "chat_message");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      text: "",
      providerId: "codex",
      source: "handoff",
      handoff: { sourceSessionId: "src", references: [], retryOfTurnId: "turn-failed" },
    });
    expect(sent[0]!.handoff.attachmentRefs).toBeUndefined();
    expect(socket.frames().some((f) => f.type === "handoff_prepare")).toBe(false);
    expect(screen.q.queryByRole("dialog")).toBeNull();
    // The answer is lost: the card says so, and the same click asks again under the same key.
    act(() => root.stores.handoff.getState().setPhase({ kind: "uncertain" }));
    await flush();
    expect(screen.q.getByText(/Didn't hear back about the new chat/)).toBeTruthy();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const again = socket.frames().filter((f) => f.type === "chat_message");
    expect(again).toHaveLength(2);
    expect(again[1]!.handoff.handoffId).toBe(sent[0]!.handoff.handoffId);
    // The host answers with the chat it already made: it opens, linked back to the source.
    act(() =>
      socket.deliver({
        type: "handoff_receipt",
        handoffId: sent[0]!.handoff.handoffId,
        state: "created",
        sessionId: "dst",
      }),
    );
    await flush();
    expect(root.stores.chat.getState().activeSessionId).toBe("dst");
    expect(root.stores.handoff.getState().from.dst?.sessionId).toBe("src");
    expect(root.stores.handoff.getState().sheet).toBeNull();
  });

  test("an unanswered one-click retry can still be checked after a replay drops the failure's handle", async () => {
    const { root, socket, failed } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sent = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    act(() => root.stores.handoff.getState().setPhase({ kind: "uncertain" }));
    await flush();
    // The host consumed the request for that very Retry-on: the replayed failure has no Retry handle any more.
    cleanup();
    // The replay proves which turn the answer ended (#964): the failed one, whose handle is gone.
    const { retryOfTurnId: _gone, retrySentAt: _sent, ...rest } = failed;
    const replayed: ChatMessage = { ...rest, turnId: "turn-failed" };
    render(
      <BrainUiProvider root={root}>
        <Page />
        <TurnError message={replayed} latest />
      </BrainUiProvider>,
    );
    expect(screen.q.queryByRole("button", { name: "Retry on Codex" })).toBeNull();
    expect(screen.q.getByText(/Didn't hear back about the new chat/)).toBeTruthy();
    fireEvent.click(screen.q.getByRole("button", { name: "Check the new chat on Codex" }));
    await flush();
    // Checking only asks about the key: nothing is sent again, so nothing can start a second turn.
    expect(socket.frames().filter((f) => f.type === "chat_message")).toHaveLength(1);
    expect(socket.frames().filter((f) => f.type === "handoff_status")).toEqual([
      { type: "handoff_status", handoffId: sent.handoff.handoffId },
    ]);
    act(() =>
      socket.deliver({
        type: "handoff_receipt",
        handoffId: sent.handoff.handoffId,
        state: "created",
        sessionId: "dst",
      }),
    );
    await flush();
    expect(root.stores.chat.getState().activeSessionId).toBe("dst");
  });

  test("a chained one-click retry keeps a handoff's first message as it was: a card stays a card", async () => {
    // A reviewed handoff's offset is its whole text: a card, with its send time; a Retry-on's keeps its own.
    for (const [askHandoff, retried] of [
      [{}, { offset: "Draft a pre-call brief from this council transcript.".length }],
      [{ retriedOffset: 0 }, { offset: 0 }],
    ] as const) {
      const { root, socket } = failedChat({ askHandoff });
      fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
      await flush();
      const sent = socket.frames().filter((f) => f.type === "chat_message")[0]!;
      act(() =>
        socket.deliver({
          type: "session_info",
          sessionId: "dst",
          isNew: true,
          draftId: sent.draftId,
          requestId: sent.requestId,
        }),
      );
      await flush();
      const first = root.stores.chat.getState().buffers.dst!.messages[0]!;
      expect(first.source).toBe("handoff");
      expect(first.retried === undefined ? undefined : { offset: first.retried.offset }).toEqual(
        retried,
      );
      cleanup();
    }
  });

  test("the new chat's live first message is the retried one, with its images and send time", async () => {
    const { root, socket, failed } = failedChat({ askImages: 2 });
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sent = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    act(() =>
      socket.deliver({
        type: "session_info",
        sessionId: "dst",
        isNew: true,
        draftId: sent.draftId,
        requestId: sent.requestId,
      }),
    );
    await flush();
    const first = root.stores.chat.getState().buffers.dst!.messages[0]!;
    expect(first).toMatchObject({
      role: "user",
      content: "Draft a pre-call brief from this council transcript.",
      retried: { offset: 0, sentAt: failed.retrySentAt },
      attachmentCount: 2,
    });
  });

  test("a retried photo set is named by its photos and stays one attachment, its contact sheets not counted as images (#6586)", async () => {
    const set = photoSetFile(37);
    failedChat({ earlier: true, replayed: recorded([set], 2) });
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sentWithIt = () => screen.q.getByRole("list", { name: "Sent with it" });
    expect(sentWithIt().textContent).toBe("37 photos");
    cleanup();
    // The set took all four pictures of this message, so the image went without one (#6584).
    failedChat({ earlier: true, replayed: recorded([permitImage, set], 4) });
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    expect(sentWithIt().parentElement!.textContent).toMatch(/2 attached files · sent as it was$/);
    cleanup();
    // Two contact sheets and one image of the user's own were in the message.
    const replayed = recorded([permitImage, set], 2, 1);
    const { root, socket } = failedChat({ replayed });
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sent = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    act(() =>
      socket.deliver({
        type: "session_info",
        sessionId: "dst",
        isNew: true,
        draftId: sent.draftId,
        requestId: sent.requestId,
      }),
    );
    await flush();
    const first = root.stores.chat.getState().buffers.dst!.messages[0]!;
    expect(first.attachmentFiles).toEqual(replayed.attachmentFiles);
    expect(first.attachmentCount).toBe(1);
  });

  test("a failure whose own request row this tab never saw offers no Retry-on, never an earlier message", () => {
    failedChat({ requestIds: { failure: "req-other-tab", ask: "req-earlier" } });
    expect(actionLabels().some((label) => label?.startsWith("Retry on"))).toBe(false);
    cleanup();
    // Live in this tab without a request id: the row before it is not proven to be its request.
    failedChat({ live: true, requestIds: { ask: "req-earlier" } });
    expect(actionLabels().some((label) => label?.startsWith("Retry on"))).toBe(false);
    cleanup();
    failedChat({ live: true, requestIds: { failure: "req-same", ask: "req-same" } });
    expect(actionLabels()).toContain("Retry on Codex");
  });

  test("an old Retry-on's outcome never shows on a later failure of the same chat", async () => {
    const { root } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    act(() => root.stores.handoff.getState().setPhase({ kind: "uncertain" }));
    await flush();
    cleanup();
    // A later turn of the same chat failed in a way no Retry handle covers.
    const later: ChatMessage = {
      ...message("assistant", ""),
      failure: { errorClass: "invalid_request", status: 400, message: "Bad request" },
      turnId: "turn-later",
    };
    render(
      <BrainUiProvider root={root}>
        <Page />
        <TurnError message={later} latest />
      </BrainUiProvider>,
    );
    expect(screen.q.queryByText(/Didn't hear back about the new chat/)).toBeNull();
    expect(screen.q.queryByRole("button", { name: /Check the new chat/ })).toBeNull();
  });

  test("a late refusal after the one-click send closed still never lands in the source chat", async () => {
    const { root, socket } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sent = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    // No answer in time: the send closed as uncertain, and its pending send is gone.
    act(() => root.stores.handoff.getState().setPhase({ kind: "uncertain" }));
    await flush();
    expect(root.stores.handoff.getState().pendingSend).toBeNull();
    act(() =>
      socket.deliver({
        type: "error",
        code: "BUDGET_EXCEEDED",
        requestId: sent.requestId,
        turnId: "turn-destination",
        message: "The daily budget is spent.",
        failure: { errorClass: "budget_exceeded", budgetScope: "day", message: "spent" },
      }),
    );
    await flush();
    expect(root.stores.chat.getState().buffers.src!.messages.at(-1)).toMatchObject({
      failure: LIMIT,
      retryOfTurnId: "turn-failed",
    });
  });

  test("a refusal of the new chat before it exists never lands in the source chat as a turn", async () => {
    const { root, socket } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sent = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    const before = root.stores.chat.getState().buffers.src!.messages.length;
    act(() =>
      socket.deliver({
        type: "error",
        code: "BUDGET_EXCEEDED",
        requestId: sent.requestId,
        turnId: "turn-destination",
        message: "The daily budget is spent.",
        failure: { errorClass: "budget_exceeded", budgetScope: "day", message: "spent" },
      }),
    );
    await flush();
    const messages = root.stores.chat.getState().buffers.src!.messages;
    expect(messages).toHaveLength(before);
    // The source's failure keeps its own class and its Retry handle: the refusal was the new chat's.
    expect(messages.at(-1)).toMatchObject({ failure: LIMIT, retryOfTurnId: "turn-failed" });
  });

  test("a one-click retry answered while its chat was away is never sent again on return", async () => {
    const { root, socket } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const sent = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    // The chat is left; the host refuses meanwhile; the chat comes back.
    cleanup();
    act(() =>
      socket.deliver({
        type: "error",
        code: "HANDOFF_REJECTED",
        requestId: sent.requestId,
        message: "The chosen profile is no longer available. Choose another one.",
      }),
    );
    render(
      <BrainUiProvider root={root}>
        <Page />
      </BrainUiProvider>,
    );
    await flush();
    expect(socket.frames().filter((f) => f.type === "chat_message")).toHaveLength(1);
    expect(root.stores.handoff.getState().retryOutcomes.src).toMatchObject({ kind: "refused" });
    expect(root.stores.handoff.getState().sheet).toBeNull();
  });

  test("a long message this chat shows shortened is counted whole, and said to be sent in full", () => {
    expect(retryLength("Telemachus spoke.")).toBe("17 characters");
    expect(retryLength(`${"a".repeat(1000)}\n…[149000 chars elided]`)).toBe(
      "150,000 characters, shortened here and sent in full",
    );
  });

  test("a merged row's review shows only the request the host holds below a draft of the rest", async () => {
    failedChat({ retryText: "from this council transcript." });
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    expect(screen.q.getByRole("dialog", { name: "Retry on another profile" })).toBeTruthy();
    expect(document.querySelector("[data-retried-message] .whitespace-pre-wrap")!.textContent).toBe(
      "from this council transcript.",
    );
    expect(textarea().value).toContain("Draft a pre-call brief");
    expect(textarea().value).not.toContain("council transcript");
  });

  test("a refusal on one profile leaves another profile's one-click retry as it was", async () => {
    const { socket } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const first = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    act(() =>
      socket.deliver({
        type: "error",
        code: "HANDOFF_REJECTED",
        requestId: first.requestId,
        message: "pi can't take this message's images. Choose another profile.",
      }),
    );
    await flush();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Claude Sonnet (team)" }));
    await flush();
    expect(screen.q.queryByRole("dialog")).toBeNull();
    const second = socket.frames().filter((f) => f.type === "chat_message")[1]!;
    expect(second).toMatchObject({ text: "", providerId: "sonnet-team" });
  });

  test("an outcome belongs to its own chat: a Retry-on elsewhere never clears it", () => {
    const { root } = failedChat();
    const outcome = (sourceSessionId: string) => ({
      failedTurnId: `turn-${sourceSessionId}`,
      providerId: "codex",
      kind: "uncertain" as const,
      sourceSessionId,
      handoffId: `h-${sourceSessionId}-0001`,
      retry: {
        failedTurnId: `turn-${sourceSessionId}`,
        providerId: "codex",
        verbatim: true,
        text: "x",
      },
    });
    act(() => root.stores.handoff.getState().setRetryOutcome("src", outcome("src")));
    act(() => root.stores.handoff.getState().setRetryOutcome("other", null));
    act(() => root.stores.handoff.getState().setRetryOutcome("other", outcome("other")));
    expect(root.stores.handoff.getState().retryOutcomes.src).toMatchObject({
      sourceSessionId: "src",
    });
  });

  test("a passing refusal leaves the next click a one-click retry of the first message", async () => {
    const { socket } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const first = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    act(() =>
      socket.deliver({
        type: "error",
        code: "HANDOFF_REJECTED",
        requestId: first.requestId,
        message: "The server is shutting down. Try again once it is back.",
      }),
    );
    await flush();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    expect(screen.q.queryByRole("dialog")).toBeNull();
    const second = socket.frames().filter((f) => f.type === "chat_message")[1]!;
    expect(second).toMatchObject({ text: "", providerId: "codex" });
  });

  test("the host's 'not the first' refusal makes the next click open the review", async () => {
    const { socket } = failedChat();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    const first = socket.frames().filter((f) => f.type === "chat_message")[0]!;
    act(() =>
      socket.deliver({
        type: "error",
        code: "HANDOFF_REJECTED",
        requestId: first.requestId,
        message: HANDOFF_RETRY_NOT_FIRST,
      }),
    );
    await flush();
    expect(
      screen.q.getByText(`Couldn't retry on another profile: ${HANDOFF_RETRY_NOT_FIRST}`),
    ).toBeTruthy();
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    // Nothing is sent again blind: the owner reviews, and confirming sends under a new key.
    expect(screen.q.getByRole("dialog", { name: "Retry on another profile" })).toBeTruthy();
    expect(socket.frames().filter((f) => f.type === "chat_message")).toHaveLength(1);
    act(() => textarea().focus());
    typeInto(textarea(), "Asked: who called the council?");
    fireEvent.click(start());
    const second = socket.frames().filter((f) => f.type === "chat_message")[1]!;
    expect(second.handoff.handoffId).not.toBe(first.handoff.handoffId);
    expect(second.text).toBe("Asked: who called the council?");
  });

  test("a later message opens the review with the failed message below a draft that leaves it out", async () => {
    const { root, socket } = failedChat({ earlier: true, askTracks: true });
    fireEvent.click(screen.q.getByRole("button", { name: "Retry on Codex" }));
    await flush();
    expect(screen.q.getByRole("dialog", { name: "Retry on another profile" })).toBeTruthy();
    const select = screen.q.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("codex");
    // Never the profile that refused it: that is Retry.
    expect([...select.options].map((option) => option.value)).not.toContain("claude");
    // What goes with the message is listed, its track included.
    expect(screen.q.getByRole("list", { name: "Sent with it" }).textContent).toContain(
      "tracks/ithaca-approach.gpx",
    );
    const draft = textarea().value;
    expect(draft).toContain("Who called the council?");
    expect(draft).not.toContain("pre-call brief");
    const below = document.querySelector("[data-retried-message]")!;
    expect(below.textContent).toContain("Draft a pre-call brief from this council transcript.");
    // The source backend could summarize, and still nothing runs on it; nothing is sent before the confirm.
    expect(socket.frames().some((f) => f.type === "handoff_prepare")).toBe(false);
    expect(socket.frames().some((f) => f.type === "chat_message")).toBe(false);
    await flush();
    // A reconnect to a host that has not said it retries on another profile: nothing can be started until it does.
    act(() => root.stores.handoff.getState().setRetrySupported(null));
    expect(start().getAttribute("aria-disabled"), "AWAIT_RETRY_HELLO").toBe("true");
    expect(screen.q.getByText(/waiting for the host/)).toBeTruthy();
    act(() => root.stores.handoff.getState().setRetrySupported(true));
    fireEvent.click(start());
    const sent = socket.frames().filter((f) => f.type === "chat_message");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      text: draft,
      providerId: "codex",
      handoff: { retryOfTurnId: "turn-failed", references: ["plans/council.md"] },
    });
  });
});

describe("a retried first message (#5692)", () => {
  function renderMessage(
    content: string,
    retried: { offset: number; sentAt?: number },
    extra: Partial<ChatMessage> = {},
  ) {
    const root = createBrainUiRoot({ storage: null, storagePrefix: "retried-message" });
    roots.push(root);
    root.stores.chat.getState().setActiveSession("dst");
    root.stores.handoff
      .getState()
      .addLink(
        "src",
        { sessionId: "dst", title: null },
        { sessionId: "src", title: "Council of Ithaca", backendId: "claude" },
      );
    render(
      <BrainUiProvider root={root}>
        <MessageBubble
          message={{ ...message("user", content), source: "handoff", retried, ...extra }}
          onToolApproval={() => {}}
          onAskUserSubmit={() => {}}
          onAskUserCancel={() => {}}
          onAskUserListSubmit={() => {}}
        />
      </BrainUiProvider>,
    );
  }

  test("sent verbatim, it is the user's own message with a link back and its send time, not a handoff card", () => {
    const sentAt = Date.parse("2026-07-12T09:14:00Z");
    renderMessage("Draft a pre-call brief from this council transcript.", { offset: 0, sentAt });
    expect(document.querySelector("[data-handoff-card]")).toBeNull();
    expect(screen.q.queryByText(/This chat only knows/)).toBeNull();
    expect(screen.q.getByText("Draft a pre-call brief from this council transcript.")).toBeTruthy();
    expect(
      screen.q.getByRole("button", { name: "Retried from Council of Ithaca on claude: open" }),
    ).toBeTruthy();
    expect(document.querySelector("[data-retried-from]")!.textContent).toContain(
      `sent ${sentAtLabel(sentAt)}`,
    );
  });

  test("its header shows no time of its own: never the retry's or the reload's", () => {
    renderMessage("Who sits on the council?", { offset: 0 });
    expect(document.body.textContent).not.toContain(clockTime(0));
  });

  test("an image-only retried message still shows what it carried", () => {
    renderMessage("", { offset: 0 }, { attachmentCount: 1 });
    expect(screen.q.getByText("1 image")).toBeTruthy();
  });

  test("a resent reviewed handoff stays its card, with where and when it was first sent", () => {
    const sentAt = Date.parse("2026-07-12T09:14:00Z");
    const content = composeHandoffText("Asked: Plan the voyage.", ["plans/ithaca.md"]);
    renderMessage(content, { offset: content.length, sentAt });
    const card = document.querySelector("[data-handoff-card]")!;
    expect(card.textContent).toContain("Asked: Plan the voyage.");
    expect(card.textContent).toContain("This chat only knows what is in this card.");
    expect(document.querySelector("[data-retried-from]")!.textContent).toContain(
      `sent ${sentAtLabel(sentAt)}`,
    );
  });

  test("with no recorded send time it shows none", () => {
    renderMessage("Who sits on the council?", { offset: 0 });
    expect(document.querySelector("[data-retried-from]")!.textContent).not.toContain("sent");
  });

  test("reviewed, the handoff card holds the summary and the retried message follows as the user's", () => {
    const { text, offset } = composeRetriedHandoffText(
      composeHandoffText("Asked: Who called the council?", ["plans/council.md"]),
      "Draft a pre-call brief.",
    );
    renderMessage(text, { offset });
    const card = document.querySelector("[data-handoff-card]")!;
    expect(card.textContent).toContain("Asked: Who called the council?");
    expect(card.textContent).not.toContain("Draft a pre-call brief.");
    expect(card.textContent).not.toContain(HANDOFF_RETRIED_HEADING);
    // The chat knows the message below too: the card never claims it knows only the card.
    expect(card.textContent).toContain(
      "This chat only knows what is in this card and the message below.",
    );
    expect(screen.q.getByText("Draft a pre-call brief.")).toBeTruthy();
  });
});

describe("a request that failed again on Retry (#5692)", () => {
  const LIMIT = { errorClass: "rate_limit", status: 429, message: "You've hit your weekly limit" };
  const failed = (): ChatMessage => ({ ...message("assistant", ""), failure: LIMIT });

  test("is one request: the draft leaves out every failed attempt of it, and it is still the chat's first", () => {
    const messages = [
      message("user", "Summon the council."),
      failed(),
      message("user", "Summon the council."),
      failed(),
    ];
    expect(withoutFailedAsk(messages)).toEqual([]);
    expect(failedAsk(messages, messages[3]!.id)).toMatchObject({ first: true });
    const later = [
      message("user", "Who called the council?"),
      message("assistant", "Telemachus."),
      ...messages,
    ];
    expect(withoutFailedAsk(later).map((m) => m.content)).toEqual([
      "Who called the council?",
      "Telemachus.",
    ]);
    expect(failedAsk(later, later[5]!.id)).toMatchObject({ first: false });
  });

  test("the same words after an answer, or a second image-only request, are not the first", () => {
    const answered = [
      message("user", "Continue"),
      message("assistant", "Done."),
      message("user", "Continue"),
      failed(),
    ];
    expect(failedAsk(answered, answered[3]!.id)).toMatchObject({ first: false });
    const images = [message("user", ""), failed(), message("user", ""), failed()];
    expect(failedAsk(images, images[3]!.id)).toMatchObject({ first: false });
    // A failed attempt that called a tool before its failure is still unanswered, judged per turn.
    const toolThenFail = [
      message("user", "Read the council plan."),
      {
        ...message("assistant", ""),
        toolCalls: [{ id: "read-1", name: "read", input: {} }],
      } as ChatMessage,
      failed(),
      message("user", "Read the council plan."),
      failed(),
    ];
    expect(failedAsk(toolThenFail, toolThenFail[4]!.id)).toMatchObject({ first: true });
  });

  test("a merged row keeps its earlier part in the draft, and the request is what the host holds", () => {
    const messages = [
      message("user", "Who called the council?\n\nDraft a pre-call brief."),
      { ...failed(), retryText: "Draft a pre-call brief." },
    ];
    expect(failedAsk(messages, messages[1]!.id)).toMatchObject({ first: false });
    expect(withoutFailedAsk(messages, "Draft a pre-call brief.").map((m) => m.content)).toEqual([
      "Who called the council?",
    ]);
  });

  test("a resent Retry-on first message reads as the retried one live, as its replay will", async () => {
    const { root, socket } = setup();
    const first: ChatMessage = {
      ...message("user", "Summon the council."),
      source: "handoff",
      retried: { offset: 0, sentAt: 1_000 },
    };
    const failure: ChatMessage = { ...failed(), retryOfTurnId: "turn-dst" };
    act(() => {
      root.stores.chat.getState().setActiveSession("dst");
      root.stores.chat.getState().setMessages("dst", [first, failure]);
    });
    act(() => {
      root.connection.retryTurn("turn-dst");
    });
    const sent = socket
      .frames()
      .filter((f) => f.type === "retry_turn")
      .at(-1)!;
    act(() =>
      socket.deliver({
        type: "retry_receipt",
        sessionId: "dst",
        requestId: sent.requestId,
        state: "accepted",
        text: "Summon the council.",
        source: "handoff",
        retried: { offset: 0, sentAt: 1_000 },
      }),
    );
    await flush();
    const resent = root.stores.chat
      .getState()
      .buffers.dst!.messages.filter((m) => m.role === "user")
      .at(-1)!;
    expect(resent).toMatchObject({
      content: "Summon the council.",
      retried: { offset: 0, sentAt: 1_000 },
    });
  });
});
