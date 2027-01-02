/**
 * A reconnect in the middle of a running turn (#1013). The browser proof is
 * `connection-continuity-runtime.test.ts`; these pin the two rules it found
 * missing, one layer down:
 *
 * - The host greets every new connection with an unscoped `idle`, also while
 *   the session in view is still running beside another one. That greeting
 *   must not end the stream in view. The page reattaches instead, and the
 *   host's scoped answer to that resume decides.
 * - A history replay of a transcript already drawn keeps the messages it
 *   repeats (their ids, so React keeps their nodes, and their times), and a
 *   live answer it continues stays live until the host's status ends it.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { resolveObjectURL } from "node:buffer";
import { INPUT, KINDS, TOOL, type Kind, requestFrame } from "./ask-request-fixtures.js";
import { ASK_DEFERRED_PAYLOAD, askAnswerMessage } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  type ClientMessage,
  type SessionHistoryMessage,
  PROTOCOL_REV,
  PROTOCOL_REV_CLIENT_ECHO,
} from "@schlessera/brain-ui-sdk/protocol";
import { shrinkForReplication, HISTORY_CHUNK_BYTES } from "../../ui-server/src/ws/shrink.js";
import { approvalOutcome } from "../src/components/activity/approval-card.js";
import { replyToToolApproval } from "../src/lib/tool-approval.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { trackerLabel } from "../src/hooks/use-working-sessions.js";
import { permitImage } from "./photo-set-fixtures.js";

class Socket {
  static instances: Socket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.instances.push(this);
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  frames() {
    return this.sent.map((raw) => JSON.parse(raw) as { type: string; sessionId?: string });
  }
}
const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
afterEach(() => {
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    vi.useRealTimers();
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
  }
});

/** A current host speaks first, and holds this client to the turn echo (rev 3+). */
const ECHO_HOST_HELLO = { type: "server_hello", protocolRev: PROTOCOL_REV, capabilities: {} };

const SIRENS = "Setting out: Sail past the Sirens.";
const history = (answer: string) => [
  { role: "user" as const, content: "Hold: Sail past the Sirens", toolCalls: [] },
  { role: "assistant" as const, content: answer, toolCalls: [] },
];

/** Session s1 in view, its turn streaming the opening of an answer. `hello`: the host greets first. */
function running(opening = SIRENS, hello = false) {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  if (hello) socket.deliver(ECHO_HOST_HELLO);
  const chat = root.stores.chat.getState();
  chat.setActiveSession("s1");
  socket.deliver({ type: "session_history", sessionId: "s1", messages: history("").slice(0, 1) });
  root.stores.chat.getState().startAssistantMessage("s1");
  root.stores.chat.getState().appendText("s1", opening);
  return { root, socket };
}
const buffer = (root: BrainUiRoot) => root.stores.chat.getState().buffers.s1!;

/** The socket closes under the page, and the page connects again. `hello`: the host greets first. */
function reconnect(root: BrainUiRoot, socket: Socket, hello = false): Socket {
  socket.drop();
  root.connection.reconnectNow();
  const next = Socket.instances.at(-1)!;
  expect(next, "a new socket").not.toBe(socket);
  next.open();
  if (hello) next.deliver(ECHO_HOST_HELLO);
  return next;
}

/** A cold reattach opens a placeholder before the host's history arrives. */
function emptyResume() {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  root.stores.chat.getState().setActiveSession("s1");
  socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
  return { root, socket };
}

for (const shows of ["network use", "nothing"] as const) {
  test(`a chat without messages that shows ${shows} asks again on a reconnect (#6570)`, () => {
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://ithaca-harbour.example" },
    });
    roots.push(root);
    root.connection.connect();
    const socket = Socket.instances.at(-1)!;
    socket.open();
    root.stores.chat.getState().setActiveSession("s1");
    socket.deliver({ type: "session_history", sessionId: "s1", messages: [] });
    if (shows === "network use")
      socket.deliver({
        type: "network_turns",
        sessionId: "s1",
        turns: [
          { turnId: "turn-1", sites: [{ host: "ithaca.example", session: 2 }], exceptions: [] },
        ],
      });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(buffer(root).messages).toEqual([]);
    // Another device's turn may have used the network meanwhile.
    const asked = reconnect(root, socket, true).frames();
    expect(asked.filter((frame) => frame.type === "session_resume")).toEqual([
      { type: "session_resume", sessionId: "s1" },
    ]);
  });
}

describe("a reconnect while the turn in view runs", () => {
  for (const closure of ["answered", "ended", "revoked"] as const) {
    test(`a late pending frame after history cannot revive an approval closed as ${closure}`, () => {
      const { root, socket } = running();
      root.stores.chat.getState().finishAssistantMessage("s1");
      const request = {
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "wax-turn",
        toolUseId: "wax-closed",
        toolName: "Bash",
        input: { command: "seal --ears crew" },
        kind: "command",
      };
      socket.deliver(request);
      root.stores.chat
        .getState()
        .closeRestoredApprovals("s1", [{ toolUseId: request.toolUseId, closure }]);
      expect(
        buffer(root)
          .messages.flatMap((m) => m.toolCalls)
          .find((t) => t.id === request.toolUseId)?.readOnly,
        "the closed card is populated before reconnect",
      ).toBe(closure);
      const next = reconnect(root, socket);
      next.deliver({ type: "session_history", sessionId: "s1", messages: history("").slice(0, 1) });
      next.deliver(request);
      expect(
        buffer(root)
          .messages.flatMap((m) => m.toolCalls)
          .filter(
            (t) => t.id === request.toolUseId && t.status === "pending_approval" && !t.readOnly,
          ),
        "a late request never restores controls on a closed card",
      ).toHaveLength(0);
      expect(
        next.frames().filter((frame) => ["tool_approval", "tool_denial"].includes(frame.type)),
        "a closed replay sends no decision",
      ).toHaveLength(0);
    });
  }
  test("a restored approval redelivered after user-only history survives the host's running status", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    const request = {
      type: "tool_approval_request",
      sessionId: "s1",
      turnId: "wax-turn",
      toolUseId: "wax-pending",
      toolName: "Bash",
      input: { command: "seal --ears crew" },
      kind: "command",
    };
    socket.deliver(request);
    const pending = () =>
      buffer(root)
        .messages.flatMap((m) => m.toolCalls)
        .filter((t) => t.id === request.toolUseId && t.status === "pending_approval");
    expect(pending(), "the initial restored request is populated").toHaveLength(1);
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history("").slice(0, 1) });
    next.deliver(request);
    expect(pending(), "the host redelivered the original pending request").toHaveLength(1);
    next.deliver({ type: "status", sessionId: "s1", turnId: request.turnId, status: "thinking" });
    expect(pending(), "post-history running status retains the redelivered approval").toHaveLength(
      1,
    );
    expect(pending()[0]!.approvalTurnId).toBe(request.turnId);
    expect(
      next.frames().filter((frame) => ["tool_approval", "tool_denial"].includes(frame.type)),
      "replay never decides",
    ).toHaveLength(0);
  });

  for (const anchor of [false, true])
    test(`recovered tools preserve neighboring text boundaries (${anchor ? "separate" : "coalesced"})`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      if (anchor) {
        chat.startToolCall("s1", "wax-a", "Bash");
        chat.completeToolCall("s1", "wax-a", "Bash", {});
      }
      chat.appendText("s1", " The crew rowed past Scylla.");
      chat.startToolCall("s1", "wax-c", "Bash");
      chat.completeToolCall("s1", "wax-c", "Bash", {});
      chat.appendText("s1", " Rope held. Live oars.");
      const old = buffer(root).messages.at(-1)!;
      const ids = anchor ? ["wax-a", "wax-b", "wax-c"] : ["wax-b", "wax-c"];
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: SIRENS + " The crew rowed past Scylla. Rope held.",
            toolCalls: ids.map((id) => ({ id, name: "Bash", input: {} })),
            parts: [
              { kind: "text", text: SIRENS },
              ...(anchor ? [{ kind: "tool", toolIndex: 0 }] : []),
              { kind: "tool", toolIndex: anchor ? 1 : 0 },
              { kind: "text", text: " The crew rowed past Scylla." },
              { kind: "tool", toolIndex: anchor ? 2 : 1 },
              { kind: "text", text: " Rope held." },
            ],
          },
        ],
      });
      const got = buffer(root).messages.at(-1)!;
      expect(
        got.parts.map((p) => (p.kind === "tool" ? got.toolCalls[p.toolIndex]!.id : p.text)),
        "the recovered tool keeps its surrounding text boundaries",
      ).toEqual([
        SIRENS,
        ...(anchor ? ["wax-a"] : []),
        "wax-b",
        " The crew rowed past Scylla.",
        "wax-c",
        " Rope held. Live oars.",
      ]);
      expect(got.id).toBe(old.id);
    });
  test("a completed complementary replay keeps every already drawn tool", () => {
    const { root, socket } = running();
    const chat = root.stores.chat.getState();
    chat.stampTurn("s1", "turn-1");
    for (const id of ["wax-a", "wax-c"]) {
      chat.startToolCall("s1", id, "Bash");
      chat.completeToolCall("s1", id, "Bash", {});
    }
    chat.finishAssistantMessage("s1");
    const old = buffer(root).messages.at(-1)!;
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          turnId: "turn-1",
          toolCalls: ["wax-a", "wax-b"].map((id) => ({ id, name: "Bash", input: {} })),
        },
      ],
    });
    const got = buffer(root).messages.at(-1)!;
    expect(
      got.parts.filter((p) => p.kind === "tool").map((p) => got.toolCalls[p.toolIndex]!.id),
      "completed recovery retains the already drawn cards",
    ).toEqual(["wax-a", "wax-b", "wax-c"]);
    expect(got.id).toBe(old.id);
    expect(got.isStreaming).toBe(false);
  });

  for (const split of [false, true])
    test(`clipped later progress keeps a short opening and drawn suffix (${split ? "split" : "coalesced"})`, () => {
      const { root, socket } = running("Row on.");
      const chat = root.stores.chat.getState();
      chat.stampTurn("s1", "turn-1");
      if (split) chat.appendThinking("s1", "Hold fast.");
      chat.appendText("s1", "C".repeat(80000));
      const old = buffer(root).messages.at(-1)!;
      const parts = split
        ? [
            { kind: "text", text: "Row on." + "B".repeat(30000) },
            { kind: "thinking", text: "Hold fast." },
            { kind: "text", text: "C".repeat(300000) },
          ]
        : [{ kind: "text", text: "Row on." + "B".repeat(30000) + "C".repeat(300000) }];
      const replay = shrinkForReplication(
        {
          role: "assistant",
          content: "Row on." + "B".repeat(30000) + "C".repeat(300000),
          toolCalls: [],
          parts,
        },
        HISTORY_CHUNK_BYTES,
      );
      expect(replay.parts.at(-1)!.text).toContain("chars elided]");
      if (split) expect(replay.parts[0]!.text).not.toContain("chars elided]");
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], replay],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "later clipped progress retains the drawn answer",
      ).toBe(old.id);
      expect(buffer(root).messages.at(-1)!.content).toContain("C".repeat(80000));
      next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
      next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Landed." });
      expect(buffer(root).messages).toHaveLength(2);
      expect(buffer(root).messages.at(-1)!.content).toEndWith("C".repeat(80000) + " Landed.");
    });
  for (const inHistory of [false, true])
    for (const longer of [false, true])
      test(`a retained approval is revalidated before it can be answered (${inHistory ? "reported" : "omitted"}, ${longer ? "stored" : "live"} base)`, () => {
        const { root, socket } = running();
        socket.deliver({
          type: "tool_approval_request",
          sessionId: "s1",
          turnId: "turn-1",
          toolUseId: "wax-1",
          toolName: "Bash",
          input: { command: "check wax" },
          description: "Check the wax",
        });
        expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("pending_approval");
        const old = buffer(root).messages.at(-1)!;
        const next = reconnect(root, socket);
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [
            history(SIRENS)[0],
            {
              role: "assistant",
              content: SIRENS + (longer ? " Past Scylla." : ""),
              toolCalls: inHistory
                ? [{ id: "wax-1", name: "Bash", input: { command: "check wax" } }]
                : [],
            },
          ],
        });
        const tool = buffer(root).messages.at(-1)!.toolCalls[0]!;
        expect(
          buffer(root)
            .messages.at(-1)!
            .toolCalls.map((t) => t.id),
        ).toEqual(["wax-1"]);
        if (inHistory)
          expect(tool.status, "a reported tool cannot keep stale live approval controls").toBe(
            "complete",
          );
        else {
          expect(tool.status).toBe("pending_approval");
          expect(
            tool.restored,
            "an omitted approval needs recovery evidence before answering",
          ).toBe(true);
          expect(tool.approvalTurnId).toBeUndefined();
        }
        expect(tool.output).toBeUndefined();
        expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
        // A genuinely pending approval is explicitly replayed by the host.
        next.deliver({
          type: "tool_approval_request",
          sessionId: "s1",
          turnId: "turn-1",
          toolUseId: "wax-1",
          toolName: "Bash",
          input: { command: "check wax" },
          description: "Check the wax",
        });
        expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("pending_approval");
        expect(buffer(root).messages.at(-1)!.toolCalls).toHaveLength(1);
      });

  for (const longer of [false, true])
    test(`after reconnect replay omits an approval, answering before host re-announcement is refused and leaves the card pending (${longer ? "history copy kept" : "drawn copy kept"})`, () => {
      const { root, socket } = running();
      socket.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      // Reconnect once and let the host re-announce so the streaming card carries a card-local approvalTurnId before the tested reconnect.
      const mid = reconnect(root, socket);
      mid.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], { role: "assistant", content: SIRENS, toolCalls: [] }],
      });
      mid.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      expect(
        buffer(root).messages.at(-1)!.toolCalls[0]!.approvalTurnId,
        "card carries approvalTurnId before the tested reconnect",
      ).toBe("turn-1");

      const next = reconnect(root, mid);
      next.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV_CLIENT_ECHO,
        capabilities: {},
      });
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          { role: "assistant", content: SIRENS + (longer ? " Past Scylla." : ""), toolCalls: [] },
        ],
      });
      const retained = buffer(root).messages.at(-1)!.toolCalls[0]!;
      expect(retained.restored).toBe(true);
      expect(
        retained.approvalTurnId,
        "mergeLive clears pre-reconnect approvalTurnId until host re-announces",
      ).toBeUndefined();

      const replies = () =>
        next
          .frames()
          .filter((f) => f.type === "tool_approval" || f.type === "tool_denial") as Record<
          string,
          unknown
        >[];
      for (const approved of [true, false]) {
        expect(
          replyToToolApproval(
            root,
            "s1",
            (message) => root.connection.send(message),
            buffer(root).messages.at(-1)!.toolCalls[0]!,
            approved,
          ),
          `transcript ${approved ? "approval" : "denial"} without a known turn is refused`,
        ).toBe(false);
        expect(replies(), "refused transcript reply sends no frame").toEqual([]);
        expect(
          buffer(root).messages.at(-1)!.toolCalls[0]!.status,
          "card stays pending after refused transcript reply",
        ).toBe("pending_approval");

        const { frame } = approvalOutcome(
          buffer(root).messages.at(-1)!.toolCalls[0],
          "wax-1",
          approved,
        );
        expect(frame).not.toBeNull();
        expect(
          root.connection.send(frame!),
          `actions ${approved ? "approval" : "denial"} without a known turn is refused`,
        ).toBe(false);
        expect(replies(), "refused actions reply sends no frame").toEqual([]);
        expect(
          buffer(root).messages.at(-1)!.toolCalls[0]!.status,
          "card stays pending after refused actions reply",
        ).toBe("pending_approval");
      }

      // Once the host announces the pending request again, the card's turn and echo are restored and answering succeeds.
      next.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      expect(
        replyToToolApproval(
          root,
          "s1",
          (message) => root.connection.send(message),
          buffer(root).messages.at(-1)!.toolCalls[0]!,
          true,
        ),
        "reply succeeds after host re-announces",
      ).toBe(true);
      expect(replies()).toEqual([
        { type: "tool_approval", toolUseId: "wax-1", turnId: "turn-1", channel: "card" },
      ]);
      expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("approved");
    });

  for (const mode of ["user-only", "bounded-tools"] as const)
    test(`after reconnect ${mode} replay omits a pending approval, answering before host re-announcement is refused`, () => {
      const { root, socket } = running();
      socket.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      const mid = reconnect(root, socket);
      mid.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], { role: "assistant", content: SIRENS, toolCalls: [] }],
      });
      mid.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "turn-1",
        toolUseId: "wax-1",
        toolName: "Bash",
        input: { command: "check wax" },
        description: "Check the wax",
      });
      expect(buffer(root).messages.at(-1)!.toolCalls[0]!.approvalTurnId).toBe("turn-1");

      const next = reconnect(root, mid);
      next.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV_CLIENT_ECHO,
        capabilities: {},
      });
      if (mode === "user-only") {
        next.deliver({ type: "session_history", sessionId: "s1", messages: [history(SIRENS)[0]] });
      } else {
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [
            history(SIRENS)[0],
            {
              role: "assistant",
              content: `${SIRENS}\n…[1 tool calls elided]`,
              toolCalls: [],
              parts: [
                { kind: "text", text: SIRENS },
                { kind: "text", text: "\n…[1 tool calls elided]" },
              ],
            },
          ],
        });
      }
      const retained = buffer(root).messages.at(-1)!.toolCalls[0]!;
      expect(retained.restored, `${mode} replay marks retained approval restored`).toBe(true);
      expect(
        retained.approvalTurnId,
        `${mode} replay clears pre-reconnect approvalTurnId`,
      ).toBeUndefined();
      expect(
        replyToToolApproval(
          root,
          "s1",
          (message) => root.connection.send(message),
          buffer(root).messages.at(-1)!.toolCalls[0]!,
          true,
        ),
        `${mode} replay refuses reply without a host-confirmed turn`,
      ).toBe(false);
      expect(
        next.frames().filter((f) => f.type === "tool_approval" || f.type === "tool_denial"),
      ).toEqual([]);
      expect(buffer(root).messages.at(-1)!.toolCalls[0]!.status).toBe("pending_approval");
    });

  test("longer but lagging history cannot erase newer drawn text", () => {
    const { root, socket } = running();
    const chat = root.stores.chat.getState();
    chat.stampTurn("s1", "turn-1");
    chat.appendText("s1", " Rope held.");
    const old = buffer(root).messages.at(-1)!;
    const missed = "Wax for the crew. ".repeat(200);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS + missed).map((m) => ({ ...m, turnId: "turn-1" })),
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "a longer snapshot cannot discard newer drawn text",
    ).toBe(old.content);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Landed." });
    expect(buffer(root).messages.at(-1)!.content).toBe(old.content + " Landed.");
    // Once storage catches up, its complete copy fills the missed gap.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS + missed + " Rope held. Landed.").map((m) => ({
        ...m,
        turnId: "turn-1",
      })),
    });
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
    expect(buffer(root).messages.at(-1)!.content).toBe(SIRENS + missed + " Rope held. Landed.");
  });

  for (const proven of [false, true])
    test(`complementary tools retain the answer across another replay (${proven ? "proven" : "legacy"})`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      chat.stampTurn("s1", "turn-1");
      for (const id of ["wax-a", "wax-c"]) {
        chat.startToolCall("s1", id, "Bash");
        chat.completeToolCall("s1", id, "Bash", {});
      }
      chat.appendText("s1", " Live oars.");
      const old = buffer(root).messages.at(-1)!;
      const next = reconnect(root, socket);
      const send = (ids: string[]) =>
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [
            history(SIRENS)[0],
            {
              role: "assistant",
              content: SIRENS,
              toolCalls: ids.map((id) => ({ id, name: "Bash", input: {} })),
              parts: [
                { kind: "text", text: SIRENS },
                ...ids.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
              ],
              ...(proven ? { turnId: "turn-1" } : {}),
            },
          ],
        });
      send(["wax-a", "wax-b"]);
      expect(
        buffer(root).messages.at(-1)!.id,
        "complementary progress retains the drawn answer",
      ).toBe(old.id);
      expect(
        buffer(root)
          .messages.at(-1)!
          .toolCalls.map((t) => t.id),
        "missed tools precede newer live progress",
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      expect(
        buffer(root)
          .messages.at(-1)!
          .parts.filter((p) => p.kind === "tool")
          .map((p) => buffer(root).messages.at(-1)!.toolCalls[p.toolIndex]!.id),
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
      send(["wax-a", "wax-b", "wax-c"]);
      expect(
        buffer(root).messages.at(-1)!.id,
        "the next full replay still keeps the drawn answer",
      ).toBe(old.id);
    });
  for (const proven of [false, true])
    test(`a turn ending before history returns keeps its recovered interior progress (${proven ? "proven" : "legacy"})`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      chat.stampTurn("s1", "turn-1");
      chat.appendText("s1", " Rowing again. Landed.");
      chat.finishAssistantMessage("s1");
      const old = buffer(root).messages.at(-1)!;
      const next = reconnect(root, socket);
      const text = `${SIRENS} Missed tide. Rowing again. Landed.`;
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: text,
            toolCalls: [],
            ...(proven ? { turnId: "turn-1" } : {}),
          },
        ],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "completed interior recovery retains the drawn answer",
      ).toBe(old.id);
      expect(buffer(root).messages.at(-1)!.content).toBe(text);
      expect(buffer(root).isStreaming).toBe(false);
    });

  for (const bounded of [false, true])
    for (const proven of [false, true]) {
      test(`an interior outage gap keeps its answer and stream (${bounded ? "bounded" : "plain"}, ${proven ? "proven" : "legacy"})`, () => {
        const { root, socket } = running();
        const first = bounded ? "Crew rowed. ".repeat(4000) : " Crew rowed. ";
        const late = bounded ? "Rope held. ".repeat(4000) : "Rope held. ";
        const missed = bounded ? "Wax checked. ".repeat(18000) : "Wax checked. ";
        root.stores.chat.getState().stampTurn("s1", "turn-1");
        root.stores.chat.getState().appendText("s1", first + late);
        const old = buffer(root).messages.at(-1)!;
        const input = {
          role: "assistant",
          content: `${SIRENS}${first}${missed}${late}`,
          toolCalls: [],
          parts: [
            { kind: "text", text: SIRENS + first },
            { kind: "text", text: missed },
            { kind: "text", text: late },
          ],
          ...(proven ? { turnId: "turn-1" } : {}),
        };
        const replay = bounded ? shrinkForReplication(input, HISTORY_CHUNK_BYTES) : input;
        if (bounded)
          expect(replay.content, "the real host clipped the gap fixture").toContain(
            "chars elided]",
          );
        const next = reconnect(root, socket);
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [history(SIRENS)[0], replay],
        });
        expect(buffer(root).messages.at(-1)!.id, "an interior gap keeps the original answer").toBe(
          old.id,
        );
        expect(buffer(root).messages.at(-1)!.content).toStartWith(SIRENS + first);
        expect(buffer(root).messages.at(-1)!.content).toEndWith(late);
        expect(buffer(root).messages.at(-1)!.content.split(late)).toHaveLength(2);
        expect(buffer(root).messages.at(-1)!.turnId).toBe(proven ? "turn-1" : undefined);
        next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
        const merged = buffer(root).messages.at(-1)!.content;
        next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Landed." });
        expect(buffer(root).messages).toHaveLength(2);
        expect(buffer(root).messages.at(-1)!.content).toBe(`${merged} Landed.`);
      });
    }
  test("a clipped interior gap in one stored text part retains the drawn answer", () => {
    const { root, socket } = running();
    const first = "A".repeat(20000),
      missed = "B".repeat(200000),
      late = "C".repeat(60000);
    root.stores.chat.getState().appendText("s1", first + late);
    const old = buffer(root).messages.at(-1)!;
    const whole = SIRENS + first + missed + late;
    const replay = shrinkForReplication(
      { role: "assistant", content: whole, toolCalls: [], parts: [{ kind: "text", text: whole }] },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.parts[0]!.text).toContain("chars elided]");
    expect(replay.parts[0]!.text).not.toContain(late);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.id,
      "clipped interior gap retains the answer identity",
    ).toBe(old.id);
    expect(buffer(root).messages.at(-1)!.content).toContain(late);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toEndWith(late + " Landed.");
    next.deliver({ type: "status", sessionId: "s1", status: "idle" });
    const terminal = shrinkForReplication(
      {
        role: "assistant",
        content: whole + " Landed.",
        toolCalls: [],
        parts: [{ kind: "text", text: whole + " Landed." }],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(terminal.parts[0]!.text).toContain("chars elided]");
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], terminal],
    });
    expect(
      buffer(root).messages.at(-1)!.id,
      "terminal bounded replay retains the drawn answer",
    ).toBe(old.id);
    expect(
      buffer(root).messages.at(-1)!.content,
      "terminal bounded replay keeps the already drawn suffix",
    ).toEndWith(late + " Landed.");
    expect(buffer(root).isStreaming).toBe(false);
  });
  for (const longer of [false, true])
    test(`a missed interior tool retains answer identity and chronological tool indices (${longer ? "live" : "stored"} base)`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      for (const id of ["wax-a", "wax-c"]) {
        chat.startToolCall("s1", id, "Bash");
        chat.completeToolCall("s1", id, "Bash", { command: id });
      }
      chat.appendThinking("s1", "Hold fast.");
      if (longer) chat.appendText("s1", " Live oars.");
      const old = buffer(root).messages.at(-1)!;
      expect(
        old.toolCalls.map((t) => t.id),
        "the drawn cards are nonempty and have the interior gap",
      ).toEqual(["wax-a", "wax-c"]);
      const tools = ["wax-a", "wax-b", "wax-c"].map((id) => ({
        id,
        name: "Bash",
        input: { command: id },
      }));
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: SIRENS,
            thinking: "Hold fast.",
            toolCalls: tools,
            parts: [
              { kind: "text", text: SIRENS },
              ...tools.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
              { kind: "thinking", text: "Hold fast." },
            ],
          },
        ],
      });
      const merged = buffer(root).messages.at(-1)!;
      expect(merged.id, "interior tool gap retains the answer identity").toBe(old.id);
      expect(
        merged.parts.filter((p) => p.kind === "tool").map((p) => merged.toolCalls[p.toolIndex]!.id),
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      expect(
        merged.toolCalls.map((t) => t.id),
        "flat tool order agrees with drawn chronological cards",
      ).toEqual(["wax-a", "wax-b", "wax-c"]);
      expect(
        merged.parts.filter((p) => p.kind === "thinking").map((p) => p.text),
        "thinking is drawn once after its retained tool neighbor",
      ).toEqual(["Hold fast."]);
      expect(merged.parts.findIndex((p) => p.kind === "thinking")).toBe(4);
      expect(merged.thinking).toBe("Hold fast.");
      next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          {
            role: "assistant",
            content: SIRENS,
            thinking: "Hold fast.",
            toolCalls: tools,
            parts: [
              { kind: "text", text: SIRENS },
              ...tools.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
              { kind: "thinking", text: "Hold fast." },
            ],
          },
        ],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "a second tool-gap replay retains the drawn answer",
      ).toBe(old.id);
      next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
      expect(buffer(root).messages).toHaveLength(2);
    });
  test("clipped text across a missed thinking block does not duplicate live text", () => {
    const { root, socket } = running();
    const first = "Wax for the crew. ".repeat(5000),
      last = "Rope for me. ".repeat(18000);
    root.stores.chat.getState().appendText("s1", first + last);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${SIRENS}${first}\n\n${last.slice(0, 170000)}`,
        thinking: "Hold fast.",
        toolCalls: [],
        parts: [
          { kind: "text", text: SIRENS + first },
          { kind: "thinking", text: "Hold fast." },
          { kind: "text", text: last.slice(0, 170000) },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(
      replay.parts.filter((p) => p.kind === "text").every((p) => p.text.includes("chars elided]")),
    ).toBe(true);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "thinking boundaries do not duplicate clipped text",
    ).toBe(old.content);
    expect(buffer(root).messages.at(-1)!.parts).toEqual([
      { kind: "text", text: SIRENS + first },
      { kind: "thinking", text: "Hold fast." },
      { kind: "text", text: last },
    ]);
  });
  test("bounded Claude text split across entries keeps a coalesced live answer", () => {
    const { root, socket } = running();
    const first = "Wax for the crew. ".repeat(2500);
    const live = "Rope for me. ".repeat(18000);
    const stored = live.slice(0, 170000);
    root.stores.chat.getState().appendText("s1", first + live);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${SIRENS}${first}\n\n${stored}`,
        toolCalls: [],
        parts: [
          { kind: "text", text: SIRENS + first },
          { kind: "text", text: stored },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.parts[1]!.text, "the second stored block is actually clipped").toContain(
      "chars elided]",
    );
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "clipped split text keeps the coalesced answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("two clipped stored blocks do not duplicate a coalesced live part", () => {
    const { root, socket } = running();
    const first = "Wax for the crew. ".repeat(5000);
    const second = "Rope for me. ".repeat(18000);
    root.stores.chat.getState().appendText("s1", first + second);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${SIRENS}${first}\n\n${second.slice(0, 170000)}`,
        toolCalls: [],
        parts: [
          { kind: "text", text: SIRENS + first },
          { kind: "text", text: second.slice(0, 170000) },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(
      replay.parts.every((p) => p.text.includes("chars elided]")),
      "both stored blocks are actually clipped",
    ).toBe(true);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "multiple clipped blocks do not duplicate drawn text",
    ).toEqual(old.parts);
    expect(buffer(root).messages.at(-1)!.content).toBe(old.content);
  });
  test("a clipped aggregate retains newly received tool and trailing text parts", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", "Row through the strait. ".repeat(5000));
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${old.content} Landed.`,
        toolCalls: [
          { id: "wax-1", name: "Bash", input: {}, output: "The wax held. ".repeat(30000) },
        ],
        parts: [
          { kind: "text", text: old.content },
          { kind: "tool", toolIndex: 0 },
          { kind: "text", text: " Landed." },
        ],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content, "the aggregate is actually clipped").toContain("chars elided]");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "new replay text survives aggregate restoration",
    ).toBe(`${old.content} Landed.`);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
    expect(
      buffer(root)
        .messages.at(-1)!
        .parts.map((p) => p.kind),
    ).toEqual(["text", "tool", "text"]);
  });
  test("a replay completes tool input before its output arrives", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendToolInput("s1", '{"command":"check');
    expect(
      buffer(root).messages.at(-1)!.toolCalls[0]!.inputJson,
      "a real partial input is guarded",
    ).not.toBe("");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [{ id: "wax-1", name: "Bash", input: { command: "check wax" } }],
        },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.toolCalls[0]!.input,
      "replayed completed input replaces partial input",
    ).toEqual({ command: "check wax" });
    next.deliver({
      type: "tool_result",
      sessionId: "s1",
      toolUseId: "wax-1",
      output: "The wax held.",
      isError: false,
    });
    expect(buffer(root).messages.at(-1)!.toolCalls[0]!).toMatchObject({
      input: { command: "check wax" },
      output: "The wax held.",
      status: "complete",
    });
  });
  test("bounded legacy history without parts keeps text before its tool", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", " Row through the strait.".repeat(20_000));
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: old.toolCalls },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content, "legacy fixture is actually clipped").toContain("chars elided]");
    expect(replay).not.toHaveProperty("parts");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "clipped legacy parts keep the drawn answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("reopening a background failure preserves its failure and retry handle", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    const old = buffer(root).messages.at(-1)!;
    root.stores.chat.getState().setActiveSession("s2");
    const next = reconnect(root, socket);
    root.stores.chat.getState().setActiveSession("s1");
    root.connection.send({ type: "session_resume", sessionId: "s1" });
    const failure = { errorClass: "server_error", message: "The harbour did not answer." };
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [],
          turnId: "turn-1",
          failure,
          retryOfTurnId: "turn-1",
        },
      ],
    });
    next.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(
      buffer(root).messages.at(-1)!.failure,
      "replayed terminal failure survives the live text merge",
    ).toEqual(failure);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
    expect(
      root.connection.retryTurn("turn-1"),
      "the recovered failure still offers a working retry",
    ).toBe("sent");
    expect(next.frames().filter((f) => f.type === "retry_turn")).toHaveLength(1);
  });
  for (const [opens, asks] of [
    ["a surface that only selects it", false],
    ["one that asks for its history itself", true],
  ] as const)
    test(`a chat held in the background over a drop is read once when opened by ${opens}`, async () => {
      const { root, socket } = running();
      root.stores.chat.getState().stampTurn("s1", "turn-1");
      root.stores.chat.getState().setActiveSession("s2");
      const next = reconnect(root, socket);
      // A host that is told this page resumes by itself names the running turn alone (#6278).
      next.deliver({ type: "session_info", sessionId: "s1", isNew: false, turnId: "turn-1" });
      next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
      const reads = () =>
        next.frames().filter((f) => f.type === "session_resume" && f.sessionId === "s1");
      expect(reads()).toEqual([]);
      const open = async () => {
        root.stores.chat.getState().setActiveSession("s1");
        if (asks) root.connection.send({ type: "session_resume", sessionId: "s1" });
        await Promise.resolve();
      };
      await open();
      expect(reads()).toHaveLength(1);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          history(SIRENS)[0],
          { ...history(`${SIRENS} Wax in every ear.`)[1]!, turnId: "turn-1" },
        ],
      });
      next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
      next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Row." });
      root.connection.flushChatDeltas();
      expect(buffer(root).messages.map((m) => m.content)).toEqual([
        history(SIRENS)[0]!.content,
        `${SIRENS} Wax in every ear. Row.`,
      ]);
      expect(buffer(root).isStreaming).toBe(true);
      // Whole again: looking away and back asks for nothing.
      root.stores.chat.getState().setActiveSession("s2");
      root.stores.chat.getState().setActiveSession("s1");
      await Promise.resolve();
      expect(reads()).toHaveLength(1);
    });
  test("a background chat opened and left at once is read when it is opened to stay", async () => {
    const { root, socket } = running();
    root.stores.chat.getState().setActiveSession("s2");
    const next = reconnect(root, socket);
    const reads = () =>
      next.frames().filter((f) => f.type === "session_resume" && f.sessionId === "s1").length;
    root.stores.chat.getState().setActiveSession("s1");
    root.stores.chat.getState().setActiveSession("s2");
    await Promise.resolve();
    expect(reads()).toBe(0);
    root.stores.chat.getState().setActiveSession("s1");
    await Promise.resolve();
    expect(reads()).toBe(1);
  });
  test("an ordinary background resume ends the old answer when the host names a new turn", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    root.stores.chat.getState().setActiveSession("s2");
    const next = reconnect(root, socket);
    root.stores.chat.getState().setActiveSession("s1");
    root.connection.send({ type: "session_resume", sessionId: "s1" });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [],
          turnId: "turn-1",
        },
      ],
    });
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    expect(buffer(root).isStreaming, "ordinary resume finishes the old turn's answer").toBe(false);
    next.deliver({
      type: "text_delta",
      sessionId: "s1",
      turnId: "turn-2",
      text: "Bound to the mast.",
    });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      history(SIRENS)[0].content,
      SIRENS,
      "Bound to the mast.",
    ]);
  });
  test("an ordinary background history failure keeps the correlated live answer", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    root.stores.chat.getState().setActiveSession("s2");
    const next = reconnect(root, socket);
    root.stores.chat.getState().setActiveSession("s1");
    root.connection.send({ type: "session_resume", sessionId: "s1" });
    const answer = buffer(root).messages.at(-1)!;
    next.deliver({
      type: "error",
      sessionId: "s1",
      code: "SESSION_LOAD_ERROR",
      message: "The harbour did not answer.",
    });
    expect(buffer(root).isStreaming, "a quiet failed history read cannot end the answer").toBe(
      true,
    );
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Rope held." });
    expect(buffer(root).messages.at(-1)!.id).toBe(answer.id);
    next.deliver({ type: "status", sessionId: "s1", turnId: "turn-1", status: "idle" });
    expect(buffer(root).isStreaming, "the host's terminal evidence ends the answer").toBe(false);
  });
  test("bounded part arrays keep new trailing text carried by the aggregate", () => {
    const { root, socket } = running();
    for (let i = 0; i < 150; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: `${old.content} Landed.`,
        toolCalls: old.toolCalls,
        parts: [...old.parts, { kind: "text", text: " Landed." }],
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content).toContain("Landed.");
    expect(
      replay.parts.some((p) => p.kind === "text" && p.text === " Landed."),
      "the actual array bound omitted the new part",
    ).toBe(false);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.content,
      "aggregate progress survives a clipped parts array",
    ).toBe(`${old.content} Landed.`);
    expect(buffer(root).messages.at(-1)!.parts).toEqual([
      ...old.parts,
      { kind: "text", text: " Landed." },
    ]);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
  });
  for (const claude of [false, true])
    for (const trailing of ["", " Landed."]) {
      test(`a completed bounded answer keeps every tool part and trailing text (${trailing ? "text" : "tools"}, ${claude ? "Claude separators" : "plain"})`, () => {
        const { root, socket } = running();
        for (let i = 0; i < 150; i++) {
          root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
          root.stores.chat
            .getState()
            .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
        }
        if (trailing) root.stores.chat.getState().appendText("s1", trailing);
        root.stores.chat.getState().finishAssistantMessage("s1");
        const old = buffer(root).messages.at(-1)!;
        expect(buffer(root).isStreaming).toBe(false);
        const replay = shrinkForReplication(
          {
            role: "assistant",
            content: claude
              ? old.parts
                  .filter((p) => p.kind === "text")
                  .map((p) => p.text)
                  .join("\n\n")
              : old.content,
            toolCalls: old.toolCalls,
            parts: old.parts,
          },
          HISTORY_CHUNK_BYTES,
        );
        expect(replay.toolCalls.length, "the completed fixture is genuinely bounded").toBeLessThan(
          150,
        );
        if (claude && trailing)
          expect(
            replay.content.startsWith(old.content),
            "Claude aggregate separators actually differ",
          ).toBe(false);
        const next = reconnect(root, socket);
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: [history(SIRENS)[0], replay],
        });
        expect(
          buffer(root).messages.at(-1)!.parts,
          "completed replay keeps all drawn parts",
        ).toEqual(old.parts);
        expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
        expect(buffer(root).isStreaming).toBe(false);
      });
    }
  test("a completed clipped aggregate keeps its drawn trailing block", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", "Row through the strait. ".repeat(5000));
    for (let i = 0; i < 150; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    root.stores.chat.getState().appendText("s1", " Landed.");
    root.stores.chat.getState().finishAssistantMessage("s1");
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: old.toolCalls, parts: old.parts },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content).toContain("chars elided]");
    expect(replay.parts.some((p) => p.kind === "text" && p.text === " Landed.")).toBe(false);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "completed clipped aggregate keeps the known trailing block",
    ).toEqual(old.parts);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
  });
  for (const completed of [false, true])
    test(`a ${completed ? "completed" : "live"} bounded replay fills an interior tool gap while retaining its drawn suffix`, () => {
      const { root, socket } = running();
      const chat = root.stores.chat.getState();
      for (let i = 0; i < 150; i++) {
        chat.startToolCall("s1", `wax-${i}`, "Bash");
        chat.setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
      }
      chat.appendText("s1", " The mast held.");
      if (completed) chat.finishAssistantMessage("s1");
      const old = buffer(root).messages.at(-1)!;
      const missed = { ...old.toolCalls[0]!, id: "wax-missed" };
      const tools = [old.toolCalls[0]!, missed, ...old.toolCalls.slice(1)];
      const parts = [
        { kind: "text" as const, text: old.parts[0]!.kind === "text" ? old.parts[0]!.text : "" },
        ...tools.map((_, toolIndex) => ({ kind: "tool" as const, toolIndex })),
        { kind: "text" as const, text: " The mast held." },
      ];
      const replay = shrinkForReplication(
        { role: "assistant", content: old.content, toolCalls: tools, parts },
        HISTORY_CHUNK_BYTES,
      );
      expect(replay.content, "actual replication elided tools").toContain("tool calls elided]");
      expect(
        replay.parts.some((p) => p.kind === "text" && p.text === " The mast held."),
        "actual replication omitted the drawn suffix",
      ).toBe(false);
      expect(
        replay.toolCalls.some((t) => t.id === missed.id),
        "the newly recovered interior card is in the bounded prefix",
      ).toBe(true);
      const next = reconnect(root, socket);
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], replay],
      });
      const answer = buffer(root).messages.at(-1)!;
      expect(answer.id, "a bounded interior tool gap retains the answer identity").toBe(old.id);
      expect(
        answer.parts.filter((p) => p.kind === "tool").map((p) => answer.toolCalls[p.toolIndex]!.id),
        "bounded recovery retains chronological cards",
      ).toEqual(tools.map((t) => t.id));
      expect(answer.content, "bounded recovery retains the drawn text").toBe(old.content);
      expect(buffer(root).isStreaming).toBe(!completed);
      if (completed) return;
      next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
      next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
      expect(buffer(root).messages).toHaveLength(2);
      expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
      expect(buffer(root).messages.at(-1)!.content).toBe(old.content + " Landed.");
    });
  test("a size-bounded tool array keeps the tool cards already drawn", () => {
    const { root, socket } = running();
    for (let i = 0; i < 150; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: old.toolCalls, parts: old.parts },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.toolCalls.length, "the actual shrinker omitted tool cards").toBeLessThan(
      old.toolCalls.length,
    );
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "elided tools do not replace the answer").toBe(old.id);
    expect(buffer(root).messages.at(-1)!.parts, "elided tools keep chronological parts").toEqual(
      old.parts,
    );
    expect(buffer(root).messages.at(-1)!.toolCalls).toEqual(old.toolCalls);
  });
  test("a bounded stored tool prefix keeps the unstored live tool and trailing text", () => {
    const { root, socket } = running();
    for (let i = 0; i < 149; i++) {
      root.stores.chat.getState().startToolCall("s1", `wax-${i}`, "Bash");
      root.stores.chat
        .getState()
        .setToolResult("s1", `wax-${i}`, "The wax held. ".repeat(400), false);
    }
    const stored = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      {
        role: "assistant",
        content: stored.content,
        toolCalls: stored.toolCalls,
        parts: stored.parts,
      },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.toolCalls.length, "the stored prefix is actually bounded").toBeLessThan(149);
    root.stores.chat.getState().startToolCall("s1", "wax-live", "Bash");
    root.stores.chat.getState().appendText("s1", " The mast held.");
    const old = buffer(root).messages.at(-1)!;
    expect(old.toolCalls).toHaveLength(150);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "a bounded stored prefix keeps the live answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    expect(
      buffer(root)
        .messages.at(-1)!
        .toolCalls.map((t) => t.id),
    ).toEqual(old.toolCalls.map((t) => t.id));
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("Claude thinking separators preserve every chronological part", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendThinking("s1", "Wax for the crew.");
    root.stores.chat.getState().appendText("s1", " Keep rowing.");
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendThinking("s1", "Rope for me.");
    root.stores.chat.getState().appendText("s1", " Landed.");
    const old = buffer(root).messages.at(-1)!;
    expect(old.parts.filter((p) => p.kind === "thinking")).toHaveLength(2);
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: `${SIRENS} Keep rowing.\n\n Landed.`,
          thinking: "Wax for the crew.\n\nRope for me.",
          toolCalls: old.toolCalls,
          parts: old.parts,
        },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "thinking separators do not reorder text or tools",
    ).toEqual(old.parts);
    expect(buffer(root).messages.at(-1)!.id).toBe(old.id);
  });
  test("longer thinking merges in its original slot around text and tools", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendThinking("s1", "Wax.");
    root.stores.chat.getState().appendText("s1", " Keep rowing.");
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendThinking("s1", "Rope.");
    root.stores.chat.getState().appendText("s1", " Landed. More drawn text.");
    const old = buffer(root).messages.at(-1)!;
    const parts = old.parts.map((p) =>
      p.kind === "thinking" ? { ...p, text: `${p.text} Hold fast.` } : p,
    );
    const last = parts.at(-1)!;
    if (last.kind === "text") last.text = " Landed.";
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: `${SIRENS} Keep rowing. Landed.`,
          thinking: "Wax. Hold fast.\n\nRope. Hold fast.",
          toolCalls: old.toolCalls,
          parts,
        },
      ],
    });
    const expected = old.parts.map((p) =>
      p.kind === "thinking" ? { ...p, text: `${p.text} Hold fast.` } : p,
    );
    expect(
      buffer(root).messages.at(-1)!.parts,
      "longer thinking stays at each chronological slot",
    ).toEqual(expected);
  });
  test("a size-bounded history keeps the full answer already drawn and continues it", () => {
    const { root, socket } = running();
    const text = " Row through the strait.".repeat(20_000);
    root.stores.chat.getState().appendText("s1", text);
    const old = buffer(root).messages.at(-1)!;
    const replay = shrinkForReplication(
      { role: "assistant", content: old.content, toolCalls: [], parts: old.parts },
      HISTORY_CHUNK_BYTES,
    );
    expect(replay.content, "the real host shrinker clipped the fixture").toContain("chars elided]");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [history(SIRENS)[0], replay],
    });
    expect(buffer(root).messages.at(-1)!.id, "the bounded replay keeps the drawn answer").toBe(
      old.id,
    );
    expect(buffer(root).messages.at(-1)!.parts).toEqual(old.parts);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${old.content} Landed.`);
  });
  test("Claude's aggregate separators around a tool do not replace a live answer", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendText("s1", " Landed.");
    const old = buffer(root).messages.at(-1)!;
    const next = reconnect(root, socket);
    // buildSessionHistory joins assistant entries with two newlines in
    // content; its chronological parts retain the original text blocks.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: `${SIRENS}\n\n Landed.`,
          toolCalls: [{ id: "wax-1", name: "Bash", input: {} }],
          parts: [
            { kind: "text", text: SIRENS },
            { kind: "tool", toolIndex: 0 },
            { kind: "text", text: " Landed." },
          ],
        },
      ],
    });
    expect(buffer(root).messages.at(-1)!.id, "the live answer's node survives Claude history").toBe(
      old.id,
    );
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Row on." });
    expect(buffer(root).messages).toHaveLength(2);
    expect(buffer(root).messages.at(-1)!.content).toBe(`${SIRENS} Landed. Row on.`);
  });
  test("the host's unscoped greeting does not end it; the page reattaches and the host's answer decides", () => {
    const { root, socket } = running();
    const before = buffer(root).messages.map((m) => m.id);
    const next = reconnect(root, socket);
    expect(
      next.frames().filter((f) => f.type === "session_resume"),
      "the page reattaches",
    ).toEqual([{ type: "session_resume", sessionId: "s1" }]);

    // Two sessions run on the host, so it greets without a snapshot.
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    expect(buffer(root).isStreaming, "the greeting is not this session's idle").toBe(true);

    // The host's answer to the resume: the history so far, then running.
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    next.deliver({
      type: "status",
      sessionId: "s1",
      status: "thinking",
      detail: "Session in progress",
    });
    expect(buffer(root).isStreaming, "still running").toBe(true);
    expect(
      buffer(root).messages.map((m) => m.id),
      "the drawn messages are kept",
    ).toEqual(before);

    // The rest of the answer streams into the same message, and the turn ends.
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      "Hold: Sail past the Sirens",
      `${SIRENS} Landed.`,
    ]);
    expect(buffer(root).isStreaming).toBe(false);
  });

  test("a turn that ended while the page was away is ended by the host's scoped idle", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(`${SIRENS} Landed.`),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "idle", detail: "Session loaded" });
    expect(buffer(root).isStreaming).toBe(false);
    expect(buffer(root).messages.at(-1)).toMatchObject({
      content: `${SIRENS} Landed.`,
      isStreaming: false,
    });
  });

  test("a turn that ended away, with a queued follow-up now running, ends the kept answer; the new turn's text is its own", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    // The answer in view belongs to turn-1, still streaming as far as the page knows.
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing on.");
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    // The host: turn-1 ended, the follow-up's user message, and turn-2 running.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        ...history(SIRENS),
        { role: "assistant", content: "Rowing on. Landed.", toolCalls: [], turnId: "turn-1" },
        { role: "user", content: "Then bind me to the mast", toolCalls: [] },
      ],
    });
    expect(buffer(root).isStreaming, "a message after the answer ends it").toBe(false);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    const messages = buffer(root).messages;
    expect(messages.map((m) => m.content).slice(-3)).toEqual([
      "Rowing on. Landed.",
      "Then bind me to the mast",
      "Bound.",
    ]);
  });

  for (const empty of [false, true])
    for (const status of ["thinking", "tool_executing", "idle", "cancelled"] as const) {
      test(`a stale snapshot status cannot end a newer delivered answer (${empty ? "empty history" : "failed history"}, ${status})`, () => {
        const { root, socket } = running();
        root.stores.chat.getState().stampTurn("s1", "turn-1");
        const next = reconnect(root, socket);
        next.deliver({
          type: "result",
          sessionId: "s1",
          turnId: "turn-1",
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
        next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
        const answer = buffer(root).messages.at(-1)!;
        expect(answer).toMatchObject({ content: "Bound.", turnId: "turn-2", isStreaming: true });
        if (empty) next.deliver({ type: "session_history", sessionId: "s1", messages: [] });
        next.deliver({ type: "status", sessionId: "s1", turnId: "turn-1", status });
        expect(buffer(root).isStreaming, "stale snapshot status cannot end the newer answer").toBe(
          true,
        );
        expect(
          root.stores.chat.getState().runStates.s1,
          "stale status cannot settle newer work",
        ).toBe("streaming");
        next.deliver({ type: "status", sessionId: "s1", turnId: "turn-2", status: "thinking" });
        expect(
          buffer(root).isStreaming,
          "a running status cannot prune an empty lagging replay",
        ).toBe(true);
        next.deliver({
          type: "text_delta",
          sessionId: "s1",
          turnId: "turn-2",
          text: " Rope held.",
        });
        expect(
          buffer(root).messages.at(-1)!.id,
          "the subsequent delta reaches the same newer answer",
        ).toBe(answer.id);
        expect(buffer(root).messages.at(-1)!.content).toBe("Bound. Rope held.");
      });
    }
  test("a failed history read cannot end a turn newly delivered on this socket", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    const next = reconnect(root, socket);
    next.deliver({
      type: "result",
      sessionId: "s1",
      turnId: "turn-1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    const answer = buffer(root).messages.at(-1)!;
    expect(answer.turnId).toBe("turn-2");
    next.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "History unavailable",
      sessionId: "s1",
    });
    expect(buffer(root).isStreaming, "a late load error cannot end a freshly delivered turn").toBe(
      true,
    );
    expect(
      root.stores.connection.getState().lastError?.code,
      "the history error remains observable",
    ).toBe("SESSION_LOAD_ERROR");
    expect(root.stores.chat.getState().runStates.s1).toBe("streaming");
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: " Rope held." });
    expect(buffer(root).messages.at(-1)!.id).toBe(answer.id);
    expect(buffer(root).messages.at(-1)!.content).toBe("Bound. Rope held.");
  });

  test("a kept answer whose turn the host reports replaced ends, though nothing follows it yet", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing on.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        ...history(SIRENS),
        { role: "assistant", content: "Rowing on.", toolCalls: [], turnId: "turn-1" },
      ],
    });
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    expect(buffer(root).isStreaming, "turn-1's answer is over").toBe(false);
  });

  test("a quiet reattach history error waits for terminal evidence", () => {
    const { root, socket } = running();
    // An answer that knows its turn: a turnless load error is not drawn on it.
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing on.");
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    expect(buffer(root).isStreaming).toBe(true);
    const answer = buffer(root).messages.at(-1)!;
    next.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "Failed to load session",
      sessionId: "s1",
    });
    expect(buffer(root).isStreaming, "a failed quiet reattach cannot end its answer").toBe(true);
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-1", text: " Rope held." });
    expect(buffer(root).messages.at(-1)!.id).toBe(answer.id);
    next.deliver({
      type: "result",
      sessionId: "s1",
      turnId: "turn-1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(buffer(root).isStreaming).toBe(false);
  });

  test("a history that stops before the answer being written keeps it, and the turn's end replays the whole", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    const before = buffer(root).messages.map((m) => m.id);
    // A backend that keeps an answer only once it ends: the history so far is the question.
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    expect(
      buffer(root).messages.map((m) => m.id),
      "the answer on screen stays",
    ).toEqual(before);
    expect(buffer(root).messages.at(-1)).toMatchObject({ content: SIRENS, isStreaming: true });
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      "Hold: Sail past the Sirens",
      `${SIRENS} Landed.`,
    ]);
    expect(
      next.frames().filter((f) => f.type === "session_resume"),
      "the reattach, then the turn's end",
    ).toHaveLength(2);
  });

  test("a replay that names no turn leaves the answer turnless (D52's seen needs a host-proven turn), and a new turn still ends it", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Bound.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history(SIRENS), { role: "assistant", content: "Bound.", toolCalls: [] }],
    });
    expect(
      buffer(root).messages.at(-1)!.turnId,
      "no turn the history did not prove",
    ).toBeUndefined();
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Row on." });
    expect(
      buffer(root)
        .messages.map((m) => [m.content, m.turnId ?? null])
        .slice(-2),
    ).toEqual([
      ["Bound.", null],
      ["Row on.", "turn-2"],
    ]);
  });

  test("a second drop before any new text still knows the answer's turn", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing.");
    const first = reconnect(root, socket);
    first.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history(SIRENS), { role: "assistant", content: "Rowing.", toolCalls: [] }],
    });
    first.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-1" });
    const second = reconnect(root, first);
    second.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    second.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    second.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "New turn." });
    expect(
      buffer(root)
        .messages.map((m) => m.content)
        .slice(-2),
    ).toEqual(["Rowing.", "New turn."]);
  });

  test("an answer that started while the history was read is not the reattached one", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing.");
    const next = reconnect(root, socket);
    // Before the resume's answer: turn-1 ends and turn-2's answer opens.
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    const opened = buffer(root).messages.at(-1)!.id;
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    expect(buffer(root).isStreaming, "turn-2's own answer runs on").toBe(true);
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: " Fast." });
    expect(buffer(root).messages.at(-1)).toMatchObject({ id: opened, content: "Bound. Fast." });
  });

  test("a queued status while reattaching names no running turn: the new-turn check still applies after it", () => {
    const { root, socket } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.stores.chat.getState().startAssistantMessage("s1", "turn-1");
    root.stores.chat.getState().appendText("s1", "Rowing.");
    const next = reconnect(root, socket);
    next.deliver({ type: "status", sessionId: "s1", status: "queued", detail: "1 waiting" });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history(SIRENS), { role: "assistant", content: "Rowing.", toolCalls: [] }],
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
    next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
    expect(
      buffer(root)
        .messages.map((m) => m.content)
        .slice(-2),
    ).toEqual(["Rowing.", "Bound."]);
  });

  test("a tool the host saw finish while the page was away is finished on the page too", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendText("s1", " And more the host has not stored.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0]!,
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [
            {
              id: "wax-1",
              name: "Bash",
              input: { command: "seal --ears crew" },
              output: "Ears sealed.",
              isError: false,
            },
          ],
        },
      ],
    });
    const tool = buffer(root).messages.at(-1)!.toolCalls[0]!;
    expect(tool).toMatchObject({ id: "wax-1", output: "Ears sealed.", status: "complete" });
  });

  test("a question the host saw answered while the page was away is answered on the page too", () => {
    const { root, socket } = running();
    const rank = {
      id: "rank-1",
      name: "mcp__brain-ui__ask_user_rank",
      input: {
        prompt: "Order raft supplies",
        items: [
          { id: "rope", label: "Rope" },
          { id: "timber", label: "Timber" },
        ],
      },
    };
    root.stores.chat.getState().setAskUserRankRequest("s1", "rank-1", {
      prompt: "Order raft supplies",
      items: [
        { id: "rope", label: "Rope" },
        { id: "timber", label: "Timber" },
      ],
    });
    root.stores.chat.getState().appendText("s1", " And more the host has not stored.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0]!,
        {
          role: "assistant",
          content: SIRENS,
          toolCalls: [
            {
              ...rank,
              output: JSON.stringify({ order: ["timber", "rope"], unchanged: false }),
              isError: false,
            },
          ],
        },
      ],
    });
    const exchange = buffer(root)
      .messages.at(-1)!
      .askUserExchanges?.find((e) => e.requestId === "rank-1");
    expect(exchange?.order, "the host's answer").toEqual(["timber", "rope"]);
  });

  test("thinking after a newly replayed tool stays after that tool", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    // The turn called the tool and thought while the page was away.
    root.stores.chat.getState().appendText("s1", " More drawn text.");
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0],
        {
          role: "assistant",
          content: SIRENS,
          thinking: "The wax held.",
          toolCalls: [{ id: "wax-1", name: "Bash", input: {} }],
          parts: [
            { kind: "text", text: SIRENS },
            { kind: "tool", toolIndex: 0 },
            { kind: "thinking", text: "The wax held." },
          ],
        },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.parts,
      "thinking stays after its newly replayed tool",
    ).toEqual([
      { kind: "text", text: SIRENS },
      { kind: "tool", toolIndex: 0 },
      { kind: "thinking", text: "The wax held." },
      { kind: "text", text: " More drawn text." },
    ]);
  });
  test("longer thinking from the host shows even when the page has more text", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendText("s1", " And more the host has not stored.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        history(SIRENS)[0]!,
        {
          role: "assistant",
          content: SIRENS,
          thinking: "Wax for the crew.",
          toolCalls: [],
          parts: [
            { kind: "thinking", text: "Wax for the crew." },
            { kind: "text", text: SIRENS },
          ],
        },
      ],
    });
    const last = buffer(root).messages.at(-1)!;
    expect(last.content).toBe(`${SIRENS} And more the host has not stored.`);
    expect(
      last.parts
        .filter((p) => p.kind === "thinking")
        .map((p) => (p as { text: string }).text)
        .join(""),
    ).toBe("Wax for the crew.");
  });

  test("thinking the page drew stays drawn when the history's text is as long", () => {
    const { root, socket } = running();
    root.stores.chat.getState().appendThinking("s1", "Wax for the crew, rope for me.");
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    const last = buffer(root).messages.at(-1)!;
    expect(
      last.parts
        .filter((p) => p.kind === "thinking")
        .map((p) => (p as { text: string }).text)
        .join(""),
    ).toBe("Wax for the crew, rope for me.");
  });

  test("text the page missed and a tool it already drew are both kept", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    root.stores.chat.getState().appendText("s1", " Later oars.");
    const next = reconnect(root, socket);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(`${SIRENS} Past Scylla. Later oars.`),
    });
    const last = buffer(root).messages.at(-1)!;
    expect(
      last.parts
        .filter((p) => p.kind === "text")
        .map((p) => p.text)
        .join(""),
      "the drawn parts include recovered interior text exactly once",
    ).toBe(`${SIRENS} Past Scylla. Later oars.`);
    expect(last.content).toBe(`${SIRENS} Past Scylla. Later oars.`);
    expect(last.toolCalls.map((t) => t.id)).toEqual(["wax-1"]);
    expect(last.parts.filter((p) => p.kind === "tool")).toHaveLength(1);
    expect(
      last.parts.filter((p) => p.kind === "tool").map((p) => last.toolCalls[p.toolIndex]?.id),
      "the retained part references its actual drawn card",
    ).toEqual(["wax-1"]);
  });

  test("a replay in chunks that splits just before the answer draws it once", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    const before = buffer(root).messages.map((m) => m.id);
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: history(SIRENS).slice(1),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    expect(
      buffer(root).messages.map((m) => m.id),
      "one answer, the one on screen",
    ).toEqual(before);
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({ type: "text_delta", sessionId: "s1", text: " Landed." });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      "Hold: Sail past the Sirens",
      `${SIRENS} Landed.`,
    ]);
  });

  for (const chunked of [false, true])
    for (const proven of [false, true]) {
      test(`history inserts a peer's missing user before the live answer (${chunked ? "split" : "single"}, ${proven ? "proven" : "legacy"})`, () => {
        // Both answers have the same opening: only the live tail may move.
        const { root, socket } = running("Bound.");
        root.stores.chat.getState().stampTurn("s1", "turn-1");
        const next = reconnect(root, socket);
        next.deliver({
          type: "result",
          sessionId: "s1",
          turnId: "turn-1",
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
        next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
        const before = buffer(root).messages;
        const answer = before.at(-1)!;
        const received = [
          ...history("Bound."),
          { role: "user", content: "Then bind me to the mast", toolCalls: [] },
          {
            role: "assistant",
            content: "Bound.",
            toolCalls: [],
            ...(proven ? { turnId: "turn-2" } : {}),
          },
        ];
        let text = "Bound.";
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages: chunked ? received.slice(0, -1) : received,
        });
        expect(
          buffer(root).messages.at(-1)!.id,
          "the inserted user cannot unmount the streaming answer",
        ).toBe(answer.id);
        expect(buffer(root).isStreaming, "inserting the peer's user is not terminal evidence").toBe(
          true,
        );
        if (chunked) {
          expect(
            buffer(root).messages.at(-1)!.turnId,
            "the unreceived answer carries no history proof",
          ).toBeUndefined();
          next.deliver({
            type: "text_delta",
            sessionId: "s1",
            turnId: "turn-2",
            text: " Rope held.",
          });
          text += " Rope held.";
          next.deliver({
            type: "session_history",
            sessionId: "s1",
            append: true,
            messages: received.slice(-1),
          });
        }
        expect(
          buffer(root)
            .messages.slice(0, 2)
            .map((m) => m.id),
          "repeated older text keeps its own rows",
        ).toEqual(before.slice(0, 2).map((m) => m.id));
        expect(buffer(root).messages.at(-1)).toMatchObject({
          id: answer.id,
          timestamp: answer.timestamp,
          content: text,
          isStreaming: true,
          streamTurnId: "turn-2",
        });
        expect(
          buffer(root).messages.at(-1)!.turnId,
          "only history proves the turn for seen tracking",
        ).toBe(proven ? "turn-2" : undefined);
        next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "turn-2" });
        next.deliver({
          type: "text_delta",
          sessionId: "s1",
          turnId: "turn-2",
          text: " Rowing again.",
        });
        expect(buffer(root).messages.at(-1)).toMatchObject({
          id: answer.id,
          content: `${text} Rowing again.`,
          isStreaming: true,
        });
        expect(buffer(root).messages.map((m) => m.content)).toEqual([
          "Hold: Sail past the Sirens",
          "Bound.",
          "Then bind me to the mast",
          `${text} Rowing again.`,
        ]);
      });
    }

  for (const chunked of [false, true]) {
    test(`a cold reattach placeholder cannot hide a replayed failure (${chunked ? "split" : "single"})`, () => {
      const { root, socket } = emptyResume();
      const placeholder = buffer(root).messages.at(-1)!;
      expect(placeholder).toMatchObject({ content: "", parts: [], isStreaming: true });
      expect(placeholder.turnId).toBeUndefined();
      const failure = {
        errorClass: "session_too_large",
        message: "Conversation exceeds runtime state capacity",
      };
      const received = [history("")[0], { role: "assistant", content: "", toolCalls: [], failure }];
      socket.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: chunked ? received.slice(0, 1) : received,
      });
      expect(
        buffer(root).isStreaming,
        "an uncorrelated empty placeholder is not a delivered peer answer",
      ).toBe(false);
      if (chunked)
        socket.deliver({
          type: "session_history",
          sessionId: "s1",
          append: true,
          messages: received.slice(1),
        });
      expect(buffer(root).messages.at(-1)).toMatchObject({ failure, isStreaming: false });
      expect(buffer(root).messages.at(-1)!.id).not.toBe(placeholder.id);
      expect(buffer(root).messages).toHaveLength(2);
    });
  }

  for (const progress of ["text", "thinking", "tools", "turn", "streamTurn"] as const) {
    test(`a peer's live ${progress} survives its user arriving in history`, () => {
      const { root, socket } = emptyResume();
      const chat = root.stores.chat.getState();
      if (progress === "text") chat.appendText("s1", "Bound.");
      if (progress === "thinking") chat.appendThinking("s1", "Mind the reef.");
      if (progress === "tools") chat.startToolCall("s1", "wax-1", "Bash");
      if (progress === "turn" || progress === "streamTurn") chat.stampTurn("s1", "turn-2");
      const received = {
        role: "assistant",
        content: progress === "text" ? "Bound." : "",
        ...(progress === "thinking" ? { thinking: "Mind the reef." } : {}),
        toolCalls: progress === "tools" ? [{ id: "wax-1", name: "Bash", input: {} }] : [],
      };
      if (progress === "streamTurn") {
        socket.deliver({ type: "session_history", sessionId: "s1", messages: [received] });
        expect(buffer(root).messages.at(-1)!.turnId).toBeUndefined();
        expect(buffer(root).messages.at(-1)!.streamTurnId).toBe("turn-2");
      }
      const answer = buffer(root).messages.at(-1)!;
      socket.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history("")[0], received],
      });
      expect(buffer(root).messages.at(-1)).toMatchObject({
        id: answer.id,
        content: answer.content,
        isStreaming: true,
      });
      expect(buffer(root).messages.at(-1)!.thinking).toBe(answer.thinking || undefined);
      expect(
        buffer(root)
          .messages.at(-1)!
          .toolCalls.map((t) => t.id),
      ).toEqual(answer.toolCalls.map((t) => t.id));
      expect(buffer(root).isStreaming).toBe(true);
      expect(buffer(root).messages).toHaveLength(2);
    });
  }

  for (const mismatch of ["turn", "prefix", "tools"] as const) {
    test(`a peer's inserted user does not identify a live answer with a different ${mismatch}`, () => {
      const { root, socket } = running();
      root.stores.chat.getState().stampTurn("s1", "turn-1");
      const next = reconnect(root, socket);
      next.deliver({
        type: "result",
        sessionId: "s1",
        turnId: "turn-1",
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      });
      next.deliver({ type: "text_delta", sessionId: "s1", turnId: "turn-2", text: "Bound." });
      if (mismatch === "tools") root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
      const answer = buffer(root).messages.at(-1)!;
      const prefix = history(SIRENS);
      if (mismatch === "prefix") prefix[0]!.content = "Hold: Sail past Scylla";
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [
          ...prefix,
          { role: "user", content: "Then bind me to the mast", toolCalls: [] },
          {
            role: "assistant",
            content: "Bound.",
            toolCalls: mismatch === "tools" ? [{ id: "wax-2", name: "Bash", input: {} }] : [],
            ...(mismatch === "turn" ? { turnId: "turn-3" } : {}),
          },
        ],
      });
      expect(
        buffer(root).messages.at(-1)!.id,
        "an incompatible replay keeps its own message identity",
      ).not.toBe(answer.id);
      expect(buffer(root).isStreaming).toBe(false);
      expect(buffer(root).messages).toHaveLength(4);
      if (mismatch === "tools")
        expect(
          buffer(root)
            .messages.at(-1)!
            .toolCalls.map((t) => t.id),
        ).toEqual(["wax-2"]);
    });
  }

  test("a first chunk that stops early still leaves the turn's end to replay the whole", () => {
    const { root, socket } = running();
    root.stores.chat.getState().stampTurn("s1", "turn-1");
    const next = reconnect(root, socket);
    // A first chunk that ends before the question on screen, then the rest.
    next.deliver({ type: "session_history", sessionId: "s1", messages: [] });
    expect(
      buffer(root).messages.at(-1)!.turnId,
      "an unreceived live answer carries no history proof",
    ).toBeUndefined();
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: history(SIRENS).slice(0, 1),
    });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    expect(buffer(root).isStreaming).toBe(true);
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
    expect(
      next.frames().filter((f) => f.type === "session_resume"),
      "the reattach, then the turn's end",
    ).toHaveLength(2);
  });

  test("a history with the same text but less of the answer's tools keeps the tool on screen", () => {
    const { root, socket } = running();
    root.stores.chat.getState().startToolCall("s1", "wax-1", "Bash");
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    expect(
      buffer(root)
        .messages.at(-1)!
        .toolCalls.map((t) => t.id),
    ).toEqual(["wax-1"]);
    expect(buffer(root).isStreaming).toBe(true);
  });

  test("a page ahead of the host's stored answer keeps what it has drawn", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history("Setting out:") });
    expect(buffer(root).messages.at(-1)).toMatchObject({ content: SIRENS, isStreaming: true });
  });

  test("a refusal of another request while reattaching is not the resume failing", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    next.deliver({
      type: "error",
      code: "ATTACHMENT_REJECTED",
      message: "Too large",
      sessionId: "s1",
      requestId: "req-1",
    });
    expect(buffer(root).isStreaming, "the answer still runs").toBe(true);
    next.deliver({ type: "status", status: "idle", detail: "Connected to Brain" });
    expect(buffer(root).isStreaming, "and the greeting is still not its idle").toBe(true);
  });

  test("once the host has answered, a later unscoped idle is the session in view's again", () => {
    const { root, socket } = running();
    const next = reconnect(root, socket);
    next.deliver({ type: "session_history", sessionId: "s1", messages: history(SIRENS) });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    next.deliver({ type: "status", status: "idle" });
    expect(buffer(root).isStreaming).toBe(false);
  });
});

describe("a history replay of a transcript already drawn", () => {
  test("a sent image keeps its live preview and URL until the message is removed", () => {
    const { root, socket } = running();
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage("s1");
    const previewUrl = URL.createObjectURL(new Blob(["sail"]));
    chat.addUserMessage("s1", "Chart the harbour", "typed", [
      { previewUrl, mediaType: "image/png" },
    ]);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [
        { role: "user", content: "Hold: Sail past the Sirens (corrected)", toolCalls: [] },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.attachments?.[0]?.previewUrl,
      "an updated prefix does not drop an unreceived image",
    ).toBe(previewUrl);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: [
        history(SIRENS)[1],
        { role: "user", content: "Chart the harbour", toolCalls: [], attachmentCount: 1 },
      ],
    });
    expect(
      buffer(root).messages.at(-1)!.attachments?.[0]?.previewUrl,
      "sent preview survives replay",
    ).toBe(previewUrl);
    expect(resolveObjectURL(previewUrl), "the retained URL was not revoked").toBeDefined();
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    socket.deliver({ type: "session_history", sessionId: "s1", messages: [] });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(
      resolveObjectURL(previewUrl),
      "removing the message still releases the URL",
    ).toBeUndefined();
  });
  test("a partial matching replay keeps its drawn suffix until the host settles it", () => {
    const { root, socket } = running();
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    const before = buffer(root).messages.map((m) => m.id);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    expect(
      buffer(root).messages.map((m) => m.id),
      "the suffix stays between chunks",
    ).toEqual(before);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: history(SIRENS).slice(1),
    });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(buffer(root).messages.map((m) => m.id)).toEqual(before);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: history(SIRENS).slice(0, 1),
    });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(buffer(root).messages, "a genuinely shorter authoritative history settles").toHaveLength(
      1,
    );
    expect(buffer(root).replay, "the completed replay is released").toBeUndefined();
  });

  test("keeps the ids and times of the messages it repeats, and replaces the ones it changes", () => {
    const { root } = running();
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage("s1");
    const [user, answer] = buffer(root).messages;
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: "s1",
      messages: [
        { role: "user", content: "Hold: Sail past the Sirens", toolCalls: [] },
        { role: "assistant", content: "Rowed past Scylla instead.", toolCalls: [] },
      ],
    });
    const [replayedUser, replayedAnswer] = buffer(root).messages;
    expect(replayedUser).toMatchObject({ id: user!.id, timestamp: user!.timestamp });
    expect(replayedAnswer!.id, "a different answer is a different message").not.toBe(answer!.id);
    expect(buffer(root).isStreaming).toBe(false);
  });

  test("a tool-only answer replaced by another request's is a different message, though neither has text", () => {
    const { root } = running();
    const chat = root.stores.chat.getState();
    chat.finishAssistantMessage("s1");
    const ask = (id: string) => ({
      id,
      name: "mcp__brain-ui__ask_user_rank",
      input: { prompt: "Order raft supplies", items: [{ id: "rope", label: "Rope" }] },
    });
    const replay = (id: string, turnId: string) =>
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: "s1",
        messages: [
          { role: "user", content: "Hold: Sail past the Sirens", toolCalls: [] },
          {
            role: "assistant",
            content: "",
            toolCalls: [ask(id)],
            parts: [{ kind: "tool", toolIndex: 0 }],
            turnId,
          } as never,
        ],
      });
    replay("rank-1", "turn-1");
    const first = buffer(root).messages[1]!.id;
    replay("rank-1", "turn-1");
    expect(buffer(root).messages[1]!.id, "the same request is the same message").toBe(first);
    replay("rank-2", "turn-1");
    expect(buffer(root).messages[1]!.id, "another request is another message").not.toBe(first);
    const second = buffer(root).messages[1]!.id;
    replay("rank-2", "turn-2");
    expect(buffer(root).messages[1]!.id, "another turn is another message").not.toBe(second);
  });

  test("a replay of a session that was not streaming does not start one", () => {
    const { root } = running();
    root.stores.chat.getState().finishAssistantMessage("s1");
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: "s1",
      messages: history(`${SIRENS} Landed.`),
    });
    expect(buffer(root).isStreaming).toBe(false);
    expect(buffer(root).messages.at(-1)!.isStreaming).toBe(false);
  });
});

/**
 * An approval answered across a reconnect (#5404, #5391). The host discards a
 * reply that names no turn (rev 3's echo rule), and a reconnect clears the
 * turns the client remembered. So an answer names the turn its request did, or
 * it does not go out: the card stays pending until the host announces the
 * request again. Answers go through the transcript's own path, the real
 * client and its socket.
 */
describe("an approval answered across a reconnect", () => {
  const decisions = (socket: Socket) =>
    socket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((frame) => frame.type === "tool_approval" || frame.type === "tool_denial");
  const card = (root: BrainUiRoot, id: string) =>
    buffer(root)
      .messages.flatMap((m) => m.toolCalls)
      .find((t) => t.id === id)!;
  const request = (toolUseId: string) => ({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "turn-1",
    toolUseId,
    toolName: "Bash",
    input: { command: "seal --ears crew" },
    description: "Seal the crew's ears",
  });
  const answer = (root: BrainUiRoot, toolUseId: string, approved: boolean) =>
    replyToToolApproval(
      root,
      "s1",
      (message) => root.connection.send(message),
      card(root, toolUseId),
      approved,
    );

  /** Cards restored after a reload: the answer is drawn and finished, then the host announces each request. */
  function restoredCards(...ids: string[]) {
    const { root, socket } = running(SIRENS, true);
    const chat = root.stores.chat.getState();
    chat.stampTurn("s1", "turn-1");
    chat.finishAssistantMessage("s1");
    for (const id of ids) socket.deliver(request(id));
    for (const id of ids) {
      expect(card(root, id), `${id} is a restored card that knows its turn`).toMatchObject({
        status: "pending_approval",
        restored: true,
        approvalTurnId: "turn-1",
      });
    }
    return { root, socket };
  }

  test("a restored card's approval and denial name its own turn when the client has none to echo", () => {
    const { root, socket } = restoredCards("wax-allow", "wax-deny");
    // The reconnect clears the client's remembered turns; nothing is replayed yet.
    const next = reconnect(root, socket, true);
    expect(
      answer(root, "wax-allow", true),
      "TRANSCRIPT_REPLY_NAMES_RESTORED_TURN: the approval is sent",
    ).toBe(true);
    expect(
      answer(root, "wax-deny", false),
      "TRANSCRIPT_REPLY_NAMES_RESTORED_TURN: the denial is sent",
    ).toBe(true);
    expect(
      decisions(next),
      "TRANSCRIPT_REPLY_NAMES_RESTORED_TURN: each reply names the card's turn",
    ).toEqual([
      { type: "tool_approval", toolUseId: "wax-allow", turnId: "turn-1", channel: "card" },
      {
        type: "tool_denial",
        toolUseId: "wax-deny",
        message: "Denied by user",
        turnId: "turn-1",
        channel: "card",
      },
    ]);
  });

  test("a live card answered before its request is announced again is refused, and stays pending", () => {
    const { root, socket } = running(SIRENS, true);
    socket.deliver(request("wax-live"));
    expect(
      card(root, "wax-live").approvalTurnId,
      "a card raised while its answer streams has no turn of its own",
    ).toBeUndefined();
    const next = reconnect(root, socket, true);
    expect(
      answer(root, "wax-live", true),
      "TRANSCRIPT_UNBOUND_REPLY_REFUSED: the page learns the answer did not go out",
    ).toBe(false);
    expect(decisions(next), "nothing goes out without a turn").toEqual([]);
    expect(card(root, "wax-live").status, "the card still waits for a decision").toBe(
      "pending_approval",
    );
    next.deliver(request("wax-live"));
    expect(answer(root, "wax-live", true), "announced again, the card takes the answer").toBe(true);
    expect(decisions(next), "the answer names the announced turn").toEqual([
      { type: "tool_approval", toolUseId: "wax-live", turnId: "turn-1", channel: "card" },
    ]);
    expect(card(root, "wax-live").status, "the card is decided").toBe("approved");
  });

  for (const kept of ["drawn", "history"] as const) {
    test(`a pending card the replay omits, with the ${kept} copy kept, takes an answer only once announced again`, () => {
      const { root, socket } = restoredCards("wax-1");
      const drawn = buffer(root).messages.at(-1)!;
      const next = reconnect(root, socket, true);
      // The replay repeats the drawn answer, or carries more of it, and not the card.
      const content = kept === "history" ? `${SIRENS} Past Scylla.` : SIRENS;
      next.deliver({
        type: "session_history",
        sessionId: "s1",
        messages: [history(SIRENS)[0], { role: "assistant", content, toolCalls: [] }],
      });
      const merged = buffer(root).messages.at(-1)!;
      expect(
        [merged.id, merged.content],
        `the drawn message is kept, with the ${kept} copy's text`,
      ).toEqual([drawn.id, content]);
      expect(card(root, "wax-1"), "the omitted card is kept, pending and restored").toMatchObject({
        status: "pending_approval",
        restored: true,
      });
      expect(
        card(root, "wax-1").approvalTurnId,
        "MERGE_LIVE_DROPS_OMITTED_CARD_TURN: it waits to be announced again",
      ).toBeUndefined();
      expect(
        answer(root, "wax-1", false),
        "TRANSCRIPT_REPLAYED_UNBOUND_REPLY_REFUSED: the page learns the answer did not go out",
      ).toBe(false);
      expect(decisions(next), "nothing goes out without a turn").toEqual([]);
      expect(card(root, "wax-1").status, "the card still waits for a decision").toBe(
        "pending_approval",
      );
      next.deliver(request("wax-1"));
      expect(answer(root, "wax-1", false), "announced again, the card takes the answer").toBe(true);
      expect(decisions(next), "the answer names the announced turn").toEqual([
        {
          type: "tool_denial",
          toolUseId: "wax-1",
          message: "Denied by user",
          turnId: "turn-1",
          channel: "card",
        },
      ]);
    });
  }
});

describe("a live turn's frames before the reconnect's history", () => {
  const ASKED = { role: "user" as const, content: "Strait: Under the cliff", toolCalls: [] };
  const TOOL = { id: "strait-7", name: "Read", input: { file_path: "charts/strait.md" } };
  const ROWING = "Rowing. ";
  const CLOSE = "Hold close to the cliff. ";
  const of = (turnId: string, frame: object) => ({ ...frame, sessionId: "s1", turnId });
  const frames = [
    of("t2", { type: "text_delta", text: ROWING }),
    of("t2", { type: "tool_use_start", toolUseId: TOOL.id, toolName: TOOL.name }),
    of("t2", {
      type: "tool_use_complete",
      toolUseId: TOOL.id,
      toolName: TOOL.name,
      input: TOOL.input,
    }),
    of("t2", { type: "tool_result", toolUseId: TOOL.id, output: "Keep right.", isError: false }),
    of("t2", { type: "text_delta", text: CLOSE }),
  ];
  /** The running answer as the host's transcript has it after the first `n` frames. */
  const said = (n: number) => ({
    role: "assistant" as const,
    content: (n > 0 ? ROWING : "") + (n > 4 ? CLOSE : ""),
    toolCalls: n > 2 ? [{ ...TOOL, ...(n > 3 ? { output: "Keep right." } : {}) }] : [],
    parts: [
      ...(n > 0 ? [{ kind: "text" as const, text: ROWING }] : []),
      ...(n > 2 ? [{ kind: "tool" as const, toolIndex: 0 }] : []),
      ...(n > 4 ? [{ kind: "text" as const, text: CLOSE }] : []),
    ],
  });

  /** The page lost a first answer's socket once it was done; its next message is not drawn (#3733). */
  function between() {
    const { root, socket } = running("Noted.", true);
    // The first answer is of a turn this page saw run.
    const chat = root.stores.chat.getState();
    chat.stampTurn("s1", "t1");
    chat.finishAssistantMessage("s1");
    return { root, socket: reconnect(root, socket, true) };
  }

  test("a tool joins the answer that the history already shows", () => {
    const { root, socket } = between();
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history("Noted."), ASKED, said(1)],
    });
    socket.deliver(of("t2", { type: "status", status: "thinking" }));
    socket.deliver(frames[1]!);
    expect(buffer(root).messages.map((m) => m.toolCalls.length)).toEqual([0, 0, 0, 1]);
  });

  test("a tool stays with its text in an answer that still runs", () => {
    const { root, socket } = running("Noted. ", true);
    root.stores.chat.getState().stampTurn("s1", "t1");
    socket.deliver(frames[0]!);
    socket.deliver(frames[1]!);
    expect(buffer(root).messages.map((m) => m.toolCalls.length)).toEqual([0, 1]);
  });

  test("a tool opens its turn's answer below a message that is still drawn", () => {
    const { root, socket } = between();
    root.stores.chat.getState().addUserMessage("s1", ASKED.content);
    frames.slice(1, 4).forEach((f) => socket.deliver(f));
    expect(buffer(root).messages.map((m) => m.toolCalls.length)).toEqual([0, 0, 0, 1]);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history("Noted."), ASKED, said(4)],
    });
    socket.deliver(of("t2", { type: "status", status: "thinking" }));
    expect(buffer(root).messages.map((m) => m.toolCalls.length)).toEqual([0, 0, 0, 1]);
  });

  test("a subagent's tool opens no answer, and one without a turn goes to the last answer", () => {
    const { root, socket } = between();
    socket.deliver({ ...frames[1]!, parentToolUseId: "agent-1" });
    expect(buffer(root).messages.map((m) => m.toolCalls.length)).toEqual([0, 0]);
    socket.deliver({
      type: "tool_use_start",
      sessionId: "s1",
      toolUseId: TOOL.id,
      toolName: TOOL.name,
    });
    expect(buffer(root).messages.map((m) => m.toolCalls.length)).toEqual([0, 1]);
  });

  // Every place the connection can come back in the turn, and every place its history can land after that.
  const orders = frames.flatMap((_, from) =>
    frames.slice(from).map((_f, k) => [from, from + k + 1] as const),
  );
  test.each(orders)("from frame %i on, with the history after frame %i", (from, at) => {
    const { root, socket } = between();
    frames.slice(from, at).forEach((f) => socket.deliver(f));
    expect(buffer(root).messages[1]!.toolCalls, "the finished answer").toEqual([]);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      messages: [...history("Noted."), ASKED, said(at)],
    });
    socket.deliver(of("t2", { type: "status", status: "thinking" }));
    frames.slice(at).forEach((f) => socket.deliver(f));
    socket.deliver(
      of("t2", {
        type: "result",
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      }),
    );
    const { messages, isStreaming } = buffer(root);
    expect(isStreaming).toBe(false);
    expect(messages[1]!.toolCalls, "the finished answer").toEqual([]);
    const answers = messages.slice(3);
    expect(answers.every((m) => m.role === "assistant")).toBe(true);
    expect(answers.flatMap((m) => m.toolCalls.map((t) => [t.id, t.status, t.output]))).toEqual([
      [TOOL.id, "complete", "Keep right."],
    ]);
  });
});

function pagedSession(supported = true) {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  socket.deliver({ ...ECHO_HOST_HELLO, capabilities: { historyPaging: supported } });
  root.stores.chat.getState().setActiveSession("s1");
  return { root, socket };
}
const resumeFrame = (s: Socket) =>
  s.sent.map((raw) => JSON.parse(raw)).findLast((m) => m.type === "session_resume");
const voyage: SessionHistoryMessage[] = Array.from({ length: 300 }, (_, i) => ({
  role: i % 2 ? "assistant" : "user",
  content: `Ithaca ${i}`,
  toolCalls: [],
}));
function openTail(messages = voyage) {
  const { root, socket } = pagedSession();
  const request = resumeFrame(socket);
  expect(request.limit).toBe(100);
  expect(request.pageId).toBeString();
  const page = {
    type: "session_history",
    sessionId: "s1",
    pageId: request.pageId,
    mode: "replace",
    totalMessages: 300,
    startIndex: 200,
    chunkIndex: 200,
    hasMore: true,
    rangeDigest: "a".repeat(64),
    messages: messages.slice(200),
  };
  socket.deliver(page);
  expect(root.stores.chat.getState().runStates.s1).toBe("streaming");
  socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
  expect(buffer(root).messages).toHaveLength(100);
  const earlier = () =>
    root.connection.send({ type: "session_resume", sessionId: "s1", beforeIndex: 200, limit: 100 });
  return { root, socket, earlier, page };
}

function olderReply(
  opened: ReturnType<typeof openTail>,
  mode: "prepend" | "replace",
  messages = voyage,
) {
  const { page, socket, earlier } = opened;
  expect(earlier()).toBe(true);
  const start = mode === "prepend" ? 100 : 0;
  return {
    ...page,
    pageId: resumeFrame(socket).pageId,
    mode,
    startIndex: start,
    chunkIndex: start,
    hasMore: start > 0,
    messages: start ? messages.slice(start, 200) : messages,
  };
}

function askVoyage(kind: Kind, deferred: boolean) {
  const rows: SessionHistoryMessage[] = [...voyage];
  rows[150] = {
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: "sail",
        name: TOOL[kind],
        input: INPUT[kind],
        ...(deferred ? { output: JSON.stringify(ASK_DEFERRED_PAYLOAD) } : {}),
      },
    ],
  };
  // Only the closing step identifies the turn that ran the tool.
  rows[151] = { ...rows[151]!, turnId: "crossing" };
  const request = {
    ...requestFrame(kind, "sail", "crossing"),
    ...(deferred ? { awaiting: true } : {}),
  };
  return { rows, request };
}

const questions = (root: BrainUiRoot) =>
  buffer(root).messages.flatMap((m) => m.askUserExchanges ?? []);

describe("a pending question before its tool is saved (#6786)", () => {
  const prior = { ...voyage[1]!, turnId: "earlier" };
  const prompts = [voyage[0]!, prior, voyage[2]!];
  const replay = (messages: SessionHistoryMessage[] = prompts) => ({
    type: "session_history",
    sessionId: "s1",
    messages,
  });
  const running = { type: "status", sessionId: "s1", status: "tool_executing", turnId: "crossing" };

  for (const kind of KINDS) {
    test(`${kind} stays with its prompt through repeated replay, then moves to its tool with the same draft`, () => {
      const { socket, root } = pagedSession(false);
      const { rows, request } = askVoyage(kind, false);
      socket.deliver(replay());
      socket.deliver(running);
      socket.deliver(request);
      socket.deliver(request);
      const live = buffer(root).askUser!;
      expect(live).toMatchObject({ requestId: "sail", turnId: "crossing" });
      expect(questions(root), "FULL_ASK_DRAWN").toEqual([live]);
      expect(buffer(root).messages[1]!.askUserExchanges, "EARLIER_TURN_UNTOUCHED").toBeUndefined();
      expect(buffer(root).messages.at(-1)).toMatchObject({ turnShell: true, turnId: "crossing" });

      // The connect snapshot announces status first, a resume last.
      socket.deliver(replay());
      socket.deliver(request);
      socket.deliver(running);
      expect(questions(root), "KEEP_CONFIRMED_QUESTION").toEqual([live]);
      expect(buffer(root).askUser).toBe(live);
      socket.deliver(replay([...prompts, rows[150]!, rows[151]!]));
      socket.deliver(request);
      socket.deliver(running);
      expect(questions(root)).toHaveLength(1);
      expect(buffer(root).messages).toHaveLength(prompts.length + 2);
      expect(buffer(root).messages[prompts.length]!.askUserExchanges?.[0], "KEEP_DRAFT_OWNER").toBe(
        live,
      );
      expect(buffer(root).askUser).toBe(live);
    });

    test(`${kind} ignores a direct request from an ended turn or another session`, () => {
      const { socket, root } = pagedSession(false);
      socket.deliver(replay());
      socket.deliver({ ...running, status: "idle" });
      socket.deliver(requestFrame(kind, "sail", "crossing"));
      socket.deliver(requestFrame(kind, "sail", "fresh", "s2"));
      expect(buffer(root).askUser).toBeNull();
      expect(questions(root)).toHaveLength(0);
      // The host can explicitly confirm a deferred request after the turn.
      socket.deliver({ ...requestFrame(kind, "sail", "crossing"), awaiting: true });
      expect(questions(root)).toHaveLength(1);
      expect(buffer(root).askUser?.awaiting).toBe(true);
    });
  }

  test("a replay keeps the approval beside the question and leaves earlier turn outcomes alone", () => {
    const { socket, root } = pagedSession(false);
    const { request } = askVoyage("ask_user", false);
    socket.deliver(
      replay([
        voyage[0]!,
        { ...prior, failure: { errorClass: "server_error", message: "No wind." } },
        voyage[2]!,
        {
          ...voyage[3]!,
          turnId: "stopped",
          runtimeNotice: { cause: "aborted", message: "Stopped." },
        },
        voyage[4]!,
      ]),
    );
    socket.deliver(request);
    socket.deliver({
      type: "tool_approval_request",
      sessionId: "s1",
      turnId: "crossing",
      toolUseId: "wax-1",
      toolName: "Write",
      input: { file_path: "wax.md" },
    });
    socket.deliver(request);
    const messages = buffer(root).messages;
    expect(messages[1]!.failure?.message).toBe("No wind.");
    expect(messages[3]!.runtimeNotice?.cause).toBe("aborted");
    expect(messages.at(-1)!.toolCalls).toMatchObject([{ id: "wax-1", status: "pending_approval" }]);
    expect(messages.at(-1)!.askUserExchanges).toEqual([buffer(root).askUser!]);
  });

  test("the previous socket's awaiting confirmation is not renewed by a tool without a result", () => {
    const { socket, root } = pagedSession(false);
    const { rows, request } = askVoyage("ask_user", false);
    socket.deliver(replay());
    socket.deliver({ ...request, awaiting: true });
    expect(questions(root)[0]?.awaiting).toBe(true);
    const next = reconnect(root, socket, true);
    next.deliver(replay([...prompts, rows[150]!, rows[151]!]));
    expect(questions(root)).toHaveLength(1);
    expect(questions(root)[0]?.turnId).toBe("crossing");
    expect(questions(root)[0]?.awaiting, "NO_STALE_AWAITING").toBeFalsy();
    expect(buffer(root).askUser).toBeNull();
  });

  test("a saved deferral on the tool replaces a direct question on the prompt", () => {
    const { socket, root } = pagedSession(false);
    const { rows } = askVoyage("ask_user", true);
    socket.deliver(replay());
    socket.deliver(requestFrame("ask_user", "sail", "crossing"));
    socket.deliver(replay([...prompts, rows[150]!, rows[151]!]));
    expect(questions(root)).toHaveLength(1);
    expect(questions(root)[0]).toMatchObject({
      turnId: "crossing",
      deferred: true,
      terminal: true,
    });
    expect(buffer(root).askUser).toBeNull();
  });

  test("a cancelled question stays cancelled when the tool is published without a result", () => {
    const { socket, root } = pagedSession(false);
    const { rows, request } = askVoyage("ask_user", false);
    socket.deliver(replay());
    socket.deliver(request);
    root.stores.chat.getState().cancelAskUser("s1", "sail");
    socket.deliver(replay([...prompts, rows[150]!, rows[151]!]));
    socket.deliver(request);
    expect(questions(root)).toHaveLength(1);
    expect(questions(root)[0]?.cancelled).toBe(true);
    expect(buffer(root).askUser).toBeNull();
  });
});

describe("one ask across a history page boundary", () => {
  for (const kind of KINDS) {
    for (const deferred of [false, true]) {
      for (const mode of ["prepend", "replace"] as const) {
        test(`${kind} ${deferred ? "awaiting" : "direct"} on ${mode} matches full replay`, () => {
          const { rows, request } = askVoyage(kind, deferred);
          const full = pagedSession(false);
          full.socket.deliver({ type: "session_history", sessionId: "s1", messages: rows });
          full.socket.deliver(request);
          const opened = openTail();
          const { socket, root } = opened;
          socket.deliver(request);
          const live = questions(root)[0]!;
          expect(live).toMatchObject({ requestId: "sail", turnId: "crossing" });
          const reply = olderReply(opened, mode, rows);
          const sent = socket.sent.length;
          socket.deliver(reply);
          expect(questions(root), "ONE_BOUND_ASK").toEqual(questions(full.root));
          expect(
            buffer(root).messages[150 - reply.startIndex]!.askUserExchanges?.[0],
            "LIVE_ON_TOOL",
          ).toBe(live);
          expect(buffer(root).askUser).toEqual(live);
          expect(socket.sent).toHaveLength(sent);
          if (mode === "prepend") {
            expect(
              root.connection.send({
                type: "session_resume",
                sessionId: "s1",
                beforeIndex: 100,
                limit: 100,
              }),
            ).toBe(true);
            socket.deliver({
              ...reply,
              pageId: resumeFrame(socket).pageId,
              startIndex: 0,
              chunkIndex: 0,
              hasMore: false,
              messages: rows.slice(0, 100),
            });
            expect(questions(root)).toEqual([live]);
            expect(buffer(root).messages[150]!.askUserExchanges?.[0]).toBe(live);
          }
          const next = reconnect(root, socket, true);
          next.deliver({ type: "session_history", sessionId: "s1", messages: rows });
          next.deliver(request);
          expect(questions(root)).toEqual(questions(full.root));
        });
      }
    }
  }

  for (const kind of KINDS) {
    for (const deferred of [false, true]) {
      for (const tail of ["one unanswered prompt", "no answer at all"] as const) {
        for (const mode of ["prepend", "replace"] as const) {
          test(`${kind} ${deferred ? "awaiting" : "direct"} over a page with ${tail} is drawn like full replay, then moves on ${mode}`, () => {
            const { rows, request } = askVoyage(kind, deferred);
            // The next prompt is saved before its turn's first step. Prompts
            // whose turns saved nothing can also fill the whole page.
            for (let i = tail === "no answer at all" ? 200 : 299; i < 300; i++)
              rows[i] = { role: "user", content: `Hold the ship ${i}`, toolCalls: [] };
            const full = pagedSession(false);
            full.socket.deliver({ type: "session_history", sessionId: "s1", messages: rows });
            full.socket.deliver(request);
            expect(questions(full.root)).toHaveLength(1);
            const opened = openTail(rows);
            const { socket, root } = opened;
            socket.deliver(request);
            expect(questions(root), "PAGED_ASK_DRAWN").toHaveLength(1);
            const live = questions(root)[0]!;
            expect(live).toMatchObject({ requestId: "sail", turnId: "crossing" });
            expect(!!live.awaiting, "PAGED_ASK_AWAITS").toBe(deferred);
            expect(buffer(root).askUser, "SLOT_IS_THE_CARD").toBe(live);
            socket.deliver(request);
            expect(questions(root), "RE_SENT_ONCE").toEqual([live]);
            socket.deliver(olderReply(opened, mode, rows));
            const start = buffer(root).historyPage?.startIndex ?? 0;
            expect(questions(root), "ONE_BOUND_ASK").toEqual(questions(full.root));
            expect(buffer(root).messages[150 - start]!.askUserExchanges?.[0], "LIVE_ON_TOOL").toBe(
              live,
            );
            expect(
              buffer(root).messages.map((m) => [m.role, m.content]),
              "NO_ROW_LEFT_BEHIND",
            ).toEqual(rows.slice(start).map((m) => [m.role, m.content]));
          });
        }
        test(`${kind} ${deferred ? "awaiting" : "direct"} over a page with ${tail} stays one card on reconnect`, () => {
          const { rows, request } = askVoyage(kind, deferred);
          for (let i = tail === "no answer at all" ? 200 : 299; i < 300; i++)
            rows[i] = { role: "user", content: `Hold the ship ${i}`, toolCalls: [] };
          const { socket, root } = openTail(rows);
          socket.deliver(request);
          expect(questions(root), "PAGED_ASK_DRAWN").toHaveLength(1);
          const next = reconnect(root, socket, true);
          next.deliver({ type: "session_history", sessionId: "s1", messages: rows.slice(0, 200) });
          next.deliver({
            type: "session_history",
            sessionId: "s1",
            append: true,
            messages: rows.slice(200),
          });
          next.deliver(request);
          next.deliver({ type: "status", sessionId: "s1", status: "idle" });
          expect(questions(root), "ONE_ASK_ON_RECONNECT").toHaveLength(1);
          expect(buffer(root).messages, "NO_ROW_LEFT_BEHIND").toHaveLength(300);
          const card = buffer(root).messages[150]!.askUserExchanges![0]!;
          expect(!!card.awaiting).toBe(deferred);
          expect(card.turnId).toBe("crossing");
        });
      }
    }
  }

  const unanswered = (rows: SessionHistoryMessage[]) => {
    for (let i = 200; i < 300; i++)
      rows[i] = { role: "user", content: `Hold the ship ${i}`, toolCalls: [] };
  };

  for (const kind of KINDS) {
    for (const mode of ["prepend", "replace"] as const) {
      test(`#6832 ${mode} finds an unnamed deferred ${kind} before later prompts`, () => {
        const { rows, request } = askVoyage(kind, true);
        rows[151] = voyage[151]!;
        unanswered(rows);
        const opened = openTail(rows);
        opened.socket.deliver(request);
        const live = questions(opened.root)[0]!;
        expect(live.awaiting).toBe(true);
        opened.socket.deliver(olderReply(opened, mode, rows));
        const start = buffer(opened.root).historyPage?.startIndex ?? 0;
        expect(questions(opened.root), "ONE_UNNAMED_DEFERRED_ASK").toEqual([live]);
        expect(buffer(opened.root).messages[150 - start]!.askUserExchanges?.[0]).toBe(live);
      });
    }
  }

  test("the running turn's failure opens its own reply, not the shell of a paged question", () => {
    const { rows, request } = askVoyage("ask_user", true);
    unanswered(rows);
    const opened = openTail(rows);
    const { socket, root } = opened;
    socket.deliver(request);
    expect(questions(root)).toHaveLength(1);
    socket.deliver({
      type: "result",
      sessionId: "s1",
      turnId: "rigging",
      outcome: "error",
      isError: true,
      durationMs: 0,
      numTurns: 1,
      failure: { errorClass: "server_error", message: "No wind." },
    });
    const failed = buffer(root).messages.filter((m) => m.failure);
    expect(
      failed.map((m) => [m.turnId ?? m.streamTurnId, m.askUserExchanges]),
      "FAILURE_NOT_ON_THE_QUESTION",
    ).toEqual([["rigging", undefined]]);
  });

  for (const mode of ["prepend", "replace"] as const) {
    test(`${mode} moves an answered question out of its shell and keeps an approval of its turn`, () => {
      const { rows, request } = askVoyage("ask_user", false);
      unanswered(rows);
      const opened = openTail(rows);
      const { socket, root } = opened;
      socket.deliver(request);
      socket.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "crossing",
        toolUseId: "wax-1",
        toolName: "Write",
        input: { file_path: "wax.md" },
      });
      const chat = root.stores.chat.getState();
      chat.submitAskUserAnswers("s1", "sail", { "Which harbour first?": "Pylos" });
      const answered = questions(root)[0]!;
      expect(answered.answers).toBeDefined();
      socket.deliver(olderReply(opened, mode, rows));
      const start = buffer(root).historyPage?.startIndex ?? 0;
      expect(questions(root), "ONE_ANSWERED_ASK").toEqual([answered]);
      expect(buffer(root).messages[150 - start]!.askUserExchanges?.[0]).toBe(answered);
      expect(
        buffer(root).messages.flatMap((m) =>
          m.toolCalls.filter((t) => t.status === "pending_approval").map((t) => t.id),
        ),
        "APPROVAL_KEPT",
      ).toEqual(["wax-1"]);
    });
  }

  test("a replacement with no answer and no tool yet keeps the question on screen", () => {
    const { rows, request } = askVoyage("ask_user", true);
    unanswered(rows);
    const opened = openTail(rows);
    const { socket, root } = opened;
    socket.deliver(request);
    const [asked] = questions(root);
    expect(asked).toBeDefined();
    const prompts = rows.map((_, i): SessionHistoryMessage => ({
      role: "user",
      content: `Row on ${i}`,
      toolCalls: [],
    }));
    socket.deliver(olderReply(opened, "replace", prompts));
    expect(questions(root), "UNPUBLISHED_ASK_STAYS").toEqual([asked!]);
    expect(buffer(root).askUser, "SLOT_IS_THE_CARD").toBe(questions(root)[0]!);
  });

  // A replacement is the host's account of a completed turn, so only a prepend keeps this.
  for (const [end, result] of [
    [
      "failure",
      {
        outcome: "error",
        isError: true,
        failure: { errorClass: "server_error", message: "No wind." },
      },
    ],
    ["timeout", { outcome: "cancelled", outcomeDetail: "host_timeout", isError: false }],
  ] as const) {
    test(`prepend keeps the ${end} its turn put on a paged question's shell`, () => {
      const { rows, request } = askVoyage("ask_user", false);
      unanswered(rows);
      const opened = openTail(rows);
      const { socket, root } = opened;
      socket.deliver(request);
      socket.deliver({
        type: "result",
        sessionId: "s1",
        turnId: "crossing",
        durationMs: 0,
        numTurns: 1,
        ...result,
      });
      const ends = () => buffer(root).messages.filter((m) => m.failure || m.runtimeNotice).length;
      expect(ends(), "TURN_END_DRAWN").toBe(1);
      socket.deliver(olderReply(opened, "prepend", rows));
      expect(ends(), "TURN_END_KEPT").toBe(1);
      expect(questions(root), "ONE_BOUND_ASK").toHaveLength(1);
    });
  }

  for (const mode of ["prepend", "replace"] as const) {
    test(`${mode} keeps a saved deferral when the last request was direct`, () => {
      const { rows } = askVoyage("ask_user", true);
      const opened = openTail();
      const { socket, root } = opened;
      socket.deliver(requestFrame("ask_user", "sail", "crossing"));
      socket.deliver(olderReply(opened, mode, rows));
      expect(questions(root)).toHaveLength(1);
      expect(questions(root)[0], "NO_DIRECT_AFTER_DEFERRAL").toMatchObject({
        turnId: "crossing",
        deferred: true,
        terminal: true,
      });
      expect(buffer(root).askUser).toBe(questions(root)[0]);
    });

    test(`${mode} preserves a receipt and a closed question while the page is in flight`, () => {
      const { rows, request } = askVoyage("ask_user", true);
      const opened = openTail();
      const { socket, root } = opened;
      socket.deliver(request);
      socket.deliver({ ...request, requestId: "reef" });
      rows[150]!.toolCalls.push({ ...rows[150]!.toolCalls[0]!, id: "reef" });
      const reply = olderReply(opened, mode, rows);
      const chat = root.stores.chat.getState();
      chat.submitAskUserAnswers("s1", "sail", { "Which harbour first?": "Pylos" });
      chat.answeredAwaiting("s1", "sail");
      chat.endAwaitingQuestions("s1");
      chat.clearAskUser("s1");
      const prior = questions(root);
      expect(prior[0]!.answers).toBeDefined();
      expect(prior[1]!.cancelled).toBe(true);
      socket.deliver(reply);
      expect(questions(root), "NO_REOPEN_AFTER_SETTLEMENT").toEqual(prior);
      expect(buffer(root).askUser).toBeNull();
    });

    test(`${mode} keeps an earlier use of the tool id distinct through re-send and settlement`, () => {
      const { rows, request } = askVoyage("ask_user", true);
      rows[120] = rows[150]!;
      rows[121] = { ...rows[121]!, turnId: "previous" };
      const opened = openTail();
      const { socket, root } = opened;
      socket.deliver(request);
      const other = root.stores.chat.getState();
      other.setMessages("s2", [buffer(root).messages[0]!]);
      other.setAskUserRequest("s2", "sail", [], "another-crossing");
      other.deferAskExchange("s2", "sail", true);
      const peer = root.stores.chat.getState().buffers.s2!;
      expect(peer.askUser?.awaiting).toBe(true);
      socket.deliver(olderReply(opened, mode, rows));
      socket.deliver(request);
      const [old, current] = questions(root);
      expect(old, "REUSED_ID_STAYS_ENDED").toMatchObject({ terminal: true, deferred: true });
      expect(old!.turnId).toBeUndefined();
      expect(current).toMatchObject({ turnId: "crossing", awaiting: true });
      const chat = root.stores.chat.getState();
      chat.submitAskUserAnswers("s1", "sail", { "Which harbour first?": "Pylos" });
      chat.answeredAwaiting("s1", "sail");
      expect(questions(root)).toHaveLength(2);
      expect(questions(root)[0], "RECEIPT_ONLY_ON_CURRENT_TURN").toBe(old!);
      expect(questions(root)[1]!.answers).toBeDefined();
      expect(root.stores.chat.getState().buffers.s2).toBe(peer);
    });
  }

  test("replacement without the live tool keeps the pending card off a conflicting turn or kind", () => {
    const { rows, request } = askVoyage("ask_user", true);
    rows[151] = { ...rows[151]!, turnId: "previous" };
    rows[170] = askVoyage("ask_user_rank", true).rows[150]!;
    rows[299] = { ...rows[299]!, content: "A new closing step" };
    const opened = openTail();
    const { root, socket } = opened;
    socket.deliver(request);
    const before = questions(root)[0]!;
    socket.deliver(olderReply(opened, "replace", rows));
    expect(
      questions(root).map((q) => q.turnId),
      "NO_WRONG_TURN_OR_KIND",
    ).toEqual([undefined, undefined, "crossing"]);
    expect(questions(root).at(-1)).toBe(before);
  });

  test("reconnecting with a live tail does not duplicate its provisional card on a split replay", () => {
    const { rows, request } = askVoyage("ask_user", true);
    const { root, socket } = openTail();
    socket.deliver({
      type: "text_delta",
      sessionId: "s1",
      turnId: "rigging",
      text: "Checking the ropes.",
    });
    root.connection.flushChatDeltas();
    socket.deliver(request);
    expect(questions(root)[0]?.awaiting).toBe(true);
    rows.push({ role: "assistant", content: "Checking the ropes.", toolCalls: [] });
    const next = reconnect(root, socket, true);
    next.deliver({ type: "session_history", sessionId: "s1", messages: rows.slice(0, 200) });
    next.deliver({
      type: "session_history",
      sessionId: "s1",
      append: true,
      messages: rows.slice(200),
    });
    next.deliver(request);
    expect(questions(root), "ONE_ASK_ON_PARTIAL_RECONNECT").toHaveLength(1);
    expect(buffer(root).messages[150]!.askUserExchanges![0]!.awaiting).toBe(true);
    expect(buffer(root).messages.at(-1)!.content).toBe("Checking the ropes.");
  });

  test("replacement with the direct result also settles the composer slot", () => {
    const { rows, request } = askVoyage("ask_user", false);
    rows[150]!.toolCalls[0]!.output = JSON.stringify({
      answers: { "Which harbour first?": "Pylos" },
    });
    const opened = openTail();
    const { root, socket } = opened;
    socket.deliver(request);
    socket.deliver(olderReply(opened, "replace", rows));
    expect(questions(root)[0]!.answers).toEqual({ "Which harbour first?": "Pylos" });
    expect(buffer(root).askUser?.answers, "NO_STALE_DIRECT_SLOT").toEqual(
      questions(root)[0]!.answers,
    );
  });

  test("a re-send leaves another turn's late answer intact", () => {
    const { rows, request } = askVoyage("ask_user", true);
    rows[120] = rows[150]!;
    rows[121] = { ...rows[121]!, turnId: "previous" };
    rows[122] = {
      role: "user",
      source: "ask_answer",
      content: askAnswerMessage("sail", { kind: "ask_user", answers: { q1: "Pylos" } }),
      toolCalls: [],
    };
    const opened = openTail();
    const { root, socket } = opened;
    socket.deliver(request);
    socket.deliver(olderReply(opened, "prepend", rows));
    expect(questions(root)[0]!.answers).toBeDefined();
    socket.deliver(request);
    expect(
      buffer(root).messages.filter((m) => m.source === "ask_answer"),
      "EARLIER_ANSWER_RETAINED",
    ).toHaveLength(1);
    expect(questions(root)[0]!.answers).toBeDefined();
    expect(questions(root)[1]!.awaiting).toBe(true);
  });

  test("an acknowledged answer and its published turn leave one message on replacement", () => {
    const { rows, request } = askVoyage("ask_user", true);
    rows.push(
      {
        role: "user",
        source: "ask_answer",
        content: askAnswerMessage("sail", { kind: "ask_user", answers: { q1: "Pylos" } }),
        toolCalls: [],
      },
      { role: "assistant", content: "Pylos it is.", toolCalls: [] },
    );
    const opened = openTail();
    const { root, socket } = opened;
    socket.deliver(request);
    const reply = olderReply(opened, "replace", rows);
    const chat = root.stores.chat.getState();
    chat.submitAskUserAnswers("s1", "sail", { "Which harbour first?": "Pylos" });
    chat.answeredAwaiting("s1", "sail");
    socket.deliver({ ...reply, totalMessages: rows.length });
    const notes = buffer(root).messages.filter((m) => m.source === "ask_answer");
    expect(notes, "ONE_LATE_ANSWER_MESSAGE").toHaveLength(1);
    expect(notes[0]!.content).toBe(rows[300]!.content);
    expect(questions(root)).toHaveLength(1);
  });

  test("a late answer in the replaced range settles the recovered question", () => {
    const { rows, request } = askVoyage("ask_user", true);
    rows[152] = {
      role: "user",
      source: "ask_answer",
      content: askAnswerMessage("sail", { kind: "ask_user", answers: { q1: "Pylos" } }),
      toolCalls: [],
    };
    const opened = openTail();
    const { root, socket } = opened;
    socket.deliver(request);
    socket.deliver(olderReply(opened, "replace", rows));
    expect(questions(root)).toHaveLength(1);
    expect(questions(root)[0]!.answers).toEqual({ "Which harbour first?": "Pylos" });
    expect(buffer(root).askUser?.awaiting, "NO_STALE_AWAITING_SLOT").toBeFalsy();
  });
});

for (const mode of ["prepend", "replace"] as const) {
  test(`older ${mode} leaves an idle chat idle and a failed turn retryable`, () => {
    const failure = {
      ...voyage[299]!,
      turnId: "crossing",
      retryOfTurnId: "crossing",
      failure: { errorClass: "server_error", message: "No wind." },
    };
    const messages = voyage.with(299, failure);
    const opened = openTail(messages);
    const { socket, root } = opened;
    socket.deliver(olderReply(opened, mode, messages));
    expect(buffer(root).messages).toHaveLength(mode === "prepend" ? 200 : 300);
    expect(root.connection.retryTurn("crossing")).toBe("sent");
    expect(socket.frames().filter((f) => f.type === "retry_turn")).toHaveLength(1);
    expect(root.stores.chat.getState().runStates.s1).toBeUndefined();
  });

  test(`older ${mode} preserves a queue note and ignores an obsolete reply`, () => {
    const opened = openTail();
    const { socket, root } = opened;
    const reply = olderReply(opened, mode);
    socket.deliver({
      type: "status",
      sessionId: "s1",
      status: "queued",
      detail: "Waiting for wind",
    });
    socket.deliver({ ...reply, pageId: opened.page.pageId });
    expect(buffer(root).messages).toHaveLength(100);
    socket.deliver(reply);
    const state = root.stores.chat.getState();
    expect(state.queueNotes.s1).toBe("Waiting for wind");
    expect(state.runStates.s1).toBe("queued");
    expect(state.historySettles.s1).toBe(1);
  });

  test(`older ${mode} preserves an actual stream and its next delta`, () => {
    const opened = openTail();
    const { socket, root } = opened;
    const reply = olderReply(opened, mode);
    socket.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    socket.deliver({ type: "text_delta", sessionId: "s1", text: "Sail " });
    socket.deliver(reply);
    expect(root.stores.chat.getState().runStates.s1).toBe("streaming");
    expect(buffer(root).isStreaming).toBe(true);
    socket.deliver({ type: "text_delta", sessionId: "s1", text: "for Ithaca." });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(buffer(root).messages.at(-1)?.content).toBe("Sail for Ithaca.");
    expect(root.stores.chat.getState().runStates.s1).toBeUndefined();
  });
}

test("a disconnected older reply cannot restart a settled chat", () => {
  const opened = openTail();
  const { socket, root } = opened;
  const reply = olderReply(opened, "prepend");
  socket.drop();
  socket.deliver(reply);
  expect(root.stores.chat.getState().runStates.s1).toBeUndefined();
  expect(buffer(root).messages).toHaveLength(100);
});

test("unnegotiated history stays a legacy full replay", () => {
  const { root, socket } = pagedSession(false);
  expect(resumeFrame(socket)).toEqual({ type: "session_resume", sessionId: "s1" });
  socket.deliver({ type: "session_history", sessionId: "s1", messages: voyage });
  expect(buffer(root).messages).toHaveLength(300);
});

test("an unlabelled tracker waits for the first prompt instead of naming a partial tail", () => {
  const { root, socket, earlier, page } = openTail();
  const label = () => trackerLabel("s1", undefined, root.stores.chat.getState());
  expect(label()).toBe("Untitled");
  earlier();
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    startIndex: 0,
    chunkIndex: 0,
    hasMore: false,
    messages: voyage,
  });
  expect(label()).toBe("Ithaca 0");
});

test("older chunks publish exactly once, preserving live replies and pending approvals", () => {
  const { root, socket, page, earlier } = openTail();
  const chat = root.stores.chat.getState();
  chat.startAssistantMessage("s1");
  chat.appendText("s1", SIRENS);
  socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "sail",
    toolUseId: "rope",
    toolName: "Bash",
    input: { command: "sail" },
    kind: "command",
  });
  expect(earlier()).toBe(true);
  const request = resumeFrame(socket);
  expect(request).toMatchObject({ beforeIndex: 200, rangeDigest: page.rangeDigest });
  expect(request.pageId).not.toBe(page.pageId);
  const part = {
    ...page,
    pageId: request.pageId,
    mode: "prepend",
    rangeDigest: "b".repeat(64),
    startIndex: 100,
    chunkIndex: 100,
    messages: voyage.slice(100, 150),
  };
  socket.deliver(part);
  expect(buffer(root).messages).toHaveLength(101);
  chat.appendText("s1", " Ithaca");
  const live = buffer(root).messages.at(-1)!;
  expect(live.toolCalls[0]?.status).toBe("pending_approval");
  const end = { ...part, append: true, chunkIndex: 150, messages: voyage.slice(150, 200) };
  socket.deliver(end);
  socket.deliver(end);
  socket.deliver(page);
  expect(
    buffer(root)
      .messages.slice(0, -1)
      .map((m) => m.content),
  ).toEqual(voyage.slice(100).map((m) => m.content));
  expect(buffer(root).messages.at(-1)).toBe(live);
  expect(buffer(root).isStreaming).toBe(true);
  expect(root.stores.chat.getState().historySettles.s1).toBe(1);
});

test("an interrupted page and a retired socket cannot prove a prefix on mid-turn reconnect", () => {
  const { root, socket, page, earlier } = openTail();
  const chat = root.stores.chat.getState();
  chat.startAssistantMessage("s1");
  chat.appendText("s1", SIRENS);
  const old = buffer(root).messages.at(-1)!;
  expect(earlier()).toBe(true);
  const part = {
    ...page,
    pageId: resumeFrame(socket).pageId,
    mode: "prepend",
    startIndex: 100,
    chunkIndex: 100,
    messages: voyage.slice(100, 150),
  };
  socket.deliver(part);
  const next = reconnect(root, socket, true);
  expect(resumeFrame(next)).toEqual({ type: "session_resume", sessionId: "s1" });
  socket.deliver({ ...part, append: true, chunkIndex: 150, messages: voyage.slice(150, 200) });
  expect(buffer(root).messages).toHaveLength(101);
  const full = { type: "session_history", sessionId: "s1", messages: voyage.slice(0, 125) };
  next.deliver(full);
  next.deliver({ ...full, append: true, messages: voyage.slice(125) });
  next.deliver({ type: "status", sessionId: "s1", status: "thinking" });
  expect(buffer(root).messages).toHaveLength(301);
  expect(buffer(root).messages.at(-1)).toMatchObject({ id: old.id, content: SIRENS });
  expect(buffer(root).historyPage).toBeUndefined();
  expect(buffer(root).isStreaming).toBe(true);
});

test("a gap requests one bound replacement and rejects obsolete chunks, stale edits and duplicates", () => {
  const { root, socket, page, earlier } = openTail();
  expect(earlier()).toBe(true);
  expect(earlier()).toBe(false);
  const request = resumeFrame(socket);
  const part = {
    ...page,
    pageId: request.pageId,
    mode: "prepend",
    startIndex: 100,
    chunkIndex: 100,
    messages: voyage.slice(100, 150),
  };
  socket.deliver(part);
  socket.deliver({ ...part, append: true, chunkIndex: 151, messages: voyage.slice(151, 200) });
  const replacement = resumeFrame(socket);
  expect(replacement.pageId).not.toBe(request.pageId);
  expect(replacement.beforeIndex).toBe(200);
  expect(replacement.rangeDigest).toBeUndefined();
  socket.deliver({ ...part, append: true, chunkIndex: 150, messages: voyage.slice(150, 200) });
  expect(buffer(root).messages).toHaveLength(100);
  const changed = voyage.with(216, { ...voyage[216]!, content: "Sail to Ithaca" });
  const reset = {
    ...page,
    pageId: replacement.pageId,
    startIndex: 0,
    chunkIndex: 0,
    hasMore: false,
    messages: changed,
  };
  socket.deliver(reset);
  socket.deliver(reset);
  expect(buffer(root).messages.map((m) => m.content)).toEqual(changed.map((m) => m.content));
  expect(buffer(root).historyPage).toBeUndefined();
  expect(root.stores.chat.getState().runStates.s1).toBeUndefined();
  expect(root.stores.chat.getState().historySettles.s1).toBe(1);
});

test("changing sessions or dropping an account invalidates an older request", async () => {
  const { root, socket, page, earlier } = openTail();
  earlier();
  const part = {
    ...page,
    pageId: resumeFrame(socket).pageId,
    mode: "prepend",
    startIndex: 100,
    chunkIndex: 100,
    messages: voyage.slice(100, 200),
  };
  root.stores.chat.getState().setActiveSession("s2");
  socket.deliver(part);
  expect(buffer(root).messages).toHaveLength(100);
  root.stores.chat.getState().setActiveSession("s1");
  expect(earlier()).toBe(true);
  const later = { ...part, pageId: resumeFrame(socket).pageId };
  await root.authLock.expire();
  root.authLock.dropContext();
  socket.deliver(later);
  root.connection.handleServerMessage(JSON.parse(JSON.stringify(later)));
  expect(root.stores.chat.getState().buffers.s1).toBeUndefined();
});

test("a stale range replacement during a turn preserves the pending card's live binding", () => {
  const { root, socket, page, earlier } = openTail();
  const chat = root.stores.chat.getState();
  chat.startAssistantMessage("s1");
  chat.appendText("s1", SIRENS);
  socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "sail",
    toolUseId: "rope",
    toolName: "Bash",
    input: { command: "sail" },
    kind: "command",
  });
  const live = buffer(root).messages.at(-1)!;
  expect(live.toolCalls[0]?.status).toBe("pending_approval");
  earlier();
  const changed = voyage.with(216, { ...voyage[216]!, content: "Sail to Ithaca" });
  changed.push({ role: "assistant", content: SIRENS, toolCalls: [] });
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    totalMessages: changed.length,
    startIndex: 0,
    chunkIndex: 0,
    hasMore: false,
    messages: changed,
  });
  expect(buffer(root).messages).toHaveLength(301);
  expect(buffer(root).messages[216]?.content).toBe("Sail to Ithaca");
  expect(buffer(root).messages.at(-1)?.toolCalls).toEqual(live.toolCalls);
  expect(buffer(root).isStreaming).toBe(true);
});

test("#6832 an older page keeps the saved steps of a running reply and what is not saved", () => {
  const { root, socket, page, earlier } = openTail();
  const chat = root.stores.chat.getState();
  chat.addUserMessage("s1", "Set sail");
  chat.startAssistantMessage("s1");
  chat.appendText("s1", "Hull. Row. ");
  earlier();
  const said = (role: "user" | "assistant", content: string) => ({ role, content, toolCalls: [] });
  const saved = [
    ...voyage,
    said("user", "Set sail"),
    said("assistant", "Oars. "),
    said("assistant", "Wax. "),
  ];
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    totalMessages: saved.length,
    startIndex: 0,
    chunkIndex: 0,
    hasMore: false,
    messages: saved,
  });
  expect(
    buffer(root)
      .messages.slice(300)
      .map((m) => m.content),
    "OLDER_PAGE_STEPS",
  ).toEqual(["Set sail", "Oars. ", "Wax. Hull. Row. "]);
  expect(buffer(root).isStreaming).toBe(true);
});

test("a failed older read can be retried without accepting the first response", () => {
  const { root, socket, page, earlier } = openTail();
  earlier();
  const stale = resumeFrame(socket);
  socket.deliver({
    type: "error",
    code: "SESSION_LOAD_ERROR",
    sessionId: "s1",
    message: "Try again",
  });
  expect(buffer(root).historyPage?.status).toBe("failed");
  expect(earlier()).toBe(true);
  const part = {
    ...page,
    pageId: stale.pageId,
    mode: "prepend",
    startIndex: 100,
    chunkIndex: 100,
    messages: voyage.slice(100, 200),
  };
  socket.deliver(part);
  expect(buffer(root).messages).toHaveLength(100);
  socket.deliver({ ...part, pageId: resumeFrame(socket).pageId });
  expect(buffer(root).messages).toHaveLength(200);
});

for (const delay of [19_000, 21_000]) {
  test(`older replies after ${delay} ms each can reach the first message without retries`, () => {
    vi.useFakeTimers();
    const opened = openTail();
    const { socket, root } = opened;
    const reply = { ...olderReply(opened, "prepend"), rangeDigest: "b".repeat(64) };
    for (const start of [100, 0]) {
      const read = resumeFrame(socket);
      expect(read.beforeIndex).toBe(start + 100);
      vi.advanceTimersByTime(Math.min(delay, 19_999));
      expect(buffer(root).historyPage?.status).toBe("loading");
      if (delay > 20_000) {
        vi.advanceTimersByTime(1);
        expect(buffer(root).historyPage?.status).toBe("failed");
        vi.advanceTimersByTime(delay - 20_000);
      }
      expect(resumeFrame(socket).pageId).toBe(read.pageId);
      const frame = {
        ...reply,
        pageId: read.pageId,
        startIndex: start,
        chunkIndex: start,
        hasMore: start > 0,
        messages: voyage.slice(start, start + 100),
      };
      socket.deliver(frame);
      socket.deliver(frame);
      expect(buffer(root).messages).toHaveLength(300 - start);
      if (start) {
        expect(buffer(root).historyPage?.status).toBeUndefined();
        expect(
          root.connection.send({
            type: "session_resume",
            sessionId: "s1",
            beforeIndex: start,
            limit: 100,
          }),
        ).toBe(true);
        expect(resumeFrame(socket).rangeDigest).toBe(reply.rangeDigest);
      }
    }
    expect(buffer(root).historyPage).toBeUndefined();
    expect(buffer(root).messages.map((m) => m.content)).toEqual(voyage.map((m) => m.content));
    expect(socket.frames().filter((f) => f.type === "session_resume")).toHaveLength(3);
    expect(root.stores.chat.getState().runStates.s1).toBeUndefined();
  });
}

test("Retry supersedes an unanswered older request at the same verified range", () => {
  vi.useFakeTimers();
  const opened = openTail();
  const { root, socket, earlier, page } = opened;
  const stale = olderReply(opened, "prepend");
  vi.advanceTimersByTime(60_000);
  expect(buffer(root).historyPage?.status).toBe("failed");
  expect(resumeFrame(socket).pageId).toBe(stale.pageId);
  expect(earlier()).toBe(true);
  const retry = resumeFrame(socket);
  expect(retry).toMatchObject({ beforeIndex: 200, rangeDigest: page.rangeDigest });
  expect(retry.pageId).not.toBe(stale.pageId);
  socket.deliver(stale);
  expect(buffer(root).historyPage?.status).toBe("loading");
  expect(buffer(root).messages).toHaveLength(100);
  vi.advanceTimersByTime(21_000);
  socket.deliver({ ...stale, pageId: retry.pageId });
  expect(buffer(root).messages).toHaveLength(200);
});

for (const mode of ["prepend", "replace"] as const) {
  test(`a late ${mode} keeps the current run state and live text`, () => {
    vi.useFakeTimers();
    const opened = openTail();
    const { socket, root } = opened;
    const reply = olderReply(opened, mode);
    socket.deliver({ type: "status", sessionId: "s1", status: "thinking" });
    socket.deliver({ type: "text_delta", sessionId: "s1", text: "Sail " });
    vi.advanceTimersByTime(21_000);
    socket.deliver(reply);
    expect(buffer(root).messages).toHaveLength(301 - reply.startIndex);
    expect(root.stores.chat.getState().runStates.s1).toBe("streaming");
    socket.deliver({ type: "text_delta", sessionId: "s1", text: "for Ithaca." });
    expect(buffer(root).messages.at(-1)?.content).toBe("Sail for Ithaca.");
  });

  test(`a late chunked ${mode} keeps an exchange completed while waiting`, () => {
    vi.useFakeTimers();
    const opened = openTail();
    const { root, socket } = opened;
    const chat = root.stores.chat.getState();
    chat.addUserMessage("s1", "Where next?");
    chat.startAssistantMessage("s1", "sail");
    const reply = olderReply(opened, mode);
    chat.appendText("s1", "Sail home.");
    chat.finishAssistantMessage("s1");
    vi.advanceTimersByTime(21_000);
    expect(buffer(root).historyPage?.status).toBe("failed");
    socket.deliver({ ...reply, messages: reply.messages.slice(0, 40) });
    expect(buffer(root).historyPage).toMatchObject({
      status: "loading",
      progress: { received: 40, total: reply.messages.length },
    });
    vi.advanceTimersByTime(19_999);
    expect(buffer(root).messages).toHaveLength(102);
    socket.deliver({
      ...reply,
      append: true,
      chunkIndex: reply.startIndex + 40,
      messages: reply.messages.slice(40),
    });
    expect(buffer(root).messages.map((m) => m.content)).toEqual([
      ...voyage.slice(reply.startIndex).map((m) => m.content),
      "Where next?",
      "Sail home.",
    ]);
    expect(buffer(root).isStreaming).toBe(false);
    expect(root.stores.chat.getState().runStates.s1).toBeUndefined();
  });
}

test("silence after a late first chunk still discards the incomplete older page", () => {
  vi.useFakeTimers();
  const opened = openTail();
  const { socket, root } = opened;
  const reply = olderReply(opened, "prepend");
  vi.advanceTimersByTime(21_000);
  socket.deliver({ ...reply, messages: voyage.slice(100, 140) });
  expect(buffer(root).historyPage?.progress?.received).toBe(40);
  vi.advanceTimersByTime(20_000);
  expect(buffer(root).historyPage?.status).toBe("failed");
  expect(buffer(root).historyPage?.progress).toBeUndefined();
  socket.deliver({ ...reply, append: true, chunkIndex: 140, messages: voyage.slice(140, 200) });
  expect(buffer(root).messages).toHaveLength(100);
  expect(resumeFrame(socket).pageId).toBe(reply.pageId);
});

for (const boundary of ["disconnect", "session", "eviction", "account", "refusal"] as const) {
  test(`a late first frame stays obsolete after ${boundary}`, async () => {
    vi.useFakeTimers();
    const opened = openTail();
    const { socket, root } = opened;
    const reply = olderReply(opened, "prepend");
    vi.advanceTimersByTime(21_000);
    expect(buffer(root).historyPage?.status).toBe("failed");
    const chat = root.stores.chat;
    if (boundary === "disconnect") socket.drop();
    if (boundary === "session") {
      chat.getState().setActiveSession("s2");
      chat.getState().setActiveSession("s1");
    }
    if (boundary === "eviction") {
      // Even if the exact range object comes back, the read was retired.
      const saved = buffer(root);
      chat.setState({ buffers: {} });
      chat.setState({ buffers: { s1: saved } });
    }
    if (boundary === "account") {
      await root.authLock.expire();
      root.authLock.dropContext();
    }
    if (boundary === "refusal")
      socket.deliver({
        type: "error",
        code: "SESSION_LOAD_ERROR",
        sessionId: "s1",
        message: "Try again",
      });
    socket.deliver(reply);
    root.connection.handleServerMessage(JSON.parse(JSON.stringify(reply)));
    if (boundary === "account") expect(buffer(root)).toBeUndefined();
    else expect(buffer(root).messages).toHaveLength(100);
  });
}

test("a slow replacement stays live on contiguous chunks and publishes atomically", () => {
  vi.useFakeTimers();
  const { root, socket, earlier, page } = openTail();
  earlier();
  const pageId = resumeFrame(socket).pageId;
  for (let at = 0; at < 300; at += 50) {
    vi.advanceTimersByTime(4_000);
    expect(buffer(root).messages).toHaveLength(100);
    socket.deliver({
      ...page,
      pageId,
      startIndex: 0,
      hasMore: false,
      chunkIndex: at,
      append: at > 0,
      messages: voyage.slice(at, at + 50),
    });
  }
  expect(buffer(root).messages).toHaveLength(300);
  expect(buffer(root).historyPage).toBeUndefined();
});

test("only accepted chunks renew the page deadline and advance its visible count", () => {
  vi.useFakeTimers();
  const { root, socket, earlier, page } = openTail();
  earlier();
  const part = {
    ...page,
    pageId: resumeFrame(socket).pageId,
    mode: "prepend",
    startIndex: 100,
    chunkIndex: 100,
    messages: voyage.slice(100, 140),
  };
  vi.advanceTimersByTime(15_000);
  socket.deliver(part);
  expect(buffer(root).historyPage?.progress).toEqual({ received: 40, total: 100 });
  vi.advanceTimersByTime(19_999);
  socket.deliver({ ...part, pageId: page.pageId });
  expect(buffer(root).historyPage?.status).toBe("loading");
  vi.advanceTimersByTime(1);
  expect(buffer(root).historyPage?.status).toBe("failed");
  expect(buffer(root).historyPage?.progress).toBeUndefined();
  expect(buffer(root).messages).toHaveLength(100);
});

test("the cold restoration deadline also follows verified page progress", () => {
  vi.useFakeTimers();
  const { root, socket } = pagedSession();
  const pageId = resumeFrame(socket).pageId;
  for (let at = 200; at < 300; at += 20) {
    vi.advanceTimersByTime(5_000);
    socket.deliver({
      type: "session_history",
      sessionId: "s1",
      pageId,
      mode: "replace",
      totalMessages: 300,
      startIndex: 200,
      chunkIndex: at,
      append: at > 200,
      hasMore: true,
      rangeDigest: "a".repeat(64),
      messages: voyage.slice(at, at + 20),
    });
  }
  expect(root.stores.chat.getState().restoreFailures.s1).toBeUndefined();
  expect(buffer(root).messages).toHaveLength(100);
});

for (const variant of [
  "local exchange",
  "other client",
  "split answer",
  "streaming split",
  "unpublished",
  "distinct turn",
]) {
  test(`stale range reconciles a shifted ${variant} without cloning a turn`, () => {
    const { root, socket, earlier, page } = openTail();
    const chat = root.stores.chat.getState();
    const prompt = "Where next?";
    const user = { role: "user", content: prompt, toolCalls: [] };
    const answer = { role: "assistant", content: "Sail home.", turnId: "sail", toolCalls: [] };
    const other = { ...answer, turnId: "reef" };
    const split = [
      { role: "assistant", content: "Sail ", toolCalls: [] },
      { ...answer, content: "home." },
    ];
    const live = ["streaming split", "unpublished", "distinct turn"].includes(variant);
    const sent = variant === "other client" || variant === "distinct turn" ? [user, other] : [];
    if (variant === "local exchange") {
      chat.addUserMessage("s1", "/stats");
      chat.startAssistantMessage("s1");
      chat.setLocalExchange("s1", {
        id: "stats",
        command: "stats",
        prompt: "/stats",
        answer: [],
        context: "",
        saved: "unsaved",
      });
      chat.finishAssistantMessage("s1");
    }
    chat.addUserMessage("s1", prompt);
    chat.startAssistantMessage("s1", "sail");
    chat.appendText("s1", answer.content);
    if (!live) chat.finishAssistantMessage("s1");
    if (variant === "streaming split")
      socket.deliver({
        type: "tool_approval_request",
        sessionId: "s1",
        turnId: "sail",
        toolUseId: "rope",
        toolName: "Bash",
        input: { command: "sail" },
        kind: "command",
      });
    const tail = buffer(root).messages.at(-1)!;
    earlier();
    const saved = [...voyage, ...sent];
    const omitted = variant === "unpublished" || variant === "distinct turn";
    if (!omitted) saved.push(user, ...(variant.includes("split") ? split : [answer]));
    const header = {
      ...page,
      pageId: resumeFrame(socket).pageId,
      startIndex: 0,
      hasMore: false,
      totalMessages: saved.length,
    };
    socket.deliver({ ...header, chunkIndex: 0, messages: saved.slice(0, 100) });
    if (live) chat.appendText("s1", " Now.");
    socket.deliver({ ...header, chunkIndex: 100, append: true, messages: saved.slice(100) });
    const expected = [...saved, ...(omitted ? [user, answer] : [])]
      .slice(300)
      .map((m) => m.content);
    if (live) expected[expected.length - 1] += " Now.";
    expect(
      buffer(root)
        .messages.slice(300)
        .map((m) => m.content),
    ).toEqual(expected);
    if (!live) return;
    expect(buffer(root).isStreaming).toBe(true);
    expect(buffer(root).messages.at(-1)).toMatchObject({
      id: tail.id,
      isStreaming: true,
      toolCalls: tail.toolCalls,
    });
    chat.appendText("s1", " Aye.");
    expect(buffer(root).messages.at(-1)?.content).toBe(expected.at(-1) + " Aye.");
  });
}

for (const variant of [
  "completed",
  "completed during transfer",
  "prompt only during transfer",
  "unlabelled",
  "shifted split answer",
  "different turn",
  "different prompt",
  "different count",
  "different original",
  "unlabelled different answer",
  "streaming",
  "streaming different count",
]) {
  test(`stale range keeps a sent image preview only on its own prompt (${variant})`, () => {
    const { root, socket, earlier, page } = openTail();
    const chat = root.stores.chat.getState();
    const previewUrl = URL.createObjectURL(new Blob(["sail"]));
    const user = { role: "user", content: "Chart the harbour", attachmentCount: 1, toolCalls: [] };
    const turnId = variant.startsWith("unlabelled") ? undefined : "sail";
    const answer = { role: "assistant", content: "Sail home.", turnId, toolCalls: [] };
    chat.addUserMessage(
      "s1",
      user.content,
      "typed",
      [{ previewUrl, mediaType: "image/png" }],
      undefined,
      undefined,
      [permitImage],
    );
    const prompt = buffer(root).messages.at(-1)!;
    chat.startAssistantMessage("s1", turnId);
    chat.appendText("s1", answer.content);
    const streaming = variant.startsWith("streaming");
    const inTransit = variant.endsWith("during transfer");
    if (!streaming && !inTransit) chat.finishAssistantMessage("s1");

    const shifted = variant === "shifted split answer";
    const saved = [
      ...voyage,
      ...(shifted ? [user, { ...answer, turnId: "reef" }] : []),
      {
        ...user,
        content: variant === "different prompt" ? "Chart the shore" : user.content,
        attachmentCount: variant.endsWith("different count") ? 2 : 1,
        attachmentFiles:
          variant === "different original"
            ? [{ ...permitImage, fileId: "00000000-0000-4000-8000-000000000013" }]
            : variant === "unlabelled"
              ? undefined
              : [permitImage],
      },
      ...(shifted ? [{ role: "assistant", content: "Sail ", toolCalls: [] }] : []),
      {
        ...answer,
        turnId: variant === "different turn" ? "reef" : inTransit ? undefined : turnId,
        content: shifted
          ? "home."
          : variant.endsWith("different answer")
            ? "Wait."
            : answer.content,
      },
    ];
    const sent = variant === "prompt only during transfer" ? saved.slice(0, -1) : saved;
    earlier();
    const header = {
      ...page,
      pageId: resumeFrame(socket).pageId,
      startIndex: 0,
      hasMore: false,
      totalMessages: sent.length,
    };
    socket.deliver({ ...header, chunkIndex: 0, messages: sent.slice(0, 100) });
    expect(resolveObjectURL(previewUrl), "still drawn during staging").toBeDefined();
    if (inTransit) chat.finishAssistantMessage("s1");
    socket.deliver({ ...header, chunkIndex: 100, append: true, messages: sent.slice(100) });
    const rows = buffer(root).messages;
    expect(rows.map((m) => m.content)).toEqual(saved.map((m) => m.content));
    expect(buffer(root).isStreaming).toBe(streaming);
    if (variant.includes("different")) {
      expect(rows.flatMap((m) => m.attachments ?? [])).toEqual([]);
      expect(resolveObjectURL(previewUrl), "an unrelated row releases the preview").toBeUndefined();
      return;
    }
    expect(rows[shifted ? 302 : 300]).toMatchObject({
      id: prompt.id,
      timestamp: prompt.timestamp,
      attachments: prompt.attachments,
    });
    expect(rows.flatMap((m) => m.attachments ?? [])).toEqual([
      { previewUrl, mediaType: "image/png" },
    ]);
    expect(resolveObjectURL(previewUrl), "the retained preview still resolves").toBeDefined();
    if (streaming) chat.finishAssistantMessage("s1");
    socket.deliver({ type: "session_history", sessionId: "s1", messages: [] });
    socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(resolveObjectURL(previewUrl), "removing the row releases its URL").toBeUndefined();
  });
}

test("a turn that ends while the replacement is in transit keeps the unpublished exchange", () => {
  const { root, socket, earlier, page } = openTail();
  const chat = root.stores.chat.getState();
  chat.addUserMessage("s1", "Where next?");
  chat.startAssistantMessage("s1", "sail");
  earlier();
  const header = { ...page, pageId: resumeFrame(socket).pageId, startIndex: 0, hasMore: false };
  socket.deliver({ ...header, chunkIndex: 0, messages: voyage.slice(0, 100) });
  chat.appendText("s1", "Sail home.");
  chat.finishAssistantMessage("s1");
  socket.deliver({ ...header, chunkIndex: 100, append: true, messages: voyage.slice(100) });
  expect(
    buffer(root)
      .messages.slice(300)
      .map((m) => m.content),
  ).toEqual(["Where next?", "Sail home."]);
  expect(buffer(root).isStreaming).toBe(false);
});

test("older history cannot copy a live approval onto a previous use of the tool id", () => {
  const { root, socket, earlier, page } = openTail();
  const chat = root.stores.chat.getState();
  chat.startAssistantMessage("s1", "sail");
  chat.appendText("s1", SIRENS);
  socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "sail",
    toolUseId: "rope",
    toolName: "Bash",
    input: { command: "sail" },
    kind: "command",
  });
  const old = {
    ...voyage[1],
    turnId: "previous",
    toolCalls: [{ id: "rope", name: "Bash", input: { command: "moor" } }],
  };
  earlier();
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    startIndex: 0,
    chunkIndex: 0,
    hasMore: false,
    messages: [voyage[0], old, ...voyage.slice(2)],
  });
  expect(buffer(root).messages[1]!.toolCalls[0]?.status).toBe("complete");
  expect(buffer(root).messages.at(-1)!.toolCalls[0]?.status).toBe("pending_approval");
});

test("a restored approval remains on its turn shell when the replacement ends on its prompt", () => {
  const { root, socket, earlier, page } = openTail();
  const chat = root.stores.chat.getState();
  chat.addUserMessage("s1", "Where next?");
  socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "sail",
    toolUseId: "rope",
    toolName: "Bash",
    input: { command: "sail" },
    kind: "command",
  });
  const shell = buffer(root).messages.at(-1)!;
  expect(shell.turnShell).toBe(true);
  earlier();
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    startIndex: 0,
    chunkIndex: 0,
    totalMessages: 301,
    hasMore: false,
    messages: [...voyage, { role: "user", content: "Where next?", toolCalls: [] }],
  });
  expect(buffer(root).messages.at(-1)).toEqual(shell);
  expect(buffer(root).messages).toHaveLength(302);
});

test("a split answer that already published its pending step displays one bound tool", () => {
  const { root, socket, earlier, page } = openTail();
  const chat = root.stores.chat.getState();
  chat.addUserMessage("s1", "Where next?");
  chat.startAssistantMessage("s1", "sail");
  chat.appendText("s1", "Sail home.");
  socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "sail",
    toolUseId: "rope",
    toolName: "Bash",
    input: { command: "sail" },
    kind: "command",
  });
  const pending = buffer(root).messages.at(-1)!.toolCalls;
  earlier();
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    startIndex: 0,
    chunkIndex: 0,
    totalMessages: 303,
    hasMore: false,
    messages: [
      ...voyage,
      { role: "user", content: "Where next?", toolCalls: [] },
      {
        role: "assistant",
        content: "Sail ",
        toolCalls: [{ id: "rope", name: "Bash", input: { command: "sail" } }],
      },
      { role: "assistant", content: "home.", turnId: "sail", toolCalls: [] },
    ],
  });
  expect(buffer(root).messages.flatMap((m) => m.toolCalls)).toEqual(pending);
});

test("a stale replacement keeps streaming into the answer ahead of a queued follow-up", () => {
  const { root, socket, earlier, page } = openTail();
  const chat = root.stores.chat.getState();
  chat.addUserMessage("s1", "Where next?");
  chat.startAssistantMessage("s1", "sail");
  chat.appendText("s1", "Sail home.");
  chat.addUserMessage("s1", "With what wind?");
  earlier();
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    startIndex: 0,
    chunkIndex: 0,
    totalMessages: 301,
    hasMore: false,
    messages: [...voyage, { role: "user", content: "Where next?", toolCalls: [] }],
  });
  chat.appendText("s1", " Now.");
  expect(
    buffer(root)
      .messages.slice(300)
      .map((m) => m.content),
  ).toEqual(["Where next?", "Sail home. Now.", "With what wind?"]);
  expect(buffer(root).messages[299]?.content).toBe("Ithaca 299");
});

test("an older read keeps a pending card when history no longer has the attached answer", () => {
  const { root, socket, earlier, page } = openTail();
  socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "sail",
    toolUseId: "rope",
    toolName: "Bash",
    input: { command: "sail" },
    kind: "command",
  });
  const pending = buffer(root).messages.at(-1)!.toolCalls;
  expect(pending[0]?.approvalTurnId).toBe("sail");
  earlier();
  socket.deliver({
    ...page,
    pageId: resumeFrame(socket).pageId,
    startIndex: 0,
    chunkIndex: 0,
    totalMessages: 299,
    hasMore: false,
    messages: voyage.slice(0, -1),
  });
  expect(buffer(root).messages.flatMap((m) => m.toolCalls)).toEqual(pending);
});

/**
 * A chat takes the next message as soon as a turn's result is in. What the
 * host sent before it read that message is about the turn before it.
 */
describe("a question drawn on a running turn's empty answer (#6269)", () => {
  // The history a hello asks for is answered after the connect snapshot, so the
  // snapshot opens an empty answer and the question lands on it.
  const prompts = [voyage[0]!, { ...voyage[1]!, turnId: "earlier" }, voyage[2]!];
  const replay = (messages: SessionHistoryMessage[]) => ({
    type: "session_history",
    sessionId: "s1",
    messages,
  });
  const running = { type: "status", sessionId: "s1", status: "thinking", turnId: "crossing" };
  const drawn = (kind: Kind) => {
    const { socket, root } = pagedSession(false);
    const { rows, request } = askVoyage(kind, false);
    root.stores.chat.getState().setMessages("s1", []);
    socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
    socket.deliver(running);
    socket.deliver(request);
    const live = buffer(root).askUser!;
    expect(questions(root), "ONE_PENDING_CARD").toEqual([live]);
    expect(buffer(root).messages.at(-1)).toMatchObject({ role: "assistant", toolCalls: [] });
    const saved = (output?: string, asks = true) => {
      const tool = { ...rows[150]!.toolCalls[0]!, ...(output === undefined ? {} : { output }) };
      socket.deliver(replay([...prompts, { ...rows[150]!, toolCalls: [tool] }, rows[151]!]));
      if (asks) socket.deliver(request);
    };
    return { root, live, saved };
  };

  test.each([...KINDS])("%s keeps its unsent answer when its tool is saved", (kind) => {
    const { root, live, saved } = drawn(kind);
    saved();
    expect(questions(root)).toHaveLength(1);
    const owner = buffer(root).messages.find((m) => m.askUserExchanges?.length)!;
    expect(owner.toolCalls.map((t) => t.id)).toContain("sail");
    expect(owner.askUserExchanges![0], "KEEP_DRAFT_OWNER").toBe(live);
    expect(buffer(root).askUser).toBe(live);
    // Once on its tool, the saved row only teaches the binding, as before.
    saved();
    expect(questions(root)).toHaveLength(1);
  });

  test("a saved outcome replaces the pending card, and a deferral ends it", () => {
    const answered = drawn("ask_user");
    answered.saved(JSON.stringify({ answers: { "Which harbour first?": "Pylos" } }));
    expect(questions(answered.root)).toHaveLength(1);
    expect(questions(answered.root)[0]!.answers, "SAVED_ANSWER_WINS").toEqual({
      "Which harbour first?": "Pylos",
    });
    const deferred = drawn("ask_user");
    deferred.saved(JSON.stringify(ASK_DEFERRED_PAYLOAD), false);
    expect(questions(deferred.root)).toHaveLength(1);
    expect(questions(deferred.root)[0], "SAVED_DEFERRAL_WINS").toMatchObject({
      deferred: true,
      terminal: true,
    });
  });
});

describe("a message sent before the turn before it has closed", () => {
  const ANSWER = `${SIRENS} Landed.`;
  const of = (turnId: string, frame: object) => ({ ...frame, sessionId: "s1", turnId });
  const result = (turnId: string) =>
    of(turnId, {
      type: "result",
      outcome: "success",
      durationMs: 0,
      numTurns: 1,
      isError: false,
    });
  const LOADED = { type: "status", sessionId: "s1", status: "idle", detail: "Session loaded" };
  const HELD = { type: "session_history", sessionId: "s1", messages: history(ANSWER) };

  /** Turn t1 has its result, and the page has sent the next message on the same socket. */
  function sentNext() {
    const { root, socket } = running(SIRENS, true);
    socket.deliver(of("t1", { type: "status", status: "thinking" }));
    socket.deliver(of("t1", { type: "text_delta", text: " Landed." }));
    socket.deliver(result("t1"));
    const drafts = root.stores.drafts.getState();
    const requestId = "second";
    drafts.beginSend(
      {
        requestId,
        draftId: drafts.idFor("s1"),
        sessionId: "s1",
        text: "Note: Hold the oars",
        attachments: [],
        message: { type: "chat_message", sessionId: "s1", text: "Note: Hold the oars", requestId },
      },
      "Note: Hold the oars",
    );
    const chat = root.stores.chat.getState();
    chat.addUserMessage("s1", "Note: Hold the oars", "typed", undefined, { requestId });
    chat.startAssistantMessage("s1", undefined, requestId);
    return { root, socket };
  }
  function secondTurn(socket: Socket) {
    socket.deliver(of("t2", { type: "session_info", isNew: false, requestId: "second" }));
    socket.deliver(of("t2", { type: "text_delta", text: "Noted." }));
    socket.deliver(result("t2"));
    socket.deliver(of("t2", { type: "status", status: "idle", hostTurnComplete: true }));
  }
  const rows = (root: BrainUiRoot) => buffer(root).messages.map((m) => [m.role, m.content]);
  const WHOLE = [
    ["user", "Hold: Sail past the Sirens"],
    ["assistant", ANSWER],
    ["user", "Note: Hold the oars"],
    ["assistant", "Noted."],
  ];

  test.each([
    ["the closing status of the turn before", [of("t1", { type: "status", status: "idle" })]],
    [
      "the closing status of a cancelled turn before",
      [of("t1", { type: "status", status: "cancelled", requestId: "first" })],
    ],
    ["the answer to a history request", [HELD, LOADED]],
    [
      "the closing status, then the answer to a history request",
      [of("t1", { type: "status", status: "idle" }), HELD, LOADED],
    ],
  ])("%s leaves the message and its open reply", (_name, frames) => {
    const { root, socket } = sentNext();
    for (const frame of frames) socket.deliver(frame);
    expect(rows(root), "before the next turn").toEqual([...WHOLE.slice(0, 3), ["assistant", ""]]);
    expect(buffer(root).isStreaming, "the reply is still open").toBe(true);
    secondTurn(socket);
    expect(rows(root), "after it").toEqual(WHOLE);
    expect(buffer(root).isStreaming).toBe(false);
  });

  test.each([
    [
      "that names the message itself",
      [of("t2", { type: "status", status: "cancelled", requestId: "second" })],
    ],
    [
      "of the turn that writes it, its receipt unseen",
      [
        of("t2", { type: "text_delta", text: "Noted." }),
        of("t2", { type: "status", status: "idle" }),
      ],
    ],
    ["of a start the host cancelled", [{ type: "status", sessionId: "s1", status: "idle" }]],
    [
      "of its own turn",
      [
        of("t2", { type: "session_info", isNew: false, requestId: "second" }),
        of("t2", { type: "status", status: "idle" }),
      ],
    ],
  ])("an end %s closes its reply", (_name, frames) => {
    const { root, socket } = sentNext();
    for (const frame of frames) socket.deliver(frame);
    expect(buffer(root).isStreaming).toBe(false);
  });

  test("once the connection is lost, the host's history decides again", () => {
    const { root, socket } = sentNext();
    const next = reconnect(root, socket, true);
    next.deliver(HELD);
    next.deliver(LOADED);
    expect(rows(root)).toEqual(WHOLE.slice(0, 2));
    expect(buffer(root).isStreaming).toBe(false);
  });
});

/**
 * A page that opens during a turn reads history that stops before the turn's
 * reply, so the turn's end reads it again (#577). A backend can save the reply
 * later than that. The reply was drawn whole, and only this page shows it.
 */
describe("a page opened during a turn whose reply is saved late", () => {
  const TURN = { sessionId: "s1", turnId: "oar-turn" };
  const PROMPT = { role: "user", content: "Count the oars", toolCalls: [] };
  const TEXT = "Completed the count.";
  const CALL = { id: "oars-1", name: "Bash", input: { command: "count --oars" } };

  for (const approved of [true, false])
    for (const [saved, lagging] of [
      ["only its message", [PROMPT]],
      ["nothing of it", []],
    ] as const)
      test(`keeps the ${approved ? "approved" : "denied"} call and its reply when the host has ${saved}`, () => {
        globalThis.WebSocket = Socket as unknown as typeof WebSocket;
        const root = createBrainUiRoot({
          storage: null,
          config: { backendUrl: "https://ithaca-harbour.example" },
        });
        roots.push(root);
        root.connection.connect();
        const socket = Socket.instances.at(-1)!;
        socket.open();
        socket.deliver(ECHO_HOST_HELLO);
        root.stores.chat.getState().setActiveSession("s1");
        const resumes = () => socket.frames().filter((f) => f.type === "session_resume").length;
        const read = (messages: readonly unknown[]) => {
          socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
          socket.deliver({ type: "session_history", sessionId: "s1", messages });
        };
        const loaded = {
          type: "status",
          sessionId: "s1",
          status: "idle",
          detail: "Session loaded",
        };
        const rows = () =>
          buffer(root).messages.map(({ id, role, content, toolCalls }) => ({
            id,
            role,
            content,
            tools: toolCalls.map((t) => [t.id, t.status, t.output]),
          }));
        const call = () =>
          buffer(root)
            .messages.flatMap((m) => m.toolCalls)
            .find((t) => t.id === CALL.id)!;

        // The cold read joins the turn while its approval waits.
        read(lagging);
        socket.deliver({
          type: "tool_approval_request",
          ...TURN,
          toolUseId: CALL.id,
          toolName: CALL.name,
          input: CALL.input,
          kind: "command",
        });
        socket.deliver({
          type: "status",
          ...TURN,
          status: "thinking",
          detail: "Session in progress",
        });
        expect(call().status, "the restored request waits").toBe("pending_approval");
        const send = (message: ClientMessage) => root.connection.send(message);
        expect(replyToToolApproval(root, "s1", send, call(), approved)).toBe(true);
        const output = approved ? "Twenty oars." : "Denied by user";
        socket.deliver({
          type: "tool_result",
          ...TURN,
          toolUseId: CALL.id,
          output,
          isError: !approved,
        });
        socket.deliver({ type: "text_delta", ...TURN, text: TEXT });
        const asked = resumes();
        socket.deliver({
          type: "result",
          ...TURN,
          outcome: "success",
          isError: false,
          durationMs: 1,
          numTurns: 1,
        });
        expect(resumes() - asked, "the turn's end reads history once more").toBe(1);
        const drawn = rows();
        expect(drawn.at(-1)!.content).toBe(TEXT);
        expect(call().output).toBe(output);

        // The host answers before the backend has saved the reply.
        read(lagging);
        expect(rows(), "history alone does not take the reply").toEqual(drawn);
        socket.deliver(loaded);
        expect(rows(), "nor does the status that ends the read").toEqual(drawn);
        expect(buffer(root).isStreaming, "the reply stays ended").toBe(false);
        expect(resumes() - asked, "and nothing asks again").toBe(1);

        // Once saved, the host's copy takes its place.
        read([
          PROMPT,
          {
            role: "assistant",
            content: TEXT,
            toolCalls: [{ ...CALL, output, isError: !approved }],
          },
        ]);
        socket.deliver(loaded);
        expect(rows().map((m) => [m.role, m.content])).toEqual([
          ["user", PROMPT.content],
          ["assistant", TEXT],
        ]);
        expect(rows().flatMap((m) => m.tools.map(([id]) => id))).toEqual([CALL.id]);
      });

  const HALL = "Twenty oars lie in the hall.";
  const BEACH = " Two more lie on the beach.";
  const SHIP = " The last one is aboard.";
  const reply = (content: string, more: Partial<SessionHistoryMessage> = {}) => ({
    role: "assistant" as const,
    content,
    toolCalls: [],
    ...more,
  });
  const OWN = { turnId: TURN.turnId };
  const asRows = (texts: readonly string[]) => [PROMPT.content, ...texts];

  /** A page that opens the chat during its turn, draws `texts` and sees the turn cancelled.
   * `seen` are the steps saved when it opened. `call` is where it draws a call, if at all.
   * `end` has what else the turn's last frame says, and `ask` a question it asks before.
   * With `drop` the page reconnects below the first text. */
  function cancelledTurn(
    texts: readonly string[],
    seen: readonly SessionHistoryMessage[] = [],
    call?: "above" | "below",
    {
      end = {},
      ask,
      drop = false,
    }: {
      end?: { outcome?: "success"; outcomeDetail?: string };
      ask?: Kind;
      drop?: boolean;
    } = {},
  ) {
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://ithaca-harbour.example" },
    });
    roots.push(root);
    root.connection.connect();
    let socket = Socket.instances.at(-1)!;
    socket.open();
    socket.deliver(ECHO_HOST_HELLO);
    root.stores.chat.getState().setActiveSession("s1");
    const history = (messages: readonly unknown[], append?: true) =>
      socket.deliver({
        type: "session_history",
        sessionId: "s1",
        messages,
        ...(append ? { append } : {}),
      });
    const announce = () => socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
    const loaded = () =>
      socket.deliver({ type: "status", sessionId: "s1", status: "idle", detail: "Session loaded" });
    const resumes = () => socket.frames().filter((f) => f.type === "session_resume").length;
    const joins = () => {
      announce();
      history([PROMPT, ...seen]);
      socket.deliver({
        type: "status",
        ...TURN,
        status: "thinking",
        detail: "Session in progress",
      });
    };
    joins();
    const draws = (at: typeof call) => {
      if (!at || at !== call) return;
      const use = { ...TURN, toolUseId: CALL.id, toolName: CALL.name };
      socket.deliver({ type: "tool_use_start", ...use });
      socket.deliver({ type: "tool_use_complete", ...use, input: CALL.input });
      socket.deliver({ type: "tool_result", ...use, output: "Two oars.", isError: false });
    };
    draws("above");
    for (const [at, text] of texts.entries()) {
      if (drop && at === 1) {
        socket = reconnect(root, socket, true);
        joins();
      }
      socket.deliver({ type: "text_delta", ...TURN, text });
    }
    draws("below");
    if (ask) {
      const use = { ...TURN, toolUseId: "sail", toolName: TOOL[ask] };
      socket.deliver({ type: "tool_use_start", ...use });
      socket.deliver({ type: "tool_use_complete", ...use, input: INPUT[ask] });
      socket.deliver(requestFrame(ask, "sail", TURN.turnId));
    }
    const asked = resumes();
    if (!end.outcome) socket.deliver({ type: "status", ...TURN, status: "cancelled" });
    socket.deliver({
      type: "result",
      ...TURN,
      outcome: "cancelled",
      isError: false,
      durationMs: 1,
      numTurns: 1,
      ...end,
    });
    expect(resumes() - asked, "the turn's end reads history once more").toBe(1);
    const contents = () => buffer(root).messages.map((m) => m.content);
    // A call that comes first is drawn on the saved step, and text in a row of its own.
    const drawn = [...seen.map((m) => m.content), ...(texts.length ? [texts.join("")] : [])];
    expect(contents(), "the page drew the reply").toEqual(asRows(drawn));
    const calls = () =>
      buffer(root).messages.flatMap((m) => m.toolCalls.map((t) => [t.id, t.output]));
    if (call) expect(calls().at(ask ? -2 : -1), "and its call").toEqual([CALL.id, "Two oars."]);
    const drops = () => void (socket = reconnect(root, socket, true));
    const asks = () =>
      socket.deliver({ ...requestFrame("ask_user", "mast", "mast-turn"), awaiting: true });
    return { root, announce, history, loaded, contents, calls, drops, asks };
  }

  // A cancelled worker can stop before its backend has the last step (Claude keeps
  // an unfinished step nowhere, Pi is stopped after a second), and reports no failure.
  for (const [name, drawn, chunks, expected] of [
    ["its first step, named", [HALL, BEACH], [[PROMPT, reply(HALL, OWN)]], [HALL + BEACH]],
    ["its first step, unnamed", [HALL, BEACH], [[PROMPT, reply(HALL)]], [HALL + BEACH]],
    [
      "its first step, whose start the page missed",
      ["in the hall.", BEACH],
      [[PROMPT, reply(HALL, OWN)]],
      [HALL + BEACH],
    ],
    [
      "two of its three steps",
      [HALL, BEACH, SHIP],
      [[PROMPT, reply(HALL), reply(BEACH, OWN)]],
      [HALL, BEACH + SHIP],
    ],
    [
      "two of its three steps, the second of which the page saw in part",
      ["on the beach.", SHIP],
      [[PROMPT, reply(HALL), reply(BEACH, OWN)]],
      [HALL, BEACH + SHIP],
    ],
    [
      "two of its three steps, in two chunks",
      [HALL, BEACH, SHIP],
      [[PROMPT, reply(HALL)], [reply(BEACH, OWN)]],
      [HALL, BEACH + SHIP],
    ],
  ] as const)
    test(`keeps the end of a cancelled reply when the host has only ${name}`, () => {
      const { root, announce, history, loaded, contents } = cancelledTurn(drawn);
      announce();
      for (const [at, messages] of chunks.entries()) history(messages, at ? true : undefined);
      expect(contents(), "history alone does not take the end").toEqual(asRows(expected));
      loaded();
      expect(contents(), "nor does the status that ends the read").toEqual(asRows(expected));
      expect(buffer(root).isStreaming, "the reply stays ended").toBe(false);
      expect(buffer(root).messages.some((m) => m.isStreaming)).toBe(false);
    });

  test("keeps the host's own account of how that turn stopped", () => {
    const { root, announce, history, loaded, contents } = cancelledTurn([HALL, BEACH]);
    announce();
    history([
      PROMPT,
      reply(HALL, { ...OWN, runtimeNotice: { cause: "aborted", message: "Stopped." } }),
    ]);
    loaded();
    expect(contents()).toEqual(asRows([HALL + BEACH]));
    expect(buffer(root).messages.at(-1)).toMatchObject({
      turnId: TURN.turnId,
      runtimeNotice: { cause: "aborted" },
    });
  });

  // The host's reply takes the place of the drawn one wherever it is not just its start.
  for (const [name, chunks, expected] of [
    ["the whole reply", [[PROMPT, reply(HALL + BEACH, OWN)]], [HALL + BEACH]],
    ["a longer reply", [[PROMPT, reply(HALL + BEACH + SHIP, OWN)]], [HALL + BEACH + SHIP]],
    ["another turn's reply", [[PROMPT, reply(HALL, { turnId: "other-turn" })]], [HALL]],
    ["each step as a row", [[PROMPT, reply(HALL), reply(BEACH, OWN)]], [HALL, BEACH]],
    ["each step in a chunk", [[PROMPT, reply(HALL)], [reply(BEACH, OWN)]], [HALL, BEACH]],
    ["each step as an unnamed row", [[PROMPT, reply(HALL), reply(BEACH)]], [HALL, BEACH]],
    ["each unnamed step in a chunk", [[PROMPT, reply(HALL)], [reply(BEACH)]], [HALL, BEACH]],
  ] as const)
    test(`takes the host's copy of a cancelled reply when it has ${name}`, () => {
      const { announce, history, loaded, contents } = cancelledTurn([HALL, BEACH]);
      announce();
      for (const [at, messages] of chunks.entries()) history(messages, at ? true : undefined);
      loaded();
      expect(contents()).toEqual(asRows(expected));
    });

  test("only the read that the turn's end asked for keeps the end of a reply", () => {
    const { announce, history, loaded, contents } = cancelledTurn([HALL, BEACH]);
    const read = (text: string) => {
      announce();
      history([PROMPT, reply(text, OWN)]);
      loaded();
    };
    read(HALL + BEACH);
    expect(contents()).toEqual(asRows([HALL + BEACH]));
    read(HALL);
    expect(contents(), "a later read is the host's word").toEqual(asRows([HALL]));
  });

  const HALL_CALL = {
    id: "hall-1",
    name: "Bash",
    input: { command: "count --hall" },
    output: "Twenty oars.",
    isError: false,
  };
  const SAVED_CALL = { ...CALL, output: "Two oars.", isError: false };
  const IN_HALL = [HALL_CALL.id, HALL_CALL.output];
  const ON_BEACH = [CALL.id, SAVED_CALL.output];

  // The page opened below a saved step, so the reply it draws goes on from that step.
  for (const [name, call, texts] of [
    ["text", undefined, [BEACH]],
    ["call and text", "above", [BEACH]],
    ["text and call", "below", [BEACH]],
    ["call", "above", []],
  ] as const)
    for (const held of [false, true])
      test(`keeps an opening step${held ? " with a call" : ""} and the unsaved ${name} below it`, () => {
        const step = reply(HALL, held ? { toolCalls: [HALL_CALL] } : {});
        const page = cancelledTurn(texts, [step], call);
        page.announce();
        page.history([PROMPT, { ...step, ...OWN }]);
        const expected = asRows([HALL + texts.join("")]);
        const calls = [...(held ? [IN_HALL] : []), ...(call ? [ON_BEACH] : [])];
        expect(page.contents(), "history alone takes neither").toEqual(expected);
        expect(page.calls()).toEqual(calls);
        page.loaded();
        expect(page.contents(), "nor does the status that ends the read").toEqual(expected);
        expect(page.calls()).toEqual(calls);
        expect(buffer(page.root).isStreaming, "the reply stays ended").toBe(false);
      });

  for (const [name, chunks] of [
    ["one chunk", [[PROMPT, reply(HALL), reply(BEACH, OWN)]]],
    ["two chunks", [[PROMPT, reply(HALL)], [reply(BEACH, OWN)]]],
  ] as const)
    test(`keeps two opening steps and the unsaved text below them, in ${name}`, () => {
      const page = cancelledTurn([SHIP], [reply(HALL), reply(BEACH)]);
      page.announce();
      for (const [at, messages] of chunks.entries()) page.history(messages, at ? true : undefined);
      page.loaded();
      expect(page.contents()).toEqual(asRows([HALL, BEACH + SHIP]));
    });

  test("keeps the unsaved text when the saved step grew below what the page opened with", () => {
    const page = cancelledTurn(["on the beach.", SHIP], [reply(HALL)]);
    page.announce();
    page.history([PROMPT, reply(HALL + BEACH, OWN)]);
    page.loaded();
    expect(page.contents()).toEqual(asRows([HALL + BEACH + SHIP]));
  });

  for (const call of [undefined, "above", "below"] as const) {
    const last = { ...OWN, toolCalls: call ? [SAVED_CALL] : [] };
    for (const [name, chunks, expected] of [
      ["one row", [[PROMPT, reply(HALL + BEACH, last)]], [HALL + BEACH]],
      ["a longer row", [[PROMPT, reply(HALL + BEACH + SHIP, last)]], [HALL + BEACH + SHIP]],
      ["two rows", [[PROMPT, reply(HALL), reply(BEACH, last)]], [HALL, BEACH]],
      ["two rows in two chunks", [[PROMPT, reply(HALL)], [reply(BEACH, last)]], [HALL, BEACH]],
    ] as const)
      test(`draws text${call ? ` and a call ${call} it` : ""} once when saved as ${name}`, () => {
        const page = cancelledTurn([BEACH], [reply(HALL)], call);
        page.announce();
        for (const [at, messages] of chunks.entries())
          page.history(messages, at ? true : undefined);
        page.loaded();
        expect(page.contents()).toEqual(asRows(expected));
        expect(page.calls()).toEqual(call ? [ON_BEACH] : []);
      });
  }

  test("does not join the reply to a step that the host names as another turn's", () => {
    const page = cancelledTurn([BEACH], [reply(HALL)]);
    page.announce();
    page.history([PROMPT, reply(HALL, { turnId: "other-turn" })]);
    page.loaded();
    expect(page.contents()).toEqual(asRows([HALL, BEACH]));
    expect(buffer(page.root).messages[1]!.turnId).toBe("other-turn");
  });

  test("draws a call once when the host has saved it in a row of its own", () => {
    const page = cancelledTurn([], [reply(HALL)], "above");
    page.announce();
    page.history([PROMPT, reply(HALL), reply("", { ...OWN, toolCalls: [SAVED_CALL] })]);
    page.loaded();
    expect(page.contents()).toEqual(asRows([HALL, ""]));
    expect(page.calls()).toEqual([ON_BEACH]);
  });

  test("does not keep a call on a step that the host names as another turn's", () => {
    const page = cancelledTurn([], [reply(HALL)], "above");
    page.announce();
    page.history([PROMPT, reply(HALL, { turnId: "other-turn" })]);
    page.loaded();
    expect(page.contents()).toEqual(asRows([HALL]));
    expect(page.calls()).toEqual([]);
  });

  // Nothing tells an ending the host never saved from words the host has replaced. So a
  // cancelled turn shows the host's reply whole, and below it what the page drew (#1717).
  const OTHER = "No oars were counted.";
  const GROWN = `${HALL} Some are old.`;
  const DRY = " All are dry.";
  const LAUNCH = { role: "user", content: "Launch the ship", toolCalls: [] };
  for (const [name, seen, drawn, chunks, expected] of [
    ["only the start", [], [BEACH], [[PROMPT, reply(HALL, OWN)]], [HALL, BEACH]],
    ["other words", [], [HALL, BEACH], [[PROMPT, reply(OTHER, OWN)]], [OTHER, HALL + BEACH]],
    [
      "words that repeat in part",
      [],
      [HALL, BEACH],
      [[PROMPT, reply(GROWN, OWN)]],
      [GROWN, HALL + BEACH],
    ],
    [
      "only two steps above it",
      [],
      [SHIP],
      [[PROMPT, reply(HALL), reply(BEACH, OWN)]],
      [HALL, BEACH, SHIP],
    ],
    [
      "only two steps above it, in two chunks",
      [],
      [SHIP],
      [[PROMPT, reply(HALL)], [reply(BEACH, OWN)]],
      [HALL, BEACH, SHIP],
    ],
    [
      "two more steps below the opening step",
      [reply(HALL)],
      [DRY],
      [[PROMPT, reply(HALL), reply(BEACH), reply(SHIP, OWN)]],
      [HALL, BEACH, SHIP, DRY],
    ],
    [
      "other words for the opening step too",
      [reply(HALL)],
      [BEACH],
      [[PROMPT, reply(OTHER, OWN)]],
      [OTHER, HALL, BEACH],
    ],
    [
      "a longer opening step",
      [reply(HALL)],
      [BEACH],
      [[PROMPT, reply(GROWN, OWN)]],
      [GROWN, BEACH],
    ],
    [
      "other words, and a later turn in the next chunk",
      [],
      [HALL, BEACH],
      [
        [PROMPT, reply(OTHER, OWN)],
        [LAUNCH, reply("Launched.", { turnId: "launch-turn" })],
      ],
      [OTHER, HALL + BEACH, LAUNCH.content, "Launched."],
    ],
  ] as const)
    test(`shows the host's copy and the drawn end of a cancelled reply when it has ${name}`, () => {
      const page = cancelledTurn(drawn, seen);
      page.announce();
      for (const [at, messages] of chunks.entries()) page.history(messages, at ? true : undefined);
      expect(page.contents(), "history alone takes neither").toEqual(asRows(expected));
      page.loaded();
      expect(page.contents(), "nor does the status that ends the read").toEqual(asRows(expected));
      const rows = buffer(page.root).messages;
      expect(new Set(rows.map((m) => m.id)).size, "each row is its own").toBe(rows.length);
      expect(buffer(page.root).isStreaming, "the reply stays ended").toBe(false);
      expect(rows.some((m) => m.isStreaming)).toBe(false);
    });

  test("keeps an unsaved call with its text below two saved steps", () => {
    const page = cancelledTurn([SHIP], [], "below");
    page.announce();
    page.history([PROMPT, reply(HALL), reply(BEACH, OWN)]);
    page.loaded();
    expect(page.contents()).toEqual(asRows([HALL, BEACH, SHIP]));
    expect(buffer(page.root).messages.map((m) => m.toolCalls.map((t) => t.id))).toEqual([
      [],
      [],
      [],
      [CALL.id],
    ]);
  });

  // The host's other words replace what was drawn wherever that is not proven.
  for (const [name, more, end] of [
    ["a turn that was not cancelled", OWN, { outcome: "success" }],
    ["another turn", { turnId: "other-turn" }, {}],
    ["no turn", {}, {}],
  ] as const)
    test(`takes the host's other words for ${name}`, () => {
      const page = cancelledTurn([HALL, BEACH], [], undefined, { end });
      page.announce();
      page.history([PROMPT, reply(OTHER, more)]);
      page.loaded();
      expect(page.contents()).toEqual(asRows([OTHER]));
    });

  test("only the read that the turn's end asked for shows both copies", () => {
    const page = cancelledTurn([HALL, BEACH]);
    for (const expected of [[OTHER, HALL + BEACH], [OTHER]]) {
      page.announce();
      page.history([PROMPT, reply(OTHER, OWN)]);
      page.loaded();
      expect(page.contents()).toEqual(asRows(expected));
    }
  });

  for (const held of [false, true])
    test(`shows a call and a question once, where the host has ${held ? "both" : "neither"}`, () => {
      const page = cancelledTurn([BEACH], [], "below", { ask: "ask_user" });
      const ask = { id: "sail", name: TOOL.ask_user, input: INPUT.ask_user };
      page.announce();
      page.history([PROMPT, reply(OTHER, { ...OWN, toolCalls: held ? [SAVED_CALL, ask] : [] })]);
      const both = [CALL.id, ask.id];
      const expected = held ? [[], both, []] : [[], [], both];
      for (const settle of [() => {}, page.loaded]) {
        settle();
        expect(page.contents()).toEqual(asRows([OTHER, BEACH]));
        const rows = buffer(page.root).messages;
        expect(rows.map((m) => m.toolCalls.map((t) => t.id))).toEqual(expected);
        expect(rows.flatMap((m) => m.parts.filter((p) => p.kind === "tool"))).toHaveLength(2);
        expect(
          rows.map((m) => (m.askUserExchanges ?? []).map((e) => e.requestId)),
          "the card stands with its call",
        ).toEqual(expected.map((ids) => ids.filter((id) => id === ask.id)));
      }
    });

  for (const [name, more, expected] of [
    [
      "the host's account of the stop on the host's copy",
      { runtimeNotice: { cause: "aborted", message: "Stopped." } },
      [undefined, "aborted", undefined],
    ],
    ["the page's account where the host has none", {}, [undefined, undefined, "timeout"]],
  ] as const)
    test(`shows once ${name}`, () => {
      const end = { outcomeDetail: "host_timeout" };
      const page = cancelledTurn([HALL, BEACH], [], undefined, { end });
      page.announce();
      page.history([PROMPT, reply(OTHER, { ...OWN, ...more })]);
      page.loaded();
      expect(page.contents()).toEqual(asRows([OTHER, HALL + BEACH]));
      expect(buffer(page.root).messages.map((m) => m.runtimeNotice?.cause)).toEqual([...expected]);
    });

  // A page that lost its socket during the turn has asked for the read already.
  for (const [name, saved, end, expected] of [
    ["nothing", [], {}, [HALL + BEACH]],
    ["only the start", [reply(HALL, OWN)], {}, [HALL + BEACH]],
    ["other words", [reply(OTHER, OWN)], {}, [OTHER, HALL + BEACH]],
    ["other words and no cancellation", [reply(OTHER, OWN)], { outcome: "success" }, [OTHER]],
  ] as const)
    test(`reads a turn that it reconnected to, for which the host has ${name}`, () => {
      const page = cancelledTurn([HALL, BEACH], [], undefined, { end, drop: true });
      page.announce();
      page.history([PROMPT, ...saved]);
      page.loaded();
      expect(page.contents()).toEqual(asRows(expected));
    });

  // The page opened before the host had the turn's message, right below an earlier answer.
  for (const [name, drawn, prompt, saved, expected] of [
    ["the whole reply", [BEACH], LAUNCH, BEACH, [BEACH]],
    ["the whole reply to the same words", [BEACH], PROMPT, BEACH, [BEACH]],
    ["only its start", [HALL, BEACH], LAUNCH, HALL, [HALL + BEACH]],
    ["other words", [BEACH], LAUNCH, HALL, [HALL, BEACH]],
  ] as const)
    for (const split of [false, true])
      test(`leaves an earlier answer in its place when the host has ${name}${split ? " in a later chunk" : ""}`, () => {
        const page = cancelledTurn(drawn, [reply(OTHER)]);
        const earlier = [PROMPT, reply(OTHER)];
        const later = [prompt, reply(saved, OWN)];
        page.announce();
        page.history(split ? earlier : [...earlier, ...later]);
        if (split) page.history(later, true);
        const rows = asRows([OTHER, prompt.content, ...expected]);
        expect(page.contents(), "history alone").toEqual(rows);
        page.loaded();
        expect(page.contents(), "and the status that ends the read").toEqual(rows);
        const ids = buffer(page.root).messages.map((m) => m.id);
        expect(new Set(ids).size, "each row is its own").toBe(ids.length);
      });

  // A long row comes without some of its calls, or without the end of its text.
  const CUT_CALLS = "\n…[3 tool calls elided]";
  const CUT_TEXT = " Three ships wait.\n…[900 chars elided]";
  for (const [name, call, saved] of [
    ["calls", undefined, HALL + CUT_CALLS],
    ["calls, and the page drew one", "below", HALL + CUT_CALLS],
    ["text that starts alike", undefined, CUT_TEXT],
  ] as const)
    test(`keeps the host's text when its copy of a cancelled reply lacks ${name}`, () => {
      const page = cancelledTurn([BEACH], [], call);
      const cut = saved !== CUT_TEXT;
      const row = cut
        ? {
            toolCalls: [HALL_CALL],
            parts: [
              { kind: "tool" as const, toolIndex: 0 },
              { kind: "text" as const, text: HALL },
              { kind: "text" as const, text: CUT_CALLS },
            ],
          }
        : {};
      page.announce();
      page.history([PROMPT, reply(saved, { ...OWN, ...row })]);
      page.loaded();
      expect(page.contents()).toEqual(asRows([saved, BEACH]));
      expect(page.calls()).toEqual([...(cut ? [IN_HALL] : []), ...(call ? [ON_BEACH] : [])]);
    });

  test("goes on from the host's text when its copy of a cancelled reply lacks the end", () => {
    const page = cancelledTurn([HALL, BEACH]);
    page.announce();
    page.history([PROMPT, reply(`${HALL}\n…[${BEACH.length} chars elided]`, OWN)]);
    page.loaded();
    expect(page.contents()).toEqual(asRows([HALL + BEACH]));
  });

  // The socket closes after history and before the status that ends the read.
  for (const [name, drawn, cut, whole, expected, asks] of [
    [
      "its start",
      [HALL, BEACH],
      [PROMPT, reply(HALL, OWN)],
      [PROMPT, reply(HALL, OWN)],
      [HALL + BEACH],
      false,
    ],
    [
      "its start and an older question",
      [HALL, BEACH],
      [PROMPT, reply(HALL, OWN)],
      [PROMPT, reply(HALL, OWN)],
      [HALL + BEACH],
      true,
    ],
    [
      "the first chunk of its steps",
      [SHIP],
      [PROMPT, reply(HALL)],
      [PROMPT, reply(HALL), reply(BEACH, OWN)],
      [HALL, BEACH, SHIP],
      false,
    ],
    [
      "other words",
      [HALL, BEACH],
      [PROMPT, reply(OTHER, OWN)],
      [PROMPT, reply(OTHER, OWN)],
      [OTHER, HALL + BEACH],
      false,
    ],
  ] as const)
    test(`keeps the end of a cancelled reply when the socket closes below ${name}`, () => {
      const page = cancelledTurn(drawn);
      page.announce();
      page.history(cut);
      if (asks) page.asks();
      page.drops();
      page.announce();
      page.history(whole);
      if (asks) page.asks();
      page.loaded();
      // The question stands in a row without text.
      expect(page.contents().filter(Boolean)).toEqual(asRows(expected));
    });

  const previous = [
    { ...PROMPT, content: "Where are we bound?" },
    reply("Ithaca.", { turnId: "harbour-turn" }),
  ];

  /** A page whose turn is cancelled while the host still reads history for it. `way` is why
   * it reads: it lost its socket in the turn, it opens the chat, or it asks for it again.
   * `failed`: an earlier message of the page failed before the host had it. */
  function cancelledInRead(
    way: "reconnects" | "opens the chat" | "reads the chat again",
    texts: readonly string[],
    {
      begun,
      outcome = "cancelled",
      failed = false,
    }: { begun?: readonly unknown[]; outcome?: string; failed?: boolean } = {},
  ) {
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://ithaca-harbour.example" },
    });
    roots.push(root);
    root.connection.connect();
    let socket = Socket.instances.at(-1)!;
    socket.open();
    socket.deliver(ECHO_HOST_HELLO);
    root.stores.chat.getState().setActiveSession("s1");
    const announce = () => socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
    const history = (messages: readonly unknown[], append?: true) =>
      socket.deliver({
        type: "session_history",
        sessionId: "s1",
        messages,
        ...(append ? { append } : {}),
      });
    const loaded = () =>
      socket.deliver({ type: "status", sessionId: "s1", status: "idle", detail: "Session loaded" });
    const draws = () => {
      for (const text of texts) socket.deliver({ type: "text_delta", ...TURN, text });
    };
    /** The reader sends a message, and its reply opens. */
    const sends = (text: string) => {
      root.stores.chat.getState().addUserMessage("s1", text);
      root.stores.chat.getState().startAssistantMessage("s1");
    };
    const fails = (more = {}) =>
      socket.deliver({ type: "error", sessionId: "s1", message: "No crew", ...more });
    announce();
    if (failed) {
      history(previous);
      loaded();
      sends(LAUNCH.content);
      fails({ code: "WORKER_HOST_UNAVAILABLE", turnId: "launch-turn" });
      sends(PROMPT.content);
    } else if (way !== "opens the chat") history([PROMPT]);
    if (way === "reconnects") {
      socket.deliver({
        type: "status",
        ...TURN,
        status: "thinking",
        detail: "Session in progress",
      });
      draws();
      socket = reconnect(root, socket, true);
      announce();
    } else {
      if (way === "reads the chat again") {
        loaded();
        root.connection.send({ type: "session_resume", sessionId: "s1" });
        announce();
      }
      draws();
    }
    if (begun) history(begun);
    const resumes = () => socket.frames().filter((f) => f.type === "session_resume").length;
    const asked = resumes();
    const ends = (turn = TURN) => {
      if (outcome === "cancelled") socket.deliver({ type: "status", ...turn, status: "cancelled" });
      socket.deliver({
        type: "result",
        ...turn,
        outcome,
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
    };
    ends();
    expect(resumes() - asked, "the turn's end reads history once more").toBe(1);
    /** The next message, whose turn says `text` and is cancelled too. */
    const cancelsNext = (message: string, text: string, turnId: string) => {
      const turn = { ...TURN, turnId };
      sends(message);
      socket.deliver({ type: "text_delta", ...turn, text });
      ends(turn);
      expect(resumes() - asked, "and so does the next one's").toBe(2);
    };
    const unread = () => fails({ code: "SESSION_LOAD_ERROR" });
    const contents = () => buffer(root).messages.map((m) => m.content);
    const asks = () =>
      socket.deliver({ ...requestFrame("ask_user", "mast", "mast-turn"), awaiting: true });
    const drops = () => void (socket = reconnect(root, socket, true));
    const follow = (cancel: boolean) => {
      const turn = { ...TURN, turnId: "launch-turn" };
      const started = {
        id: "fu-launch",
        requestId: "request-launch",
        text: LAUNCH.content,
        queuedAt: 1,
        turnId: turn.turnId,
      };
      socket.deliver({ type: "session_queue", sessionId: "s1", followUps: [], started });
      socket.deliver({ type: "session_info", ...turn, isNew: false, requestId: started.requestId });
      socket.deliver({ type: "text_delta", ...turn, text: SHIP });
      if (cancel) ends(turn);
    };
    return { root, announce, history, loaded, contents, asks, unread, cancelsNext, drops, follow };
  }

  // The host answers the read it had begun, and then the one that the turn's end asked for.
  for (const way of ["reconnects", "opens the chat", "reads the chat again"] as const)
    for (const [name, drawn, first, last, expected] of [
      ["nothing", [HALL, BEACH], [], [], [HALL + BEACH]],
      ["only its start", [HALL, BEACH], [reply(HALL, OWN)], [reply(HALL, OWN)], [HALL + BEACH]],
      [
        "only the start that the page missed",
        [BEACH],
        [reply(HALL, OWN)],
        [reply(HALL, OWN)],
        [HALL, BEACH],
      ],
      [
        "only the start that the page missed, unnamed at first",
        [BEACH],
        [reply(HALL)],
        [reply(HALL, OWN)],
        [HALL, BEACH],
      ],
      [
        "other words",
        [HALL, BEACH],
        [reply(OTHER, OWN)],
        [reply(OTHER, OWN)],
        [OTHER, HALL + BEACH],
      ],
      ["the whole reply in the end", [HALL, BEACH], [], [reply(HALL + BEACH, OWN)], [HALL + BEACH]],
    ] as const)
      test(`a page that ${way} as its turn is cancelled keeps the reply when the host has ${name}`, () => {
        const page = cancelledInRead(way, drawn);
        page.history([PROMPT, ...first]);
        page.loaded();
        page.announce();
        page.history([PROMPT, ...last]);
        page.loaded();
        expect(page.contents()).toEqual(asRows(expected));
        const rows = buffer(page.root).messages;
        expect(new Set(rows.map((m) => m.id)).size, "each row is its own").toBe(rows.length);
        expect(buffer(page.root).isStreaming, "the reply stays ended").toBe(false);
        page.announce();
        page.history([PROMPT, reply(OTHER, OWN)]);
        page.loaded();
        expect(page.contents(), "a later read is the host's word").toEqual(asRows([OTHER]));
      });

  test("keeps the end of a reply cancelled between the history of a read and its status", () => {
    const page = cancelledInRead("reconnects", [HALL, BEACH], { begun: [PROMPT, reply(HALL)] });
    page.loaded();
    page.announce();
    page.history([PROMPT, reply(HALL, OWN)]);
    page.loaded();
    expect(page.contents()).toEqual(asRows([HALL + BEACH]));
  });

  test("keeps the end of a reply cancelled in a read when an older question is open", () => {
    const page = cancelledInRead("reconnects", [HALL, BEACH]);
    for (const again of [false, true]) {
      if (again) page.announce();
      page.history([PROMPT, reply(HALL, OWN)]);
      page.asks();
      page.loaded();
    }
    expect(page.contents().filter(Boolean)).toEqual(asRows([HALL + BEACH]));
  });

  test("keeps the end of a reply cancelled in a read that has a question and does not name it", () => {
    const page = cancelledInRead("reconnects", [BEACH]);
    for (const [again, start] of [reply(HALL), reply(HALL, OWN)].entries()) {
      if (again) page.announce();
      page.history([PROMPT, start]);
      page.asks();
      page.loaded();
    }
    expect(page.contents().filter(Boolean)).toEqual(asRows([HALL, BEACH]));
    expect(questions(page.root), "the question is drawn once").toHaveLength(1);
  });

  for (const answered of [true, false])
    test(`keeps an earlier failed message in a cancelled turn's two reads when the last ${answered ? "ends" : "fails"}`, () => {
      const page = cancelledInRead("reconnects", [HALL, BEACH], { failed: true });
      const shown = () => buffer(page.root).messages.map((m) => [m.content, m.failure?.message]);
      const expected = [
        ...previous.map((m) => [m.content, undefined]),
        [LAUNCH.content, undefined],
        ["", "No crew"],
        [PROMPT.content, undefined],
        [HALL + BEACH, undefined],
      ];
      expect(shown(), "before the reads").toEqual(expected);
      page.history([...previous, PROMPT, reply(HALL, OWN)]);
      page.loaded();
      expect(shown(), "between the reads").toEqual(expected);
      page.announce();
      if (answered) {
        page.history([...previous, PROMPT, reply(HALL, OWN)]);
        page.loaded();
      } else page.unread();
      expect(shown(), "after the reads").toEqual(expected);
    });

  for (const lagging of [true, false])
    for (const [name, last, expected] of [
      ["the second whole", SHIP, [HALL, BEACH, LAUNCH.content, SHIP]],
      ["other words for the second", OTHER, [HALL, BEACH, LAUNCH.content, OTHER, SHIP]],
    ] as const)
      test(`keeps the ends of two turns cancelled in one read when the host has ${name} and its earlier reads ${lagging ? "lack it" : "fail"}`, () => {
        const page = cancelledInRead("reconnects", [BEACH]);
        page.cancelsNext(LAUNCH.content, SHIP, "launch-turn");
        for (const saved of [[], [reply(HALL, OWN)]]) {
          if (lagging) {
            page.history([PROMPT, ...saved]);
            page.loaded();
          } else page.unread();
          page.announce();
        }
        page.history([PROMPT, reply(HALL, OWN), LAUNCH, reply(last, { turnId: "launch-turn" })]);
        page.loaded();
        expect(page.contents()).toEqual(asRows(expected));
      });

  const earlier = previous.map((m) => m.content);

  for (const split of [false, true])
    for (const [name, first, last, expected] of [
      ["only its start", [reply(HALL, OWN)], [reply(HALL, OWN)], [HALL + BEACH]],
      ["only its start, unnamed at first", [reply(HALL)], [reply(HALL, OWN)], [HALL + BEACH]],
      ["nothing of it", [], [], [HALL + BEACH]],
      ["other words", [reply(OTHER, OWN)], [reply(OTHER, OWN)], [OTHER, HALL + BEACH]],
    ] as const)
      test(`a page that opens a chat with an earlier exchange keeps its cancelled reply when the host has ${name}${split ? ", in two chunks" : ""}`, () => {
        const page = cancelledInRead("opens the chat", [HALL, BEACH]);
        for (const [again, saved] of [first, last].entries()) {
          if (again) page.announce();
          const rows = [...previous, PROMPT, ...saved];
          page.history(split ? rows.slice(0, 1) : rows);
          if (split) page.history(rows.slice(1), true);
          page.loaded();
          expect(page.contents(), again ? "after the reads" : "between the reads").toEqual([
            ...earlier,
            ...asRows(expected),
          ]);
        }
        const ids = buffer(page.root).messages.map((m) => m.id);
        expect(new Set(ids).size, "each row is its own").toBe(ids.length);
      });

  for (const asks of [false, true])
    test(`keeps the earlier exchange when the socket closes between two reads${asks ? " below a question" : ""}`, () => {
      const page = cancelledInRead("opens the chat", [HALL, BEACH]);
      page.history([...previous, PROMPT, reply(HALL, OWN)]);
      if (asks) page.asks();
      page.loaded();
      page.drops();
      // The question stands in a row without text.
      const shown = () => page.contents().filter(Boolean);
      expect(shown(), "on the next socket").toEqual([...earlier, ...asRows([HALL + BEACH])]);
      page.announce();
      page.unread();
      expect(shown(), "when its read fails").toEqual([...earlier, ...asRows([HALL + BEACH])]);
    });

  for (const split of [false, true])
    for (const prior of [[], previous])
      for (const cancel of [false, true])
        test(`an unnamed cancelled reply stays off a later message${prior.length ? " below an earlier exchange" : ""} ${cancel ? "also cancelled" : "in progress"}${split ? ", in two chunks" : ""}`, () => {
          const page = cancelledInRead("opens the chat", [HALL, BEACH]);
          page.follow(cancel);
          expect(page.contents()).toEqual([HALL + BEACH, LAUNCH.content, SHIP]);
          if (split) {
            page.history([...prior, PROMPT]);
            page.history([LAUNCH], true);
          } else page.history([...prior, PROMPT, LAUNCH]);
          if (cancel) page.loaded();
          const rows = page.contents();
          const later = rows.indexOf(LAUNCH.content);
          expect(
            rows.slice(later + 1),
            "the first reply belongs above the follow-up",
          ).not.toContain(HALL + BEACH);
          expect(rows.filter((text) => text === LAUNCH.content)).toHaveLength(1);
          if (!cancel) return;
          page.announce();
          page.history([
            ...prior,
            PROMPT,
            reply(HALL, OWN),
            LAUNCH,
            reply(SHIP, { turnId: "launch-turn" }),
          ]);
          page.loaded();
          expect(page.contents(), "a named read restores both turns").toEqual([
            ...prior.map((m) => m.content),
            ...asRows([HALL + BEACH, LAUNCH.content, SHIP]),
          ]);
        });

  test("keeps a second cancelled turn when the host has only the start of the first", () => {
    const page = cancelledInRead("reconnects", [HALL, BEACH]);
    page.cancelsNext(LAUNCH.content, SHIP, "launch-turn");
    const expected = asRows([HALL + BEACH, LAUNCH.content, SHIP]);
    page.history([PROMPT, reply(HALL, OWN)]);
    page.loaded();
    expect(page.contents(), "between the reads").toEqual(expected);
    for (let due = 2; due > 0; due--) {
      page.announce();
      page.unread();
    }
    expect(page.contents(), "when the others fail").toEqual(expected);
  });

  test("takes the host's other words for a turn that ended in a read and was not cancelled", () => {
    const page = cancelledInRead("reconnects", [HALL, BEACH], { outcome: "success" });
    for (const again of [false, true]) {
      if (again) page.announce();
      page.history([PROMPT, reply(OTHER, OWN)]);
      page.loaded();
    }
    expect(page.contents()).toEqual(asRows([OTHER]));
  });
});
