/**
 * What the page shows after it was away, on the order the backends save in
 * (#6832). The host double saves a turn's entries as each backend writes them,
 * reads them back with that backend's own history builder and replies through
 * the real `sendSessionHistory`. Only the socket and the clock are doubles.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_REV, type SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  handleAskUser,
  handleAskUserForm,
  handleAskUserList,
  handleAskUserRank,
} from "@schlessera/brain-ui-sdk/server";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import { buildSessionHistory } from "../../ui-backend-claude/src/history.js";
import { normalizeMessages } from "../../ui-backend-pi/src/history.js";
import {
  attachMessageBlocks,
  saveMessageBlocks,
} from "../../ui-server/src/classification/blocks-store.js";
import { sendSessionHistory } from "../../ui-server/src/ws/history.js";
import { shareSegments } from "../src/components/chat/share-document.js";
import type { AnswerPayload } from "../src/lib/answer-delivery/types.js";
import { draftOwner } from "../src/lib/ask-exchanges.js";
import { takeComposerTextAsAnswer } from "../src/lib/ask-user-typed.js";
import { transcriptTimelineFor } from "../src/lib/transcript-timeline.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { INPUT, KINDS, TOOL, type Kind, requestFrame } from "./ask-request-fixtures.js";
import { BLOCKS } from "./block-fixtures.js";

type Backend = "claude" | "pi";
const BACKENDS: Backend[] = ["claude", "pi"];
const SESSION = "s1";

class Socket {
  static last: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror = null;
  sent: Record<string, unknown>[] = [];
  constructor() {
    Socket.last = this;
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = 3;
  }
  raw(data: string) {
    this.onmessage?.({ data });
  }
}

const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
const dirs: string[] = [];
afterEach(() => {
  try {
    for (const root of roots.splice(0)) root.dispose();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  } finally {
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
  }
});

interface Call {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** One chat on one backend, and the page that shows it. */
function voyage(backend: Backend, paged = false) {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  const empty = mkdtempSync(join(tmpdir(), "voyage-"));
  dirs.push(empty);
  const chat = root.stores.chat.getState;
  const timeline = transcriptTimelineFor(root.stores.chat).state;

  // What the backend has saved, and the turn each ended reply belongs to.
  const entries: unknown[] = [];
  const ended = new Map<number, string>();
  let readable: number | undefined;
  let turn: string | undefined;
  // Claude saves each block as it ends, Pi one row when the step does.
  let block = "";
  let step: unknown[] = [];
  let online = true;
  let pending: object | undefined;
  let awaiting: object[] = [];
  let classified: Database | undefined;

  const save = (content: object[], role = "assistant") =>
    entries.push(
      backend === "claude"
        ? { type: role, uuid: `entry-${entries.length}`, message: { content } }
        : { role, content, timestamp: 0 },
    );
  const endBlock = () => {
    if (!block) return;
    const text = { type: "text", text: block };
    if (backend === "claude") save([text]);
    else step.push(text);
    block = "";
  };
  let endStep = () => {
    endBlock();
    if (step.length) save(step as object[]);
    step = [];
  };
  const rows = async (): Promise<SessionHistoryMessage[]> => {
    const saved = structuredClone(entries.slice(0, readable));
    const built =
      backend === "pi"
        ? normalizeMessages(saved as never)
        : await buildSessionHistory(SESSION, (async () => saved) as never, empty, {
            HOME: empty,
            CLAUDE_CONFIG_DIR: empty,
          });
    let replies = 0;
    const owned = built.map((row) => {
      const owner = row.role === "assistant" ? ended.get(replies++) : undefined;
      return owner ? { ...row, turnId: owner } : row;
    });
    return classified ? attachMessageBlocks(classified, SESSION, owned) : owned;
  };
  const send = (frame: object) => {
    if (!online) return;
    Socket.last.raw(JSON.stringify({ sessionId: SESSION, ...frame }));
    root.connection.flushChatDeltas();
    inOrder();
  };
  /** The page shows the chat's rows in the order it has them. */
  const inOrder = () => {
    const entries = timeline.getState().sessions.get(SESSION) ?? [];
    const shown = entries.flatMap((e) => (e.kind === "message" ? [e.index] : []));
    expect(shown, "SHOWN_IN_ORDER").toEqual(shown.toSorted((a, b) => a - b));
  };
  const status = () =>
    send({ type: "status", status: turn ? "thinking" : "idle", ...(turn ? { turnId: turn } : {}) });
  const requests = () => {
    if (pending) send(pending);
    for (const request of awaiting) send({ ...request, awaiting: true });
  };
  const open = () => {
    const socket = Socket.last;
    socket.readyState = 1;
    socket.onopen?.();
    send({
      type: "server_hello",
      protocolRev: PROTOCOL_REV,
      capabilities: { askReceipts: true, ...(paged ? { historyPaging: true } : {}) },
      principalKey: "odysseus",
    });
  };

  const host = {
    root,
    /** The messages of each frame the last history took. */
    frames: [] as SessionHistoryMessage[][],
    /** A frame as the host sends it, for one no helper below sends. */
    frame: send,
    /** The answers this page has sent. */
    answers: () =>
      Socket.last.sent.filter((frame) => /^ask_user.*_response$/.test(`${frame.type}`)),
    buffer: () => chat().buffers[SESSION]!,
    cards: () => host.buffer().messages.flatMap((m) => m.askUserExchanges ?? []),
    /** The page's rows: prompts, text and calls in their order, then the cards. */
    drawn: () =>
      host
        .buffer()
        .messages.map((m) =>
          [
            m.role === "user" ? `> ${m.content}` : "",
            ...(m.role === "user" ? [] : m.parts).map((p) =>
              p.kind === "tool" ? `[${m.toolCalls[p.toolIndex]!.id}]` : p.text,
            ),
            ...(m.askUserExchanges ?? []).map((e) => `{${e.requestId}}`),
          ].join(""),
        ),
    /** A prompt this page sends, or one another client sent. */
    prompt(id: string, text: string, by: "here" | "elsewhere" = "here") {
      turn = id;
      awaiting = [];
      if (by === "here") {
        chat().addUserMessage(SESSION, text, "typed", undefined, { requestId: `send-${id}` });
        chat().startAssistantMessage(SESSION, undefined, `send-${id}`);
      }
      if (backend === "claude") save([{ type: "text", text }], "user");
      else entries.push({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
    },
    /** The host tells the page which turn took its prompt. */
    take: (id = turn!) =>
      send({ type: "session_info", isNew: false, turnId: id, requestId: `send-${id}` }),
    say(text: string) {
      block += text;
      send({ type: "text_delta", turnId: turn, text });
    },
    think: (text: string) => send({ type: "thinking_delta", turnId: turn, text }),
    call(id: string, name = "Write", input: Record<string, unknown> = { file_path: `${id}.md` }) {
      endBlock();
      const call: Call = { id, name, input };
      send({ type: "tool_use_start", turnId: turn, toolUseId: id, toolName: name });
      send({ type: "tool_use_complete", turnId: turn, toolUseId: id, toolName: name, input });
      if (backend === "claude") save([{ type: "tool_use", id, name, input }]);
      else step.push({ type: "toolCall", id, name, arguments: input });
      endStep();
      return call;
    },
    ask: (id: string, kind: Kind = "ask_user") => host.call(id, TOOL[kind], INPUT[kind]),
    /** One step that asks two questions. It is saved before the first one runs. */
    askBoth(first: string, second: string, kind: Kind = "ask_user") {
      const ends = endStep;
      if (backend === "pi") endStep = () => {};
      host.ask(first, kind);
      endStep = ends;
      host.ask(second);
    },
    /** One step with every call `body` makes. It is saved before the first one runs. */
    step(body: () => void) {
      const ends = endStep;
      if (backend === "pi") endStep = () => {};
      body();
      endStep = ends;
      endStep();
    },
    /** The host puts the question, or asks for the approval, to the page. */
    request(id: string, kind: Kind = "ask_user") {
      pending = requestFrame(kind, id, turn!);
      // The turn that asks keeps the questions it deferred.
      awaiting = awaiting.filter((request) => (request as { turnId?: string }).turnId === turn);
      send(pending);
    },
    approval(call: Call) {
      pending = {
        type: "tool_approval_request",
        turnId: turn,
        toolUseId: call.id,
        toolName: call.name,
        input: call.input,
      };
      send(pending);
    },
    finish(id: string, output = "Stowed", isError = false) {
      pending = undefined;
      send({ type: "tool_result", turnId: turn, toolUseId: id, output, isError });
      if (backend === "claude")
        save(
          [{ type: "tool_result", tool_use_id: id, content: output, is_error: isError }],
          "user",
        );
      else
        entries.push({
          role: "toolResult",
          toolCallId: id,
          content: [{ type: "text", text: output }],
          isError,
          timestamp: 0,
        });
    },
    /** The host has found a table in `text`, and keeps it for each text that equals it. */
    classify(text: string) {
      if (!classified) {
        classified = new Database(":memory:");
        classified.run(
          "CREATE TABLE message_blocks (session_id, part_hash, blocks, created_at, UNIQUE (session_id, part_hash))",
        );
      }
      const block = {
        partIndex: 0,
        start: 0,
        end: text.length,
        block: BLOCKS.table,
        confidence: 0.9,
      };
      saveMessageBlocks(classified, SESSION, text, [block]);
      return block;
    },
    receipt: (receipt: object) => send({ type: "ask_answer_receipt", ...receipt }),
    answer: (id: string) =>
      host.finish(id, JSON.stringify({ answers: { "Which harbour first?": "Pylos" } })),
    /** The turn goes on, and the question still waits for its answer. */
    defer(id: string) {
      const request = pending!;
      host.finish(id, JSON.stringify(ASK_DEFERRED_PAYLOAD));
      awaiting = [...awaiting, request];
    },
    /** Pi can save a last step with nothing in it. */
    saveEmptyStep: () => void entries.push({ role: "assistant", content: [], timestamp: 0 }),
    async end() {
      endStep();
      readable = undefined;
      const replies = (await rows()).filter((row) => row.role === "assistant").length;
      ended.set(replies - 1, turn!);
      const turnId = turn;
      turn = undefined;
      send({
        type: "result",
        turnId,
        outcome: "success",
        isError: false,
        durationMs: 0,
        numTurns: 1,
      });
      send({ type: "status", turnId, status: "idle" });
    },
    /** History reads only what is saved by now, or `less` of it: the file is behind. */
    lag: (less = 0) => void (readable = entries.length - less),
    catchUp: () => void (readable = undefined),
    /** The host starts again, and no longer knows which turn a saved reply was. */
    restart: () => ended.clear(),
    leave() {
      online = false;
      Socket.last.readyState = 3;
      Socket.last.onclose?.({ code: 1006, reason: "" });
    },
    /** The host greets a page that came back and sends its requests again. If
     * another chat runs too, the greeting does not name this one's turn. */
    greet(alone = true) {
      root.connection.reconnectNow();
      online = true;
      open();
      if (turn && alone) {
        send({ type: "session_info", isNew: false, turnId: turn });
        status();
      } else send({ type: "status", sessionId: undefined, status: "idle" });
      requests();
    },
    /** The page reads the newest rows, or the ones above those it has. */
    async page(beforeIndex?: number) {
      root.connection.send({
        type: "session_resume",
        sessionId: SESSION,
        ...(beforeIndex === undefined ? {} : { beforeIndex }),
        limit: 100,
      } as never);
      await host.history();
    },
    async history() {
      const resume = Socket.last.sent.findLast(
        (frame) => frame.type === "session_resume" && frame.sessionId === SESSION,
      )!;
      const saved = await rows();
      send({ type: "session_info", isNew: false });
      const raw: string[] = [];
      sendSessionHistory(
        { send: (data: string) => void raw.push(data) } as never,
        SESSION,
        saved,
        undefined,
        undefined,
        resume.pageId ? (resume as never) : undefined,
        null,
        { resume } as never,
      );
      host.frames = raw.map((data) => JSON.parse(data).messages);
      for (const data of raw) {
        Socket.last.raw(data);
        inOrder();
      }
      requests();
      status();
      return saved;
    },
  };
  root.connection.connect();
  open();
  chat().setActiveSession(SESSION);
  // Only a chat that has shown nothing yet opens on a page.
  if (paged) return host;
  Socket.last.raw(
    JSON.stringify({
      type: "session_history",
      sessionId: SESSION,
      messages: [],
      totalMessages: 0,
    }),
  );
  status();
  return host;
}

for (const backend of BACKENDS) {
  for (const kind of KINDS)
    test(`#6832 a waiting ${kind} of the turn that runs stays below its prompt before history, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("two", "Set sail");
      h.leave();
      h.ask("sail", kind);
      h.request("sail", kind);
      h.defer("sail");
      h.greet();
      expect(h.drawn(), "BELOW_ITS_PROMPT").toEqual(["> Set sail", "{sail}"]);
      await h.history();
      expect(h.drawn(), "AFTER_HISTORY").toEqual(["> Set sail", "[sail]{sail}"]);
      expect(h.cards()).toMatchObject([{ requestId: "sail", awaiting: true }]);
    });

  test(`#6832 a waiting question stays below this page's prompt when another chat runs too, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("two", "Set sail");
    h.leave();
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet(false);
    expect(h.drawn().filter(Boolean), "BELOW_ITS_PROMPT").toEqual(["> Set sail", "{sail}"]);
    await h.history();
    expect(h.drawn(), "AFTER_HISTORY").toEqual(["> Set sail", "[sail]{sail}"]);
    expect(h.cards()).toMatchObject([{ requestId: "sail", turnId: "two", awaiting: true }]);
    h.say("Oars out. ");
    expect(h.drawn().join(""), "ONE_REPLY").toBe("> Set sail[sail]Oars out. {sail}");
  });

  for (const known of ["before", "after"])
    test(`#6832 another client's waiting question keeps its own row ${known} this page's prompt, ${backend}`, async () => {
      const h = voyage(backend);
      if (known === "after") h.leave();
      h.prompt("one", "Set sail", "elsewhere");
      h.ask("sail");
      h.request("sail");
      h.defer("sail");
      if (known === "after") h.greet(false);
      await h.end();
      await h.history();
      h.prompt("two", "Row");
      h.leave();
      h.greet(false);
      h.say("Oars out. ");
      await h.history();
      const drawn = h.drawn();
      const row = drawn.indexOf("> Row");
      expect(drawn.slice(0, row).join(""), "OWN_ROW").toBe("> Set sail[sail]{sail}");
      expect(drawn.slice(row), "OTHER_TURN").toEqual(["> Row", "Oars out. "]);
      expect(h.cards()).toMatchObject([{ requestId: "sail", turnId: "one" }]);
    });

  test(`#6832 a waiting question of the turn that runs stays below the reply before it, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet();
    expect(h.drawn(), "BELOW_THE_REPLY").toEqual(["> Set sail", "Oars out. ", "{sail}"]);
    await h.history();
    expect(h.drawn(), "AFTER_HISTORY").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "[sail]{sail}",
    ]);
  });

  test(`#6832 a waiting question of an earlier turn stays above the running prompt, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.ask("sail");
    h.request("sail");
    h.leave();
    h.defer("sail");
    h.greet();
    await h.history();
    h.say("Bound for Pylos. ");
    await h.end();
    expect(h.cards()).toMatchObject([{ requestId: "sail", awaiting: true }]);
    h.root.stores.chat.getState().addUserMessage(SESSION, "Row", "typed", undefined, {
      requestId: "send-two",
    });
    expect(h.drawn().at(-1)).toBe("> Row");
    expect(
      h.drawn().findIndex((row) => row.includes("{sail}")),
      "ABOVE",
    ).toBeLessThan(h.drawn().indexOf("> Row"));
  });

  test(`#6832 a prompt the page missed goes above the reply it drew, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.leave();
    h.ask("sail");
    h.request("sail");
    h.greet(false);
    h.answer("sail");
    h.ask("oars");
    h.request("oars");
    h.defer("oars");
    h.say("Past the rocks we go again. ");
    await h.history();
    expect(h.drawn().join("").replace(/{\w+}/g, ""), "IN_ORDER").toBe(
      "> Set sail[sail][oars]Past the rocks we go again. ",
    );
    expect(h.cards().map((e) => e.requestId)).toEqual(["sail", "oars"]);
  });

  for (const late of ["the call", "history"])
    test(`#6832 text saved above an approval shows when ${late} came last, ${backend}`, async () => {
      const h = voyage(backend);
      h.leave();
      h.prompt("one", "Set sail", "elsewhere");
      h.say("w101. ");
      // The file does not hold the call yet.
      if (late === "the call") h.lag();
      const mast = h.call("mast");
      h.greet();
      if (late === "the call") await h.history();
      h.approval(mast);
      h.finish("mast");
      h.say("w103. ");
      h.catchUp();
      h.say("w104. Past the rocks we go again. ");
      if (late === "the call") {
        h.leave();
        h.greet();
      }
      await h.history();
      expect(h.drawn().join(""), "SAVED_TEXT").toBe(
        "> Set sailw101. [mast]w103. w104. Past the rocks we go again. ",
      );
    });

  for (const [name, request] of [
    ["a call", undefined],
    ["an answered question", "answer"],
    ["a deferred question", "defer"],
  ] as const)
    test(`#6832 the running turn keeps ${name} and its text when the page missed that the last one ended, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.say("Oars out. ");
      h.leave();
      await h.end();
      h.greet();
      h.prompt("two", "Row", "elsewhere");
      if (request) {
        h.ask("oars");
        h.request("oars");
        h[request]("oars");
      } else {
        h.call("oars");
        h.finish("oars");
      }
      h.say("Past the rocks we go again. ");
      for (const again of ["once", "twice"]) {
        await h.history();
        expect(h.drawn(), `NOTHING_LOST ${again}`).toEqual([
          "> Set sail",
          "Oars out. ",
          "> Row",
          `[oars]Past the rocks we go again. ${request ? "{oars}" : ""}`,
        ]);
        h.leave();
        h.greet();
      }
      await h.end();
      await h.history();
      expect(h.buffer().isStreaming).toBe(false);
      expect(
        h
          .drawn()
          .join("")
          .match(/Past the rocks/g),
        "SAVED_ONCE",
      ).toHaveLength(1);
    });

  test(`#6832 the running turn's text is kept before any of it is saved, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.greet(false);
    h.say("Past the rocks we go again. ");
    await h.history();
    expect(h.drawn(), "OWN_PROMPT").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "Past the rocks we go again. ",
    ]);
  });

  test(`#6832 text below a question the page missed stays below it, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.answer("sail");
    h.leave();
    h.ask("oars");
    h.greet(false);
    h.request("oars");
    h.answer("oars");
    h.say("Past the rocks we go again. ");
    await h.history();
    const [before, after] = h.drawn().join("").split("Past the rocks we go again. ");
    expect(before, "BELOW_THE_CALL").toContain("[oars]");
    expect(after).toBeDefined();
  });

  test(`#6832 an ended reply takes none of its own text to the next turn, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.leave();
    h.call("mast");
    h.finish("mast");
    h.greet(false);
    await h.history();
    h.say("Mast up. ");
    h.leave();
    await h.end();
    h.greet(false);
    h.prompt("two", "Row", "elsewhere");
    h.say("Past the rocks we go again. ");
    await h.history();
    const drawn = h.drawn();
    const next = drawn.indexOf("> Row");
    expect(drawn.slice(0, next).join(""), "OWN_TEXT").toBe("> Set sail[mast]Mast up. ");
    expect(drawn.slice(next), "LATER_TEXT").toEqual(["> Row", "Past the rocks we go again. "]);
  });
}

for (const shown of ["a question", "an approval"])
  test(`#6832 a call history has not read yet stays on the running turn below ${shown}`, async () => {
    const h = voyage("claude");
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.lag();
    if (shown === "a question") {
      h.ask("mast");
      h.request("mast");
    } else h.approval(h.call("mast"));
    h.leave();
    h.greet();
    await h.history();
    expect(h.drawn().slice(0, 3), "UNREAD_CALL").toEqual(["> Set sail", "Oars out. ", "> Row"]);
    expect(h.drawn().slice(3).join("")).toBe(shown === "a question" ? "[mast]{mast}" : "[mast]");
  });

test("#6832 an answered question is drawn once when its answer came while the page was away", async () => {
  const h = voyage("claude");
  h.prompt("one", "Set sail", "elsewhere");
  h.say("Oars out. ");
  await h.end();
  h.prompt("two", "Row");
  h.approval(h.call("mast"));
  h.leave();
  h.finish("mast");
  h.greet();
  await h.history();
  h.say("Mast up. ");
  h.leave();
  h.ask("sail");
  h.greet();
  h.request("sail");
  h.leave();
  h.answer("sail");
  h.greet();
  await h.history();
  expect(
    h.cards().map((e) => [e.requestId, !!e.answers]),
    "ONE_CARD",
  ).toEqual([["sail", true]]);
});

for (const backend of BACKENDS) {
  test(`#6832 the prompt of another client's ended turn takes its place above the reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row");
    h.say("Past the rocks. ");
    h.leave();
    h.greet();
    await h.history();
    expect(h.drawn(), "ITS_PROMPT").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "Past the rocks. ",
    ]);
  });

  test(`#6832 text the page missed above a question is drawn above its card, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.leave();
    h.say("Oars out. ");
    h.ask("sail");
    h.greet();
    h.request("sail");
    h.answer("sail");
    h.say("Past the rocks we go again. ");
    await h.history();
    expect(h.drawn(), "MISSED_ABOVE").toEqual([
      "> Set sail",
      "Oars out. [sail]Past the rocks we go again. {sail}",
    ]);
  });

  test(`#6832 text of the next turn leaves a reply the page saw end, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.say("Past the rocks we go again. ");
    await h.history();
    expect(h.drawn(), "NEXT_TURN_TEXT").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "Past the rocks we go again. ",
    ]);
  });
}

test.each(BACKENDS)(
  "#6832 an approved call and the text below it stay on the running reply after a second reconnect, %s",
  async (backend) => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.greet(false);
    h.prompt("two", "Row", "elsewhere");
    h.approval(h.call("mast"));
    h.finish("mast");
    h.say("Mast up. ");
    h.leave();
    h.greet();
    await h.history();
    expect(h.drawn(), "NOTHING_LOST").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "[mast]Mast up. ",
    ]);
  },
);

test.each(BACKENDS)(
  "#6832 an approved call stays while history still ends on the turn before, %s",
  async (backend) => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    await h.end();
    h.leave();
    h.lag();
    h.prompt("two", "Row", "elsewhere");
    const mast = h.call("mast");
    h.greet();
    await h.history();
    h.approval(mast);
    h.finish("mast");
    const before = ["> Set sail", "Oars out. "];
    for (const back of [false, true]) {
      if (back) {
        h.leave();
        h.greet();
      }
      await h.history();
      expect(h.drawn(), "CALL_NOT_SAVED").toEqual([...before, "[mast]"]);
    }
    h.say("Mast up. ");
    expect(h.drawn(), "ONE_REPLY").toEqual([...before, "[mast]Mast up. "]);
    h.catchUp();
    await h.history();
    expect(h.drawn(), "SAVED").toEqual([...before, "> Row", "[mast]Mast up. "]);
  },
);

test("#6832 an answer given while the page was away settles the card after a missed call", async () => {
  const h = voyage("claude");
  h.leave();
  h.prompt("one", "Set sail", "elsewhere");
  h.call("mast");
  h.greet(false);
  await h.history();
  h.finish("mast");
  h.say("Past the rocks we go again. ");
  h.leave();
  h.ask("sail");
  h.greet(false);
  h.request("sail");
  h.leave();
  h.answer("sail");
  h.greet(false);
  await h.history();
  expect(
    h.cards().map((e) => [e.requestId, !!e.answers]),
    "ONE_CARD",
  ).toEqual([["sail", true]]);
});

for (const [missed, below] of [
  ["a call", false],
  ["a question", true],
] as const)
  test(`#6832 the reply above ${missed} the page missed is not repeated by a second reconnect`, async () => {
    const h = voyage("claude");
    h.prompt("one", "Set sail");
    h.finish(h.call("mast").id);
    h.say("Past the rocks we go again. ");
    h.leave();
    if (below) h.ask("sail");
    else h.call("sail");
    h.greet(false);
    if (below) {
      h.request("sail");
      h.defer("sail");
    } else h.finish("sail");
    h.say("Pylos ahead. ");
    for (const _ of ["once", "twice"]) {
      await h.history();
      expect(
        h
          .drawn()
          .join("")
          .match(/Past the rocks/g),
        "TEXT_ONCE",
      ).toHaveLength(1);
      expect(
        h
          .drawn()
          .join("")
          .match(/Pylos ahead/g),
        "TEXT_KEPT",
      ).toHaveLength(1);
      h.leave();
      h.greet(false);
    }
  });

test("#6832 an ended reply that has its text in another order gives none of it to the next turn", async () => {
  const h = voyage("claude");
  h.prompt("one", "Set sail", "elsewhere");
  h.finish(h.call("mast").id);
  h.say("Past the rocks we go again. ");
  h.leave();
  h.ask("sail");
  h.greet(false);
  h.request("sail");
  h.defer("sail");
  h.say("Pylos ahead. ");
  await h.history();
  await h.end();
  h.prompt("two", "Row", "elsewhere");
  h.leave();
  h.greet(false);
  await h.history();
  expect(h.drawn().at(-1), "OWN_TEXT").toBe("> Row");
  expect(
    h
      .drawn()
      .join("")
      .match(/Pylos ahead/g),
  ).toHaveLength(1);
});

test("#6832 an approval drawn before any history stays on its own turn, below both prompts", async () => {
  const h = voyage("pi");
  h.prompt("one", "Set sail", "elsewhere");
  h.leave();
  h.say("Oars out. ");
  await h.end();
  h.prompt("two", "Row", "elsewhere");
  const call = h.call("mast");
  h.approval(call);
  h.greet();
  h.finish("mast");
  await h.history();
  expect(h.drawn(), "OWN_CALL").toEqual(["> Set sail", "Oars out. ", "> Row", "[mast]"]);
});

test("#6832 calls the host leaves out of a long reply do not move to the next turn", async () => {
  const h = voyage("claude");
  h.prompt("one", "Set sail");
  const cargo = "amphora ".repeat(200);
  for (let i = 0; i < 400; i++)
    h.finish(h.call(`jar-${i}`, "Write", { file_path: `${i}.md`, content: cargo }).id);
  h.leave();
  await h.end();
  h.greet(false);
  h.prompt("two", "Row", "elsewhere");
  const [reply] = await h.history().then((rows) => rows.filter((row) => row.role === "assistant"));
  expect(reply!.toolCalls).toHaveLength(400);
  expect(h.drawn().at(-1), "OWN_CALLS").toBe("> Row");
  expect(h.drawn().at(-2)!.match(/jar-/g), "OWN_CALLS").toHaveLength(400);
});

test("#6832 the next turn's text moves off its reply once history catches up with the missed end", async () => {
  const h = voyage("pi");
  h.prompt("one", "Set sail");
  h.say("Oars out. ");
  h.leave();
  h.finish(h.call("mast").id, "Raised");
  h.say("Mast up. ");
  await h.end();
  h.greet();
  h.prompt("two", "Row", "elsewhere");
  h.say("Past the rocks we go again. ");
  // The last reply and the next prompt are not read yet.
  h.lag(2);
  await h.history();
  expect(h.drawn().join(""), "FILE_BEHIND").toContain("Past the rocks we go again. ");
  h.catchUp();
  await h.history();
  expect(h.drawn(), "NEXT_TURN").toEqual([
    "> Set sail",
    "Oars out. [mast]",
    "Mast up. ",
    "> Row",
    "Past the rocks we go again. ",
  ]);
});

for (const backend of BACKENDS)
  for (const kind of ["approval", "call"])
    test(`#6832 an unsaved ${kind} below a call the page missed stays on the next turn, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.say("Oars out. ");
      h.leave();
      await h.end();
      h.greet();
      h.prompt("two", "Row", "elsewhere");
      h.say("Past the rocks we go again. ");
      h.leave();
      h.call("mast");
      h.greet();
      h.finish("mast", "Raised");
      h.lag();
      const wind = h.call("wind", "Bash", { command: "row" });
      if (kind === "approval") h.approval(wind);
      h.finish("wind");
      await h.history();
      expect(h.drawn().join(""), "NOTHING_LOST").toBe(
        "> Set sailOars out. > RowPast the rocks we go again. [mast][wind]",
      );
    });

for (const backend of BACKENDS)
  test(`#6832 an unsaved approval below a missed step with text joins that step, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    h.finish(h.call("mast").id, "Raised");
    h.greet(false);
    h.lag();
    h.approval(h.call("wind", "Bash", { command: "row" }));
    await h.history();
    expect(h.drawn(), "SAME_STEP").toEqual(["> Set sail", "Oars out. [mast][wind]"]);
  });

test("#6832 the next turn's call moves off a long reply the host shortened", async () => {
  const h = voyage("claude");
  h.prompt("one", "Set sail");
  const cargo = "amphora ".repeat(200);
  for (let i = 0; i < 400; i++)
    h.finish(h.call(`jar-${i}`, "Write", { file_path: `${i}.md`, content: cargo }).id);
  h.leave();
  await h.end();
  h.greet();
  h.prompt("two", "Row", "elsewhere");
  h.lag();
  h.call("crew");
  for (const when of ["read", "read again"]) {
    await h.history();
    expect(h.drawn().at(-1), `NEXT_TURN, ${when}`).toBe("[crew]");
    expect(h.drawn().at(-3)!.match(/jar-/g), `OWN_CALLS, ${when}`).toHaveLength(400);
    expect(h.drawn().at(-3), `NOT_THE_PREVIOUS_TURN, ${when}`).not.toContain("[crew]");
  }
});

test("#6832 a reply that missed text on both sides of a call keeps what it drew", async () => {
  const h = voyage("pi");
  h.prompt("one", "Set sail", "elsewhere");
  h.leave();
  h.say("Oars out. ");
  h.greet(false);
  h.say("Now the ");
  const mast = h.call("mast");
  h.leave();
  h.approval(mast);
  h.finish("mast");
  h.say("Mast up. ");
  await h.end();
  h.prompt("two", "Row", "elsewhere");
  h.greet(false);
  h.finish(h.call("oars").id);
  h.say("Past the rocks. ");
  await h.history();
  const drawn = h.drawn();
  const next = drawn.indexOf("> Row");
  expect(drawn.slice(0, next).join(""), "OWN_TEXT").toBe(
    "> Set sailOars out. Now the [mast]Mast up. ",
  );
  expect(drawn.slice(next), "LATER_TEXT").toEqual(["> Row", "[oars]Past the rocks. "]);
});

test("#6832 text after a gap that starts like the missed text is still the ended reply's own", async () => {
  const h = voyage("claude");
  h.prompt("one", "Set sail", "elsewhere");
  h.say("Row now. ");
  h.leave();
  h.say("Resin on the oars. ");
  h.greet(false);
  h.say("Rest. ");
  h.leave();
  await h.end();
  h.greet(false);
  h.prompt("two", "Row", "elsewhere");
  h.say("Past the rocks we go again. ");
  await h.history();
  expect(h.drawn(), "OWN_TEXT").toEqual([
    "> Set sail",
    "Row now. Resin on the oars. Rest. ",
    "> Row",
    "Past the rocks we go again. ",
  ]);
});

test("#6832 a question's saved step keeps its missed text and what is written below it", async () => {
  const h = voyage("pi");
  h.prompt("one", "Set sail", "elsewhere");
  h.leave();
  h.finish(h.call("mast").id);
  h.say("Past the rocks we go again. ");
  h.ask("sail");
  h.greet();
  h.request("sail");
  h.answer("sail");
  h.say("Pylos ahead. ");
  await h.history();
  expect(h.drawn().join(""), "NOTHING_LOST").toBe(
    "> Set sail[mast]Past the rocks we go again. [sail]Pylos ahead. {sail}",
  );
});

test("#6832 text below an earlier step of an ended turn stays above the next turn's text", async () => {
  const h = voyage("pi");
  h.prompt("one", "Set sail", "elsewhere");
  h.say("Oars out. ");
  h.finish(h.call("mast").id);
  h.leave();
  h.finish(h.call("sheet").id);
  h.greet(false);
  await h.history();
  h.say("Aye. ");
  h.leave();
  await h.end();
  h.greet(false);
  h.prompt("two", "Row", "elsewhere");
  h.say("Past the rocks we go again. ");
  await h.history();
  const drawn = h.drawn();
  const next = drawn.indexOf("> Row");
  expect(drawn.slice(0, next).join(""), "OWN_TEXT").toBe("> Set sailOars out. [mast][sheet]Aye. ");
  expect(drawn.slice(next), "LATER_TEXT").toEqual(["> Row", "Past the rocks we go again. "]);
});

for (const backend of BACKENDS) {
  for (const by of ["here", "elsewhere"] as const)
    test(`#6832 text stays below two missed calls, prompt sent ${by}, ${backend}`, async () => {
      const h = voyage(backend);
      if (by === "elsewhere") h.leave();
      h.prompt("one", "Set sail", by);
      if (by === "here") h.leave();
      for (const id of ["mast", "sheet"]) h.finish(h.call(id).id);
      h.greet();
      h.say("Past the rocks we go again. ");
      await h.history();
      expect(h.drawn().join(""), "BELOW_THE_CALLS").toBe(
        "> Set sail[mast][sheet]Past the rocks we go again. ",
      );
    });

  test(`#6832 an approval decided while the page was away keeps the text below it on the running turn, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.greet(false);
    h.prompt("two", "Row", "elsewhere");
    h.approval(h.call("mast"));
    h.leave();
    h.finish("mast");
    h.greet(false);
    h.say("Past the rocks we go again. ");
    await h.history();
    expect(h.drawn(), "NOTHING_LOST").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "[mast]Past the rocks we go again. ",
    ]);
  });

  test(`#6832 a deferred question keeps the text below it on the running turn after a second reconnect, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.say("Past the rocks we go again. ");
    h.leave();
    h.greet();
    await h.history();
    const drawn = h.drawn();
    expect(drawn.slice(0, 3), "OWN_ROWS").toEqual(["> Set sail", "Oars out. ", "> Row"]);
    expect(drawn.slice(3).join(""), "NOTHING_LOST").toContain("Past the rocks we go again. ");
    expect(
      drawn
        .slice(3)
        .join("")
        .match(/\[sail\]/g),
      "NOTHING_LOST",
    ).toHaveLength(1);
  });
}

test("#6832 an ended reply drawn out of order keeps its own text above the next prompt", async () => {
  const h = voyage("claude");
  h.leave();
  h.prompt("one", "Set sail", "elsewhere");
  const mast = h.call("mast");
  h.greet(false);
  await h.history();
  h.finish(mast.id);
  h.say("Oars out. ");
  h.leave();
  const sheet = h.call("sheet");
  h.approval(sheet);
  h.greet(false);
  await h.history();
  h.finish(sheet.id);
  h.say("Mast up. ");
  await h.end();
  h.prompt("two", "Row");
  h.leave();
  h.greet(false);
  await h.history();
  const drawn = h.drawn();
  expect(drawn.slice(drawn.indexOf("> Row")).join(""), "OWN_TEXT").toBe("> Row");
  for (const text of [/Oars out/g, /Mast up/g])
    expect(drawn.join("").match(text), "TEXT_ONCE").toHaveLength(1);
});

for (const backend of BACKENDS) {
  /** Another client's turn that ended while this page was away, unheard. */
  const missedEnd = async (say = "Oars out. ") => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.say(say);
    h.leave();
    await h.end();
    return h;
  };

  test(`#6832 text below two saved steps of the next turn is kept, ${backend}`, async () => {
    const h = await missedEnd();
    h.greet(false);
    h.prompt("two", "Row", "elsewhere");
    h.approval(h.call("mast"));
    h.finish("mast");
    h.finish(h.call("sheet").id);
    h.say("Past the rocks we go again. ");
    await h.history();
    const drawn = h.drawn();
    expect(drawn.slice(0, 3), "OWN_ROWS").toEqual(["> Set sail", "Oars out. ", "> Row"]);
    expect(drawn.slice(3).join(""), "NOTHING_LOST").toBe(
      "[mast][sheet]Past the rocks we go again. ",
    );
    expect(h.buffer().messages.map((m) => m.isStreaming)).toEqual(
      drawn.map((_, i) => i === drawn.length - 1),
    );
    await h.end();
    await h.history();
    expect(h.drawn().join(""), "SAVED_ONCE").toBe(
      "> Set sailOars out. > Row[mast][sheet]Past the rocks we go again. ",
    );
  });

  for (const second of ["call", "text and call"])
    test(`#6832 an unsaved ${second} below a missed step stays on its turn, ${backend}`, async () => {
      const h = await missedEnd();
      h.prompt("two", "Row", "elsewhere");
      h.finish(h.call("mast").id);
      h.lag();
      h.greet();
      if (second !== "call") h.say("Mast up. ");
      h.approval(h.call("sheet"));
      h.finish("sheet");
      await h.history();
      const text = second === "call" ? "" : "Mast up. ";
      expect(h.drawn(), "NOTHING_LOST").toEqual([
        "> Set sail",
        "Oars out. ",
        "> Row",
        `[mast]${text}[sheet]`,
      ]);
    });

  test(`#6832 text and a call below a deferred question are kept while history is behind, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("two", "Row");
    h.leave();
    h.ask("sail");
    h.greet(false);
    h.request("sail");
    h.lag();
    h.defer("sail");
    h.say("Past the rocks we go again. ");
    h.ask("oars");
    await h.history();
    expect(h.drawn().join("").replace("{sail}", ""), "NOTHING_LOST").toBe(
      "> Row[sail]Past the rocks we go again. [oars]",
    );
    expect(h.cards()).toMatchObject([{ requestId: "sail", turnId: "two" }]);
  });

  for (const later of ["Past the rocks we go again. ", "Aye. "])
    test(`#6832 a short text above a missed end stays off the next prompt, next text ${later.trim()}, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail", "elsewhere");
      h.leave();
      h.say("Oars out. ");
      h.greet(false);
      h.say("Aye. ");
      h.leave();
      h.say("Mast up. ");
      await h.end();
      h.greet(false);
      h.prompt("two", "Row", "elsewhere");
      h.say(later);
      h.leave();
      h.say("Pylos ahead. ");
      h.greet(false);
      await h.history();
      expect(h.drawn().slice(0, 3), "OWN_TEXT").toEqual([
        "> Set sail",
        "Oars out. Aye. Mast up. ",
        "> Row",
      ]);
      expect(h.drawn().slice(3), "LATER_TEXT").toEqual([later]);
      await h.end();
      h.leave();
      h.greet(false);
      await h.history();
      expect(h.drawn(), "SAVED_TEXT").toEqual([
        "> Set sail",
        "Oars out. Aye. Mast up. ",
        "> Row",
        `${later}Pylos ahead. `,
      ]);
    });

  test(`#6832 a row of an earlier replay does not become the next turn's, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.ask("oars");
    h.leave();
    h.request("oars");
    h.greet();
    await h.history();
    h.answer("oars");
    h.leave();
    h.say("Oars out. ");
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.approval(h.call("mast"));
    h.finish("mast");
    h.say("Past the rocks we go again. ");
    await h.history();
    const drawn = h.drawn();
    const next = drawn.indexOf("> Row");
    expect(drawn.slice(0, next).join("").replace("{oars}", ""), "OWN_ROW").toBe(
      "> Set sail[oars]Oars out. ",
    );
    expect(drawn.slice(next), "NEXT_TURN").toEqual(["> Row", "[mast]Past the rocks we go again. "]);
  });

  test(`#6832 a repeated reply of an ended turn does not cover the next saved reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.leave();
    h.finish(h.call("mast").id);
    h.greet();
    await h.history();
    h.say("Past the rocks we go again. ");
    h.say("Now the ");
    h.leave();
    h.say("Mast up. ");
    h.call("sheet");
    h.greet();
    h.finish("sheet");
    h.say("Main ho. ");
    await h.history();
    await h.end();
    h.prompt("two", "Row");
    h.leave();
    h.say("Now. ");
    h.call("oars");
    h.greet();
    await h.history();
    const drawn = h.drawn();
    expect(drawn.slice(drawn.indexOf("> Row")).filter(Boolean), "SAVED_REPLY").toEqual([
      "> Row",
      "Now. [oars]",
    ]);
  });

  for (const [read, first] of [
    ["succeeds", true],
    ["fails", true],
    ["succeeds", false],
    ["fails", false],
  ] as const)
    test(`#6832 the page reads its ${first ? "first" : "next"} reply again at the turn's end, and that read ${read}, ${backend}`, async () => {
      const h = voyage(backend);
      const reads = () => Socket.last.sent.filter((frame) => frame.type === "session_resume");
      const above = first ? [] : ["> Set sail", "Mast up. "];
      if (!first) {
        h.prompt("one", "Set sail", "elsewhere");
        h.say("Mast up. ");
        await h.end();
      }
      h.prompt("two", "Row");
      h.leave();
      h.say("Oars out. ");
      h.greet(false);
      // The reply is not saved until its step ends.
      await h.history();
      const before = reads().length;
      await h.end();
      expect(reads().length - before, "READ_AGAIN").toBe(1);
      expect(h.buffer().isStreaming).toBe(false);
      if (read === "fails") {
        const failed = {
          type: "error",
          sessionId: SESSION,
          code: "SESSION_LOAD_ERROR",
          message: "The session could not be loaded.",
        };
        Socket.last.raw(JSON.stringify(failed));
        // Nothing is made up, and the next reconnect reads it.
        const placeholder = first ? [""] : [];
        expect(h.drawn(), "NOTHING_FALSE").toEqual([...above, "> Row", ...placeholder]);
        h.leave();
        h.greet(false);
      }
      await h.history();
      expect(h.drawn(), "ONE_REPLY").toEqual([...above, "> Row", "Oars out. "]);
      expect(h.buffer().messages.at(-1)).toMatchObject({ turnId: "two", isStreaming: false });
    });

  test(`#6832 the next turn's thinking does not stay on a reply whose end was missed, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.think("Which wind? ");
    h.leave();
    h.say("Oars out. ");
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.think("Past the rocks? ");
    await h.history();
    const thought = (text: string) =>
      h.buffer().messages.findIndex((m) => m.thinking?.includes(text));
    expect(thought("Past the rocks? "), "LATER_THOUGHT").toBe(h.buffer().messages.length - 1);
    expect(h.buffer().messages.at(-2), "NEXT_PROMPT").toMatchObject({ content: "Row" });
    expect(h.buffer().messages.at(-1)!.thinking).toBe("Past the rocks? ");
  });

  for (const between of ["at once", "after another reconnect"])
    test(`#6832 all text of the next turn moves off a reply whose end was missed, ${between}, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.say("Oars out. ");
      h.leave();
      await h.end();
      h.greet();
      h.prompt("two", "Row", "elsewhere");
      h.say("Past the rocks ");
      if (between === "after another reconnect") {
        h.leave();
        h.greet();
      }
      h.say("we go again. ");
      await h.history();
      expect(h.drawn(), "LATER_TEXT").toEqual([
        "> Set sail",
        "Oars out. ",
        "> Row",
        "Past the rocks we go again. ",
      ]);
      expect(h.buffer().messages.map((m) => m.isStreaming)).toEqual([false, false, false, true]);
    });

  test(`#6832 the next turn does not take over a reply that history filled before its end, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    h.greet();
    await h.history();
    h.leave();
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.say("Past the rocks we go again. ");
    await h.history();
    expect(h.drawn(), "NEXT_TURN").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "Past the rocks we go again. ",
    ]);
  });

  test(`#6832 a call ID used again stays on the next turn when the first call was missed, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    h.finish(h.call("mast").id, "Raised");
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.lag();
    h.call("mast");
    h.say("Past the rocks we go again. ");
    await h.history();
    expect(h.drawn().join(""), "EACH_TURN_ITS_CALL").toBe(
      "> Set sailOars out. [mast]> Row[mast]Past the rocks we go again. ",
    );
  });

  test(`#6832 a waiting question of an earlier turn stays above the prompt of the turn that runs, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    await h.end();
    h.greet();
    const waiting = h.cards();
    h.prompt("two", "Row");
    h.leave();
    h.greet();
    expect(waiting, "WAITS").toHaveLength(1);
    expect(h.drawn().join(""), "ABOVE_THE_PROMPT").toBe("{sail}> Row");
  });

  test(`#6832 a call ID used again by the next turn stays on both turns, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.finish(h.call("mast").id, "Raised");
    h.say("Mast up. ");
    h.leave();
    await h.end();
    h.greet(false);
    h.prompt("two", "Row", "elsewhere");
    h.call("mast");
    h.say("Past the rocks we go again. ");
    await h.history();
    const both = "> Set sail[mast]Mast up. > Row[mast]Past the rocks we go again. ";
    expect(h.drawn().join(""), "EACH_TURN_ITS_CALL").toBe(both);
    h.finish("mast", "Lowered");
    await h.end();
    await h.history();
    expect(h.drawn().join(""), "SAVED_ONCE").toBe(both);
  });
}

for (const backend of BACKENDS) {
  test(`#6832 a turn that goes on after a waiting question the page missed runs, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet(false);
    h.finish(h.call("oars").id);
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
    expect(h.drawn().at(-1)).toBe("[oars]{sail}");
  });

  test(`#6832 an approval below a waiting question the page missed is part of its reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet();
    h.approval(h.call("wind", "Bash", { command: "row" }));
    await h.history();
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
    expect(h.buffer().messages.filter((m) => m.isStreaming)).toHaveLength(1);
    expect(h.drawn().join(""), "ONE_REPLY").toContain("[wind]");
  });

  test(`#6832 a call below a waiting question the page missed joins its reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.say("Mast up. ");
    h.greet();
    h.call("wind");
    h.leave();
    h.finish("wind");
    h.greet();
    await h.history();
    expect(h.drawn().join(""), "CALL_ONCE").toBe(
      backend === "pi"
        ? "> Set sailOars out. [sail]{sail}Mast up. [wind]"
        : "> Set sailOars out. [sail]Mast up. [wind]{sail}",
    );
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
  });

  test(`#6832 a waiting question of the turn that runs is no part of an ended reply above it, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet();
    h.call("wind");
    h.leave();
    h.finish("wind");
    h.greet();
    await h.history();
    expect(h.drawn().join(""), "CALL_ONCE").toBe(
      backend === "pi"
        ? "> Set sailOars out. > Row[sail]{sail}[wind]"
        : "> Set sailOars out. > Row[sail][wind]{sail}",
    );
    expect(
      h
        .buffer()
        .messages.map((m) => m.isStreaming)
        .lastIndexOf(true),
      "RUNS",
    ).toBe(h.buffer().messages.length - 1);
  });

  test(`#6832 an approval below a question the page answers for stays in the running reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.finish(h.call("oars").id);
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.lag();
    h.ask("sail");
    h.request("sail");
    await h.history();
    h.defer("sail");
    h.lag();
    h.approval(h.call("wind", "Bash", { command: "row" }));
    await h.history();
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
    h.say("Past the rocks we go again. ");
    await h.history();
    const running = h.buffer().messages.filter((m) => m.isStreaming);
    expect(running, "ONE_REPLY").toHaveLength(1);
    expect(h.drawn().at(-1), "ONE_REPLY").toContain("[wind]Past the rocks we go again. ");
  });

  test(`#6832 a full output stays when history shortens it and its call ID was used before, ${backend}`, async () => {
    const h = voyage(backend);
    const cargo = "amphora ".repeat(100_000);
    h.prompt("one", "Set sail", "elsewhere");
    h.finish(h.call("oars").id, `One ${cargo}`);
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.finish(h.call("oars").id, `Two ${cargo}`);
    h.leave();
    await h.end();
    h.greet(false);
    await h.history();
    expect(h.drawn(), "EACH_TURN_ITS_CALL").toEqual(["> Set sail", "[oars]", "> Row", "[oars]"]);
    // Claude's saved file gives both calls the later result.
    expect(h.buffer().messages.at(-1)!.toolCalls[0]!.output === `Two ${cargo}`, "FULL_OUTPUT").toBe(
      true,
    );
  });

  test(`#6832 an approval with a call ID used before is drawn once after its turn ends, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.leave();
    h.approval(h.call("oars", "Bash", { command: "row" }));
    h.finish("oars");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.greet();
    h.approval(h.call("oars", "Bash", { command: "row" }));
    await h.history();
    h.finish("oars");
    h.leave();
    h.say("Mast up. ");
    await h.end();
    h.greet(false);
    await h.history();
    expect(h.drawn().join(""), "EACH_CALL_ONCE").toBe("> Set sail[oars]> Row[oars]Mast up. ");
  });
}

/** What the page sends for text typed in the composer: an answer, or nothing if
 * the text is an ordinary message. */
async function type(h: ReturnType<typeof voyage>, text: string) {
  let sent: Promise<string> | undefined;
  const { getState } = h.root.stores.chat;
  const taken = takeComposerTextAsAnswer(getState(), SESSION, text, (answer) => {
    sent = h.root.answers.submit(answer);
  });
  await sent;
  return taken;
}

for (const backend of BACKENDS)
  for (const kind of KINDS) {
    test(`#6925 typed text answers the question asked after a waiting ${kind} on the same saved row, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.askBoth("harbour", "crew", kind);
      h.request("harbour", kind);
      h.defer("harbour");
      h.leave();
      h.greet();
      await h.history();
      expect(h.drawn(), "SAVED_ROW").toEqual(["> Set sail", "[harbour][crew]{harbour}{crew}"]);
      expect(h.buffer().askUser, "WAITING").toMatchObject({ requestId: "harbour", awaiting: true });

      h.request("crew");
      expect(h.buffer().askUser?.requestId, "ASKED_LAST").toBe("crew");
      expect(await type(h, "Forty rowers"), "TYPED_ANSWER").toBe(true);
      expect(h.answers(), "ONE_ANSWER").toMatchObject([
        {
          requestId: "crew",
          turnId: "one",
          answers: { "Which harbour first?": "Forty rowers" },
        },
      ]);
      expect(await type(h, "Fifty rowers"), "SENT_ONCE").toBe(false);
      expect(h.answers()).toHaveLength(1);
      expect(h.cards().find((e) => e.requestId === "crew")).toMatchObject({ typed: true });

      const older = h.cards().find((e) => e.requestId === "harbour")!;
      expect(older, "OLDER_OPEN").toMatchObject({ awaiting: true, turnId: "one" });
      expect(older.cancelled ?? older.answers, "OLDER_OPEN").toBeUndefined();
    });

    for (const seen of [true, false])
      test(`#6925 a waiting ${kind} the page has ${seen ? "" : "not "}seen does not take typed text from the open question, ${backend}`, async () => {
        const h = voyage(backend);
        h.prompt("one", "Set sail");
        if (!seen) h.leave();
        h.askBoth("harbour", "crew", kind);
        h.request("harbour", kind);
        h.defer("harbour");
        if (seen) h.leave();
        h.request("crew");
        h.greet();
        expect(h.buffer().askUser?.requestId, "OPEN_BEFORE_HISTORY").toBe("crew");
        await h.history();
        expect(h.buffer().askUser?.requestId, "OPEN_AFTER_HISTORY").toBe("crew");
        expect(await type(h, "Forty rowers"), "TYPED_ANSWER").toBe(true);
        expect(h.answers(), "ONE_ANSWER").toMatchObject([{ requestId: "crew", turnId: "one" }]);
        expect(
          Object.fromEntries(h.cards().map((e) => [e.requestId, !!e.awaiting])),
          "BOTH_CARDS",
        ).toEqual({ harbour: true, crew: false });
        expect(h.cards()).toHaveLength(2);
      });
  }

for (const backend of BACKENDS)
  test(`#6925 the older question is answered on its card, with its own request and turn, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.askBoth("harbour", "crew");
    h.request("harbour");
    h.defer("harbour");
    h.leave();
    h.greet();
    await h.history();
    h.request("crew");
    await h.root.answers.submit({
      requestId: "harbour",
      sessionId: SESSION,
      turnId: "one",
      payload: { kind: "ask_user", answers: { "Which harbour first?": "Pylos" } },
    });
    expect(await type(h, "Forty rowers"), "TYPED_ANSWER").toBe(true);
    expect(
      h.answers().map((a) => [a.requestId, a.turnId, a.answers]),
      "OWN_ANSWERS",
    ).toEqual([
      ["harbour", "one", { "Which harbour first?": "Pylos" }],
      ["crew", "one", { "Which harbour first?": "Forty rowers" }],
    ]);
  });

for (const backend of BACKENDS)
  test(`#6925 typed text stays a message while only a waiting question is left, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.askBoth("harbour", "crew");
    h.request("harbour");
    h.defer("harbour");
    h.request("crew");
    h.answer("crew");
    h.leave();
    h.greet();
    await h.history();
    expect(await type(h, "Row on"), "ORDINARY_MESSAGE").toBe(false);
    expect(h.answers()).toEqual([]);
    expect(h.cards().find((e) => e.requestId === "harbour")).toMatchObject({ awaiting: true });
  });

for (const backend of BACKENDS)
  test(`#6925 typed text stays a message once the open question only waits, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.ask("harbour");
    h.request("harbour");
    h.leave();
    h.defer("harbour");
    h.greet();
    expect(await type(h, "Row on"), "MESSAGE_BEFORE_HISTORY").toBe(false);
    await h.history();
    expect(await type(h, "Row on"), "MESSAGE_AFTER_HISTORY").toBe(false);
    expect(h.answers()).toEqual([]);
    expect(h.cards()).toMatchObject([{ requestId: "harbour", awaiting: true }]);
  });

for (const backend of BACKENDS)
  test(`#6925 a waiting question takes the place of one the page has answered, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.askBoth("harbour", "crew");
    h.request("harbour");
    h.defer("harbour");
    h.request("crew");
    expect(await type(h, "Forty rowers")).toBe(true);
    const { requestId, turnId, submissionId } = h.answers()[0]!;
    h.receipt({ requestId, turnId, submissionId, state: "accepted" });
    h.leave();
    h.answer("crew");
    h.greet();
    expect(h.buffer().askUser?.requestId, "WAITS_BEFORE_HISTORY").toBe("harbour");
    await h.history();
    expect(h.buffer().askUser?.requestId, "WAITS_AFTER_HISTORY").toBe("harbour");
  });

for (const backend of BACKENDS)
  for (const by of ["here", "elsewhere"] as const)
    test(`#6832 a call of the next turn is drawn once when history comes only then, prompted ${by}, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.say("Oars out. ");
      h.leave();
      await h.end();
      h.greet();
      h.prompt("two", "Row", by);
      h.call("crew");
      h.finish("crew");
      h.say("Row on. ");
      await h.end();
      await h.history();
      expect(h.drawn(), "EACH_CALL_ONCE").toEqual([
        "> Set sail",
        "Oars out. ",
        "> Row",
        ...(backend === "pi" ? ["[crew]", "Row on. "] : ["[crew]Row on. "]),
      ]);
    });

/** Another client's turn `two` starts while the page misses the end of `one`. */
async function missTurnEnd(h: ReturnType<typeof voyage>) {
  h.leave();
  await h.end();
  h.prompt("two", "Row", "elsewhere");
}

for (const backend of BACKENDS) {
  for (const by of ["a call", "an approval"] as const)
    test(`#6832 ${by} below two saved calls of a turn whose start was missed stays, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.finish(h.call("oars").id);
      h.say("Oars out. ");
      await missTurnEnd(h);
      h.finish(h.call("mast").id);
      h.finish(h.call("sail").id);
      h.greet();
      h.lag();
      const call = h.call("wind", "Bash", { command: "row" });
      if (by === "an approval") h.approval(call);
      else h.finish("wind");
      await h.history();
      const rows = [
        "> Set sail",
        ...(backend === "pi" ? ["[oars]", "Oars out. "] : ["[oars]Oars out. "]),
        "> Row",
        ...(backend === "pi" ? ["[mast]", "[sail][wind]"] : ["[mast][sail][wind]"]),
      ];
      expect(h.drawn(), "UNSAVED_CALL").toEqual(rows);
      expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
      if (by === "an approval") h.finish("wind");
      h.catchUp();
      h.leave();
      h.greet();
      await h.history();
      expect(h.drawn().join(""), "SAVED_ONCE").toBe(rows.join(""));
    });

  for (const alone of [true, false])
    for (const text of ["Row. ", "Past the rocks we go again. "])
      test(`#6832 text below a call left on an ended reply stays, ${alone ? "one chat runs" : "two chats run"}, ${text.trim()}, ${backend}`, async () => {
        const h = voyage(backend);
        h.prompt("one", "Set sail");
        h.leave();
        h.say("Oars out. ");
        await h.end();
        h.prompt("two", "Row", "elsewhere");
        h.say("Mast up. ");
        h.approval(h.call("wind", "Bash", { command: "row" }));
        h.greet(alone);
        h.finish("wind");
        await h.history();
        h.say(text);
        h.leave();
        h.greet(alone);
        await h.history();
        expect(h.drawn().join(""), "UNSAVED_TEXT").toBe(
          `> Set sailOars out. > RowMast up. [wind]${text}`,
        );
        expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
      });

  for (const named of ["", ", its turn known from its prompt", ", its turn known from its text"])
    for (const below of ["text", "nothing"] as const)
      test(`#6832 an unsaved call left on an ended reply moves below the next prompt, ${below} below it${named}, ${backend}`, async () => {
        const h = voyage(backend);
        h.prompt("one", "Set sail");
        if (named.includes("prompt")) h.take();
        if (named.includes("text")) h.say("Oars ");
        h.leave();
        h.say(named.includes("text") ? "out. " : "Oars out. ");
        await h.end();
        h.prompt("two", "Row", "elsewhere");
        h.finish(h.call("mast").id);
        h.lag();
        h.approval(h.call("wind", "Bash", { command: "row" }));
        h.greet();
        h.finish("wind");
        await h.history();
        if (below === "text") h.say("Past the rocks. ");
        h.leave();
        h.greet();
        await h.history();
        expect(h.drawn().join(""), "UNSAVED_CALL").toBe(
          `> Set sailOars out. > Row[mast][wind]${below === "text" ? "Past the rocks. " : ""}`,
        );
      });

  test(`#6832 what an ended reply held of the next turn stays when this page has queued a prompt, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    await missTurnEnd(h);
    h.greet(false);
    h.say("Past the rocks. ");
    h.root.stores.chat
      .getState()
      .addUserMessage(SESSION, "Beach the ship", "typed", undefined, { requestId: "send-three" });
    await h.history();
    expect(h.drawn().join(""), "RUNNING_TEXT").toContain("Oars out. > RowPast the rocks. ");
  });

  for (const below of ["text", "text and a call"] as const)
    for (const kind of ["call", "question", "question without its call"] as const)
      test(`#6832 a short middle piece above a saved ${kind} is drawn once with ${below} below it, ${backend}`, async () => {
        const h = voyage(backend);
        h.prompt("one", "Set sail");
        h.leave();
        h.say("Oars out. ");
        h.greet();
        h.say("Row. ");
        h.leave();
        h.say("Mast up. ");
        const ask = kind !== "call";
        if (kind !== "question without its call") h.greet();
        if (ask) {
          h.ask("sail");
          h.request("sail");
          if (kind === "question without its call") h.greet();
          h.answer("sail");
        } else h.finish(h.call("sail").id);
        h.lag();
        h.say("Past the rocks. ");
        if (below === "text and a call") h.call("wind");
        await h.history();
        expect(h.drawn().join(""), "PIECE_ONCE").toBe(
          `> Set sailOars out. Row. Mast up. [sail]Past the rocks. ${below === "text" ? "" : "[wind]"}${ask ? "{sail}" : ""}`,
        );
      });
}

for (const backend of BACKENDS) {
  test(`#6832 a question without its call stays with the approval and text of its reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Row", "elsewhere");
    h.request("harbour");
    h.approval(h.call("wind", "Bash", { command: "row" }));
    await h.history();
    expect(h.drawn(), "QUESTION_KEPT").toEqual(["> Row", "[wind]{harbour}"]);
    h.say("Oars out. ");
    await h.history();
    expect(h.drawn(), "ONE_REPLY").toEqual(["> Row", "[wind]Oars out. {harbour}"]);
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
  });

  test(`#6832 a reply runs on when its call has the ID of a saved one, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.ask("harbour");
    h.leave();
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    h.call("harbour");
    await h.history();
    expect(h.drawn(), "EACH_TURN_ONCE").toEqual([
      "> Set sail",
      "[harbour]{harbour}",
      "> Row",
      "[harbour]",
    ]);
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
  });

  test(`#6832 an ended reply that history has in full is the saved one, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.call("wind");
    h.say("Oars out. ");
    h.leave();
    h.say("Past the rocks we go again. ");
    await h.end();
    h.greet(false);
    await h.history();
    expect(h.drawn().join(""), "TEXT_ONCE").toBe(
      "> Set sail[wind]Oars out. Past the rocks we go again. ",
    );
    expect(h.buffer().messages[1], "SAVED_REPLY").toMatchObject({ fromHistory: true });
    expect(h.buffer().messages.some((m) => m.isStreaming)).toBe(false);
  });
}

for (const backend of BACKENDS)
  test(`#6832 a short middle piece between two saved calls is drawn once with text below it, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.finish(h.call("oars").id);
    h.leave();
    h.say("Aye. ");
    h.greet();
    h.say("Row. ");
    h.leave();
    h.say("Mast up. ");
    h.greet();
    h.finish(h.call("sail").id);
    h.lag();
    h.say("Past the rocks. ");
    await h.history();
    expect(h.drawn().join(""), "PIECE_ONCE").toBe(
      "> Set sail[oars]Aye. Row. Mast up. [sail]Past the rocks. ",
    );
  });

test("#6832 an approval keeps its own row when Claude saves its prompt with the one before", async () => {
  const h = voyage("claude");
  h.leave();
  h.prompt("one", "Set sail");
  h.prompt("two", "Row", "elsewhere");
  h.ask("harbour");
  h.lag();
  h.approval(h.call("wind", "Bash", { command: "row" }));
  h.greet(false);
  await h.history();
  expect(h.drawn(), "OWN_ROW").toEqual(["> Set sail\n\nRow", "[harbour]{harbour}", "[wind]"]);
  expect(h.buffer().messages.at(-1), "OWN_TURN").toMatchObject({ turnId: "two" });
});

test("#6832 another client's reply does not take the send of a prompt that Claude saves with its own", async () => {
  const h = voyage("claude");
  h.prompt("one", "Set sail", "elsewhere");
  h.call("sail");
  h.leave();
  await h.end();
  h.greet(false);
  h.prompt("two", "Row", "elsewhere");
  h.say("Mast up. ");
  h.prompt("three", "Beach the ship");
  await h.history();
  expect(h.drawn(), "IN_ORDER").toEqual([
    "> Set sail",
    "[sail]",
    "> Row\n\nBeach the ship",
    "Mast up. ",
  ]);
  expect(h.buffer().messages.at(-1)!.requestId, "OTHER_SEND").toBeUndefined();
});

/** The page misses that turn one ended, and comes back while turn two runs. */
async function missTurnOne(h: ReturnType<typeof voyage>, by: "here" | "elsewhere" = "elsewhere") {
  h.prompt("one", "Set sail");
  h.say("Oars out. ");
  h.leave();
  await h.end();
  h.prompt("two", "Row", by);
}
/** The rows that show a request: its call, its card or both. */
const holding = (h: ReturnType<typeof voyage>, id: string) =>
  h
    .buffer()
    .messages.filter(
      (m) =>
        m.toolCalls.some((t) => t.id === id) || m.askUserExchanges?.some((e) => e.requestId === id),
    );

for (const backend of BACKENDS) {
  for (const above of ["a call", "nothing"] as const)
    test(`#6832 a missed call goes between the text drawn on both sides of it, ${above} above, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      if (above === "a call") h.finish(h.call("mast").id);
      h.say("Oars out. ");
      h.leave();
      h.finish(h.call("sheet").id);
      h.greet();
      h.say("Past the rocks. ");
      await h.history();
      const drawn = `${above === "a call" ? "[mast]" : ""}Oars out. [sheet]Past the rocks. `;
      expect(h.drawn().slice(1).join(""), "CALL_IN_PLACE").toBe(drawn);
      h.say("Now row. ");
      h.leave();
      h.greet();
      await h.history();
      expect(h.drawn().slice(1).join(""), "TEXT_ONCE").toBe(`${drawn}Now row. `);
    });

  for (const kind of KINDS)
    test(`#6832 a ${kind} takes its call off the ended reply before history, ${backend}`, async () => {
      const h = voyage(backend);
      await missTurnOne(h);
      h.greet(false);
      h.ask("sail", kind);
      for (let i = 0; i < 2; i++) {
        h.request("sail", kind);
        expect(h.drawn(), "OWN_ROW").toEqual(["> Set sail", "Oars out. ", "[sail]{sail}"]);
        expect(holding(h, "sail"), "ONE_CARD").toMatchObject([{ turnId: "two" }]);
      }
      await h.history();
      expect(h.drawn(), "AFTER_HISTORY").toEqual([
        "> Set sail",
        "Oars out. ",
        "> Row",
        "[sail]{sail}",
      ]);
      expect(h.cards()).toHaveLength(1);
      expect(h.buffer().askUser).toMatchObject({ requestId: "sail", turnId: "two" });
    });

  for (const kind of ["approval", "ask_user"] as const)
    test(`#6832 a ${kind} sent again takes its call off the ended reply, two chats run, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail", "elsewhere");
      h.say("Oars out. ");
      h.leave();
      await h.end();
      h.greet(false);
      h.prompt("two", "Row");
      const call = kind === "approval" ? h.call("sail") : h.ask("sail");
      h.leave();
      if (kind === "approval") h.approval(call);
      else h.request("sail");
      h.greet(false);
      expect(holding(h, "sail"), "ONE_CARD").toMatchObject([{ turnId: "two" }]);
      expect(h.drawn(), "ENDED_REPLY").toContain("Oars out. ");
      await h.history();
      expect(holding(h, "sail"), "ONE_CARD_SAVED").toHaveLength(1);
    });

  for (const kind of ["approval", "ask_user"] as const)
    test(`#6832 a settled ${kind} stays on its own turn when the next turn starts, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.leave();
      const call = kind === "approval" ? h.call("sail") : h.ask("sail");
      h.greet(false);
      if (kind === "approval") h.approval(call);
      else h.request("sail");
      if (kind === "approval") h.finish("sail");
      else h.answer("sail");
      h.leave();
      h.say("Oars out. ");
      await h.end();
      h.prompt("two", "Row", "elsewhere");
      h.greet(false);
      h.approval(h.call("wind"));
      expect(holding(h, "sail"), "OLD_TURN").toMatchObject([{ turnId: "one" }]);
      expect(holding(h, "wind"), "NEW_TURN").toMatchObject([{ turnId: "two" }]);
    });

  for (const next of ["approval", ...KINDS] as const)
    test(`#6832 a ${next} the host sends again is not put on the row of the turn before, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.leave();
      const call = h.call("sail");
      h.greet(false);
      h.approval(call);
      h.leave();
      h.finish("sail");
      h.say("Oars out. ");
      await h.end();
      h.prompt("two", "Row", "elsewhere");
      if (next === "approval") h.approval(h.call("wind"));
      else {
        h.ask("wind", next);
        h.request("wind", next);
      }
      h.greet(false);
      expect(holding(h, "sail"), "OLD_TURN").toMatchObject([{ turnId: "one" }]);
      expect(holding(h, "wind"), "NEW_TURN").toMatchObject([{ turnId: "two" }]);
    });

  for (const kind of ["approval", "ask_user"] as const)
    test(`#6832 a ${kind} below a step read mid-turn is drawn once after a second reconnect, ${backend}`, async () => {
      const h = voyage(backend);
      h.leave();
      h.prompt("one", "Set sail", "elsewhere");
      h.finish(h.call("mast").id);
      h.greet();
      await h.history();
      h.say("Oars out. ");
      const call = kind === "approval" ? h.call("sail") : h.ask("sail");
      if (kind === "approval") h.approval(call);
      else h.request("sail");
      h.leave();
      h.greet();
      await h.history();
      const card = kind === "approval" ? "" : "{sail}";
      expect(h.drawn().join(""), "DRAWN_ONCE").toBe(`> Set sail[mast]Oars out. [sail]${card}`);
      expect(holding(h, "sail"), "ONE_CARD").toHaveLength(1);
      expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
    });

  test(`#6832 text below a question read mid-turn is drawn once after a second reconnect, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.ask("sail");
    h.greet();
    await h.history();
    h.request("sail");
    h.defer("sail");
    h.say("Oars out. ");
    h.leave();
    h.approval(h.call("mast"));
    h.greet();
    await h.history();
    expect(h.drawn().join(""), "DRAWN_ONCE").toBe(
      backend === "pi"
        ? "> Set sail[sail]{sail}Oars out. [mast]"
        : "> Set sail[sail]Oars out. [mast]{sail}",
    );
  });

  test(`#6832 a call goes below the text saved while the page was away, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.say("Oars out. ");
    h.leave();
    h.say("Mast up. ");
    h.greet();
    h.ask("sail");
    if (backend === "claude") h.lag(1);
    await h.history();
    const card = backend === "claude" ? "" : "{sail}";
    expect(h.drawn().join(""), "BELOW_SAVED").toBe(`> Set sailOars out. Mast up. [sail]${card}`);
  });

  test(`#6832 the missed end of a turn does not leave its call on the next reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.leave();
    h.call("mast");
    h.greet();
    await h.history();
    h.finish("mast");
    h.leave();
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.greet();
    h.say("Anchor down. ");
    await h.history();
    expect(h.drawn().join(""), "CALL_ONCE").toBe("> Set sail[mast]Oars out. > RowAnchor down. ");
  });

  for (const sends of ["text", "an approval"] as const)
    test(`#6832 the row of a waiting question goes last once its turn sends ${sends}, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.say("Oars out. ");
      h.leave();
      await h.end();
      h.prompt("two", "Row", "elsewhere");
      h.ask("sail");
      h.request("sail");
      h.defer("sail");
      h.greet(false);
      if (sends === "text") h.say("Anchor down. ");
      else h.approval(h.call("wind"));
      const drawn = h.drawn();
      expect(drawn.slice(0, 2), "ENDED_FIRST").toEqual(["> Set sail", "Oars out. "]);
      expect(drawn.slice(2).join(""), "RUNNING_LAST").toContain("{sail}");
      expect(holding(h, "sail"), "ONE_CARD").toMatchObject([{ turnId: "two" }]);
      await h.history();
      expect(h.drawn().slice(0, 3), "AFTER_HISTORY").toEqual(["> Set sail", "Oars out. ", "> Row"]);
      expect(h.cards(), "STILL_ONE").toHaveLength(1);
    });

  test(`#6832 the end of an earlier turn is not joined to the reply that runs, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.ask("harbour");
    h.greet(false);
    await h.history();
    h.request("harbour");
    h.answer("harbour");
    h.leave();
    h.ask("crew");
    h.greet(false);
    h.request("crew");
    h.answer("crew");
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.say("Anchor down. ");
    h.call("wind");
    await h.history();
    expect(h.drawn().join("").split("Oars out. "), "TEXT_ONCE").toHaveLength(2);
    expect(h.drawn().slice(-2), "NEXT_TURN").toEqual(["> Row", "Anchor down. [wind]"]);
  });

  test(`#6832 a turn the page has nothing of does not double the next one, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.ask("sail");
    h.greet(false);
    h.request("sail");
    h.defer("sail");
    h.say("Anchor down. ");
    h.leave();
    await h.end();
    h.greet(false);
    await h.history();
    expect(h.drawn().join("").split("Anchor down. "), "TEXT_ONCE").toHaveLength(2);
  });

  test(`#6832 text on the row of a waiting question is not joined to the ended reply below, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.finish(h.call("mast").id);
    h.leave();
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet(false);
    h.say("Anchor down. ");
    await h.history();
    expect(h.drawn().join(""), "LIVE_TEXT").toContain("Anchor down. ");
  });

  test(`#6832 a reply that gets its first text after history keeps it when it ends, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.finish(h.call("mast").id);
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row");
    h.leave();
    h.greet();
    await h.history();
    h.say("Anchor down. ");
    await h.end();
    expect(h.drawn().slice(-2), "LATE_TEXT").toEqual(["> Row", "Anchor down. "]);
  });

  test(`#6832 a call the page has below its own shell and a step read mid-turn is drawn once, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Mast up. ");
    const mast = h.call("mast");
    h.lag(1);
    h.greet();
    await h.history();
    h.catchUp();
    h.approval(mast);
    h.finish("mast");
    h.say("Oars out. ");
    h.approval(h.call("sail"));
    h.leave();
    h.greet();
    await h.history();
    expect(h.drawn().join(""), "DRAWN_ONCE").toBe("> Set sailMast up. [mast]Oars out. [sail]");
  });

  test(`#6832 a decided approval of the next turn leaves an empty reply history fills, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.leave();
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    const wind = h.call("wind");
    h.leave();
    h.approval(wind);
    h.greet(false);
    h.finish("wind");
    await h.history();
    expect(h.drawn(), "ON_ITS_TURN").toEqual(["> Set sail", "Oars out. ", "> Row", "[wind]"]);
  });

  test(`#6832 live text is kept when history brings the reply above this page's prompt, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail", "elsewhere");
    h.say("Mast up. ");
    await h.end();
    h.leave();
    h.prompt("two", "Row", "elsewhere");
    h.greet(false);
    await h.history();
    h.leave();
    h.say("Oars out. ");
    h.lag();
    h.greet(false);
    await h.end();
    h.prompt("three", "Rest");
    h.leave();
    h.finish(h.call("wind").id);
    h.greet(false);
    h.say("Anchor down. ");
    await h.history();
    expect(h.drawn().join(""), "LIVE_TEXT").toBe(
      "> Set sailMast up. > RowOars out. > Rest[wind]Anchor down. ",
    );
  });

  test(`#6832 the prompt of a deferred question does not go above the ended turn's reply, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.leave();
    h.call("mast");
    h.greet(false);
    await h.history();
    h.finish("mast");
    h.leave();
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet(false);
    await h.history();
    expect(h.drawn().join(""), "CALL_ONCE").toBe(`> Set sail[mast]Oars out. > Row[sail]{sail}`);
  });

  test(`#6832 a missed step fills this page's empty reply below an ended turn saved in steps, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.finish(h.call("mast").id);
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row");
    h.leave();
    h.say("Mast up. ");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet(false);
    await h.history();
    const rows = [
      "> Set sail",
      ...(backend === "pi" ? ["[mast]", "Oars out. "] : ["[mast]Oars out. "]),
    ];
    expect(h.drawn(), "NO_EMPTY_ROW").toEqual([...rows, "> Row", "Mast up. [sail]{sail}"]);
    h.say("Past the rocks. ");
    expect(h.drawn(), "SAME_REPLY").toEqual([
      ...rows,
      "> Row",
      "Mast up. [sail]Past the rocks. {sail}",
    ]);
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
  });

  test(`#6832 live text of a third turn stays when history brings two missed prompts, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.leave();
    h.say("Oars out. ");
    h.lag();
    h.greet();
    await h.history();
    await h.end();
    h.lag();
    h.prompt("two", "Row", "elsewhere");
    h.say("Mast up. ");
    const wind = h.call("wind", "Bash", { command: "row" });
    h.approval(wind);
    h.leave();
    h.finish("wind");
    await h.end();
    h.prompt("three", "Rest", "elsewhere");
    h.greet();
    h.say("Anchor down. ");
    h.lag();
    await h.history();
    expect(h.drawn().join(""), "LIVE_TEXT").toBe(
      "> Set sailOars out. > RowMast up. [wind]> RestAnchor down. ",
    );
    expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
  });

  test(`#6832 a question answered while the page was away stays its turn's when the turn goes on, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.ask("sail");
    h.request("sail");
    h.leave();
    h.answer("sail");
    h.finish(h.call("wind").id);
    h.greet();
    await h.history();
    expect(h.drawn().join(""), "ONE_CARD").toBe(
      backend === "pi" ? "> Set sail[sail]{sail}[wind]" : "> Set sail[sail][wind]{sail}",
    );
    expect(h.cards(), "ANSWERED_ON_ITS_TURN").toMatchObject([
      { requestId: "sail", turnId: "one", answers: { "Which harbour first?": "Pylos" } },
    ]);
    expect(h.buffer().askUser, "NOTHING_WAITS").toBeNull();
  });

  test(`#6832 a question deferred while the page was away keeps its draft when its step grows, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.ask("sail");
    h.request("sail");
    const draft = draftOwner(h.cards()[0]!);
    h.leave();
    h.defer("sail");
    h.say("Oars out. ");
    h.finish(h.call("wind").id);
    h.greet();
    await h.history();
    expect(h.cards(), "WAITS_ON_ITS_TURN").toMatchObject([
      { requestId: "sail", turnId: "one", deferred: true, awaiting: true },
    ]);
    expect(draftOwner(h.cards()[0]!), "SAME_DRAFT").toBe(draft);
    expect(h.buffer().askUser, "ANSWERS_GO_TO_IT").toBe(h.cards()[0]!);
  });

  // The page cannot tell whether the short piece it drew is one that history
  // has, so this says nothing about how often that piece is drawn. Claude saves
  // these steps as one row, and its new text is still lost here (#6934).
  if (backend === "pi")
    test(`#6832 new text stays and its reply runs when a short piece above it may be saved, ${backend}`, async () => {
      const h = voyage(backend);
      h.leave();
      h.prompt("one", "Set sail", "elsewhere");
      h.say("Past the rocks we go. ");
      h.greet();
      h.say("Aye. ");
      h.leave();
      h.say("Oars out. ");
      const mast = h.call("mast", "Bash", { command: "row" });
      h.approval(mast);
      h.finish("mast");
      const wind = h.call("wind");
      h.greet();
      h.finish(wind.id);
      h.lag();
      h.say("The harbour is in sight now. ");
      await h.history();
      const last = h.drawn().at(-1)!;
      expect(last.split("The harbour is in sight now. "), "NEW_TEXT_ONCE").toHaveLength(2);
      expect(last.endsWith("The harbour is in sight now. "), "NEW_TEXT_LAST").toBe(true);
      expect(h.drawn().join(""), "SAVED_FIRST").toStartWith(
        "> Set sailPast the rocks we go. Aye. Oars out. [mast][wind]",
      );
      expect(h.buffer().messages.at(-1), "RUNS").toMatchObject({ isStreaming: true });
    });

  for (const kind of KINDS)
    test(`#6832 the second ${kind} of one step is drawn once when it is asked again, ${backend}`, async () => {
      const h = voyage(backend);
      h.leave();
      h.prompt("one", "Set sail", "elsewhere");
      h.askBoth("harbour", "crew", kind);
      h.request("harbour", kind);
      h.greet(false);
      await h.history();
      h.answer("harbour");
      h.leave();
      h.request("crew");
      h.greet(false);
      expect(
        h.cards().map((e) => e.requestId),
        "ONE_CARD",
      ).toEqual(["harbour", "crew"]);
      await h.history();
      expect(
        h.cards().map((e) => e.requestId),
        "ONE_CARD_SAVED",
      ).toEqual(["harbour", "crew"]);
    });
}

test("#6832 the last step that Pi saves with nothing in it keeps its row", async () => {
  const h = voyage("pi");
  h.prompt("one", "Set sail");
  h.finish(h.call("mast").id);
  h.leave();
  h.saveEmptyStep();
  await h.end();
  h.greet();
  await h.history();
  expect(h.drawn(), "SAVED_ROW").toEqual(["> Set sail", "[mast]", ""]);
});

test("#6832 a step read mid-turn is not joined to the same words of the next turn", async () => {
  const h = voyage("claude");
  h.leave();
  h.prompt("one", "Set sail", "elsewhere");
  h.finish(h.call("mast").id);
  h.greet();
  await h.history();
  h.leave();
  h.say("Oars out. ");
  await h.end();
  h.prompt("two", "Row", "elsewhere");
  h.greet();
  h.say("Oars out. ");
  await h.history();
  expect(h.drawn().join(""), "EACH_TURN").toBe("> Set sail[mast]Oars out. > RowOars out. ");
});

/** The results the page shows for `id`, oldest first, and whether each is an error. */
const results = (h: ReturnType<typeof voyage>, id: string) =>
  h
    .buffer()
    .messages.flatMap((m) => m.toolCalls)
    .filter((t) => t.id === id)
    .map((t) => [t.output, t.isError]);

/** Turn one ended while the page was away, the greeting names no turn, and
 * turn two's call is drawn on the reply of turn one. */
async function callOnMissedReply(h: ReturnType<typeof voyage>, before: () => void) {
  h.prompt("one", "Set sail");
  before();
  h.leave();
  await h.end();
  h.greet(false);
  h.prompt("two", "Row", "elsewhere");
  h.call("mast");
  const replies = h.buffer().messages.filter((m) => m.role === "assistant");
  expect(
    replies.map((m) => m.turnId ?? m.streamTurnId),
    "ON_THE_FIRST_REPLY",
  ).toEqual(["one"]);
  expect(h.drawn().at(-1), "ON_THE_FIRST_REPLY").toEndWith("[mast]");
}

for (const backend of BACKENDS) {
  for (const [kind, output, isError] of [
    ["success", "Stowed", false],
    ["error", "The mast is broken", true],
    ["empty output", "", false],
  ] as const)
    test(`#6832 a later turn's ${kind} shows on its call before history and after, ${backend}`, async () => {
      const h = voyage(backend);
      await callOnMissedReply(h, () => h.say("Oars out. "));
      h.finish("mast", output, isError);
      expect(results(h, "mast"), "BEFORE_HISTORY").toEqual([[output, isError]]);
      expect(h.drawn(), "SAME_ROW").toEqual(["> Set sail", "Oars out. [mast]"]);
      const parted = ["> Set sail", "Oars out. ", "> Row", "[mast]"];
      h.lag(1);
      for (let i = 0; i < 2; i++) {
        await h.history();
        expect(results(h, "mast"), "HISTORY_BEHIND").toEqual([[output, isError]]);
        expect(h.drawn(), "OWN_ROW").toEqual(parted);
      }
      h.catchUp();
      for (let i = 0; i < 2; i++) {
        await h.history();
        expect(results(h, "mast"), "SAVED").toEqual([[output, isError]]);
        h.leave();
        h.greet(false);
      }
      await h.end();
      await h.history();
      expect(results(h, "mast"), "ENDED").toEqual([[output, isError]]);
      expect(h.drawn(), "OWN_ROW_ENDED").toEqual(parted);
    });

  test(`#6832 a later turn's result shows after a history of the first turn alone, ${backend}`, async () => {
    const h = voyage(backend);
    await callOnMissedReply(h, () => h.finish(h.call("oars").id));
    h.lag(2);
    await h.history();
    expect(h.drawn(), "ONE_IS_SAVED").toEqual(["> Set sail", "[oars][mast]"]);
    h.finish("mast", "Raised");
    expect(results(h, "mast"), "BEFORE_ITS_HISTORY").toEqual([["Raised", false]]);
    expect(results(h, "oars"), "FIRST_TURN").toEqual([["Stowed", false]]);
    h.catchUp();
    await h.history();
    expect(results(h, "mast"), "SAVED").toEqual([["Raised", false]]);
    expect(h.drawn(), "OWN_ROW").toEqual(["> Set sail", "[oars]", "> Row", "[mast]"]);
  });

  for (const first of ["Lowered", undefined])
    test(`#6832 a later turn's call with the id of one that has ${first ? "a result" : "none"} keeps to itself, ${backend}`, async () => {
      const h = voyage(backend);
      await callOnMissedReply(h, () => {
        h.call("mast");
        if (first) h.finish("mast", first);
      });
      const own = [first, first === undefined ? undefined : false];
      expect(results(h, "mast"), "TWO_CALLS").toEqual([own, [undefined, undefined]]);
      h.finish("mast", "Raised");
      expect(results(h, "mast"), "EACH_ITS_OWN").toEqual([own, ["Raised", false]]);
      await h.history();
      expect(results(h, "mast").at(-1), "SAVED").toEqual(["Raised", false]);
    });

  test(`#6832 a later turn's call takes no result of the first turn, ${backend}`, async () => {
    const h = voyage(backend);
    await callOnMissedReply(h, () => h.say("Oars out. "));
    const late = { type: "tool_result", toolUseId: "mast", output: "Lowered", isError: false };
    h.frame({ ...late, turnId: "one" });
    expect(results(h, "mast"), "NOT_ITS_RESULT").toEqual([[undefined, undefined]]);
    h.finish("mast", "Raised");
    expect(results(h, "mast"), "ITS_RESULT").toEqual([["Raised", false]]);
  });

  test(`#6832 a later turn's call that starts again is drawn once, ${backend}`, async () => {
    const h = voyage(backend);
    await callOnMissedReply(h, () => h.say("Oars out. "));
    const again = { turnId: "two", toolUseId: "mast", toolName: "Write" };
    h.frame({ type: "tool_use_start", ...again });
    h.frame({ type: "tool_use_complete", ...again, input: { file_path: "mast.md" } });
    h.finish("mast", "Raised");
    expect(results(h, "mast"), "ONE_CALL").toEqual([["Raised", false]]);
    expect(h.drawn(), "ONE_CARD").toEqual(["> Set sail", "Oars out. [mast]"]);
  });

  test(`#6832 a later turn's resolution leaves the first turn's approval with the same id, ${backend}`, async () => {
    const h = voyage(backend);
    await callOnMissedReply(h, () => h.approval(h.call("mast")));
    const card = () => holding(h, "mast")[0]!.toolCalls[0]!;
    expect(card(), "WAITS").toMatchObject({ status: "pending_approval", requestTurnId: "one" });
    const resolved = { type: "tool_resolution", toolUseId: "mast", outcome: "expired" };
    h.frame({ ...resolved, turnId: "two" });
    expect(card(), "STILL_WAITS").toMatchObject({ status: "pending_approval" });
    h.finish("mast", "Raised");
    expect(card(), "NO_RESULT").toMatchObject({ status: "pending_approval" });
    expect(results(h, "mast"), "LATER_RESULT").toEqual([
      [undefined, undefined],
      ["Raised", false],
    ]);
  });
}

/** What the page draws of turn two at every change of the chat, once its
 * request is there: the row that holds it, and how many cards there are. */
function watchRequest(h: ReturnType<typeof voyage>, id: string) {
  const seen = new Set<string>();
  const read = () => {
    const rows = h.buffer()?.messages ?? [];
    const cards = rows.flatMap((m) => [
      ...(m.askUserExchanges ?? []).filter((e) => e.requestId === id),
      ...m.toolCalls.filter((t) => t.id === id && t.requestTurnId),
    ]);
    if (!cards.length) return;
    const own = rows.filter(
      (m) =>
        m.askUserExchanges?.some((e) => e.requestId === id) || m.toolCalls.some((t) => t.id === id),
    );
    const turns = own.map((m) => m.turnId ?? m.streamTurnId ?? "NO_TURN");
    const prompts = rows.filter((m) => m.role === "user").length;
    seen.add(`${prompts} prompt, ${cards.length} card, on ${turns.join("+")}`);
  };
  return { seen, stop: h.root.stores.chat.subscribe(read) };
}

for (const backend of BACKENDS)
  for (const request of [...KINDS, "open question", "approval"] as const)
    for (const alone of [true, false])
      test(`#6832 the open reply that gets a missed ${request} is its turn's, greeting names it=${alone}, ${backend}`, async () => {
        for (const saved of ["nothing", "the prompt", "the call"]) {
          const h = voyage(backend);
          if (saved === "nothing") h.lag();
          h.prompt("two", "Set sail");
          if (saved === "the prompt") h.lag();
          h.take();
          h.leave();
          if (request === "approval") h.approval(h.call("sail"));
          else {
            const kind = request === "open question" ? "ask_user" : request;
            h.ask("sail", kind);
            h.request("sail", kind);
            if (request !== "open question") h.defer("sail");
          }
          const { seen, stop } = watchRequest(h, "sail");
          const replies = () => h.buffer().messages.filter((m) => m.role === "assistant");
          for (let i = 0; i < 2; i++) {
            h.greet(alone);
            await h.history();
            const turns = replies().map((m) => m.turnId ?? m.streamTurnId);
            expect(turns, `ONE_REPLY ${i}, saved ${saved}`).toEqual(["two"]);
            h.leave();
          }
          h.greet(alone);
          await h.history();
          if (request === "open question") h.answer("sail");
          if (request === "approval") h.finish("sail");
          h.call("oars");
          h.finish("oars", "Refused.", true);
          stop();
          expect([...seen], `ALWAYS_ITS_TURN, saved ${saved}`).toEqual([
            "1 prompt, 1 card, on two",
          ]);
          const failure = { errorClass: "overloaded", message: "The oracle is busy." };
          const end = { outcome: "error", isError: true, durationMs: 0, numTurns: 1, failure };
          h.frame({ type: "result", turnId: "two", retryOfTurnId: "two", ...end });
          expect(results(h, "oars"), "OWN_CALL").toEqual([["Refused.", true]]);
          expect(replies(), "OWN_RETRY").toMatchObject([
            { turnId: "two", failure, retryOfTurnId: "two" },
          ]);
        }
      });

for (const backend of BACKENDS) {
  test(`#6832 a reply takes no turn that took another prompt, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("two", "Set sail");
    const turns = () =>
      h
        .buffer()
        .messages.filter((m) => m.role === "assistant")
        .map((m) => m.turnId);
    h.take("one");
    expect(turns(), "ANOTHER_PROMPT").toEqual([undefined]);
    h.frame({ type: "session_info", isNew: false, turnId: "one" });
    expect(turns(), "NO_PROMPT").toEqual([undefined]);
    h.take();
    expect(turns(), "ITS_OWN").toEqual(["two"]);
    h.take("one");
    expect(turns(), "STAYS").toEqual(["two"]);
  });

  test(`#6832 a missed question stays off an empty reply whose turn ended unseen, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.take();
    h.leave();
    h.say("Oars out. ");
    await h.end();
    h.prompt("two", "Row", "elsewhere");
    h.ask("sail");
    h.request("sail");
    h.defer("sail");
    h.greet();
    const turns = () => holding(h, "sail").map((m) => m.turnId);
    expect(turns(), "BEFORE_HISTORY").toEqual(["two"]);
    await h.history();
    expect(h.drawn(), "EACH_ITS_OWN").toEqual([
      "> Set sail",
      "Oars out. ",
      "> Row",
      "[sail]{sail}",
    ]);
  });
}

/** One answer per kind as this page submits it, and another one. */
const PAYLOADS: Record<Kind, [AnswerPayload, AnswerPayload]> = {
  ask_user: [
    { kind: "ask_user", answers: { "Which harbour first?": "Pylos" } },
    { kind: "ask_user", answers: { "Which harbour first?": "Ithaca Ἰθάκη" } },
  ],
  ask_user_list: [
    { kind: "ask_user_list", answers: { oars: "Aboard", wine: "Missing" } },
    { kind: "ask_user_list", answers: { oars: "Missing" } },
  ],
  ask_user_rank: [
    { kind: "ask_user_rank", order: ["scheria", "aeolia"], unchanged: false },
    { kind: "ask_user_rank", order: ["aeolia", "scheria"], unchanged: true },
  ],
  ask_user_form: [
    { kind: "ask_user_form", answers: { course: { value: "Coast" } }, visibleNodes: ["course"] },
    { kind: "ask_user_form", answers: { course: { value: "Open sea" } }, visibleNodes: ["course"] },
  ],
};

/** What the ask tool returns once the host takes this answer. */
async function toolOutput(kind: Kind, answer: AnswerPayload): Promise<string> {
  const { kind: _kind, ...result } = answer;
  const host = {
    askUser: async () => result,
    askUserList: async () => result,
    askUserRank: async () => result,
    askUserForm: async () => result,
  } as never;
  const input = INPUT[kind] as never;
  const run = {
    ask_user: () => handleAskUser(input, host, "sail"),
    ask_user_list: () => handleAskUserList(input, host, "sail"),
    ask_user_rank: () => handleAskUserRank(input, host, "sail"),
    ask_user_form: () => handleAskUserForm(input, host, "sail"),
  }[kind];
  return JSON.stringify(await run());
}

/** The answer a card shows, whatever its kind. */
const shownAnswer = (card: ReturnType<ReturnType<typeof voyage>["cards"]>[number]) =>
  card.answers ?? card.order ?? card.formAnswers;
const answerIn = (payload: AnswerPayload) =>
  payload.kind === "ask_user_rank" ? payload.order : payload.answers;

/** Answer the question on this page, and return once the frame is out. */
async function submitHere(h: ReturnType<typeof voyage>, id: string, payload: AnswerPayload) {
  const { turnId } = h.cards().findLast((e) => e.requestId === id)!;
  await h.root.answers.submit({ sessionId: SESSION, requestId: id, turnId: turnId!, payload });
  const [sent] = h.answers();
  expect(sent, "ANSWER_SENT").toMatchObject({ requestId: id, turnId, sessionId: SESSION });
  h.receipt({ requestId: id, submissionId: sent!.submissionId, turnId, state: "accepted" });
}

/** Each state the page draws from here on, without repeats. */
function everyState(h: ReturnType<typeof voyage>, state: () => unknown) {
  const seen = new Set<string>();
  const look = () => void seen.add(JSON.stringify(state()));
  look();
  const stop = h.root.stores.chat.subscribe(look);
  return () => {
    stop();
    return [...seen].map((s) => JSON.parse(s));
  };
}

/** What the first entry that history lacks is. */
const LAGS = ["its prompt", "its first step", "the step that asks", "the call, below its text"];
for (const backend of BACKENDS)
  for (const kind of KINDS)
    for (const from of ["this page", "another page"])
      test(`#6950 an answered ${kind} stays when history lacks its step, answered on ${from}, ${backend}`, async () => {
        const [payload] = PAYLOADS[kind];
        const output = await toolOutput(kind, payload);
        for (const unsaved of LAGS)
          for (const alone of [true, false]) {
            const h = voyage(backend);
            h.prompt("zero", "Where?");
            h.say("Ithaca. ");
            await h.end();
            await h.history();
            // Another client starts the turn, and this page misses the call.
            h.leave();
            if (unsaved === "its prompt") h.lag();
            h.prompt("one", "Set sail", "elsewhere");
            if (unsaved === "its first step") h.lag();
            if (unsaved === "the step that asks") {
              h.call("mast");
              h.finish("mast");
              h.lag();
            }
            const text = unsaved === "the call, below its text" ? "Heave to. " : "";
            h.say(text);
            h.ask("sail", kind);
            if (text) h.lag(1);
            h.greet(alone);
            h.request("sail", kind);
            let sent = 0;
            if (from === "this page") {
              await submitHere(h, "sail", payload);
              sent = h.answers().length;
            }
            h.finish("sail", output);
            const stop = everyState(h, () => {
              const rows = h.buffer().messages;
              return [
                rows.flatMap((m) =>
                  (m.askUserExchanges ?? []).map((e) => [
                    e.requestId,
                    m.turnId ?? m.streamTurnId,
                    shownAnswer(e),
                  ]),
                ),
                rows.filter((m) => m.content === "Set sail").length > 1,
              ];
            });
            const label = `${unsaved}, alone ${alone}`;
            await h.history();
            await h.history();
            h.leave();
            h.greet(alone);
            await h.history();
            h.say("Oars out. ");
            await h.end();
            expect(stop(), `ALWAYS_ONCE, ${label}`).toEqual([
              [[["sail", "one", answerIn(payload)]], false],
            ]);
            expect(h.buffer().isStreaming, `ENDED, ${label}`).toBe(false);
            const again = everyState(h, () => h.cards().map(shownAnswer));
            await h.history();
            expect(again(), `ONCE_WHEN_SAVED, ${label}`).toEqual([[answerIn(payload)]]);
            const steps = [
              ...(unsaved === "the step that asks" ? ["[mast]"] : []),
              `${text}[sail]`,
            ];
            const reply =
              backend === "pi"
                ? [...steps.slice(0, -1), `${steps.at(-1)}{sail}`, "Oars out. "]
                : [`${steps.join("")}Oars out. {sail}`];
            expect(h.drawn(), `COMPLETE, ${label}`).toEqual([
              "> Where?",
              "Ithaca. ",
              "> Set sail",
              ...reply,
            ]);
            expect(sent, `SENT_ONCE, ${label}`).toBe(from === "this page" ? 1 : 0);
          }
      });

/** A chat whose first turn ended, then one another client started. This page is
 * away while that turn asks, and history lacks what the turn saved. */
async function askedAway(backend: Backend, kind: Kind, earlier?: string) {
  const h = voyage(backend);
  h.prompt("zero", "Where?");
  if (earlier) {
    h.ask("sail", kind);
    h.request("sail", kind);
    h.finish("sail", earlier);
  }
  h.say("Ithaca. ");
  await h.end();
  await h.history();
  h.leave();
  h.lag();
  h.prompt("one", "Set sail", "elsewhere");
  h.ask("sail", kind);
  h.greet();
  h.request("sail", kind);
  return h;
}

/** Each card with the turn and the answer it shows. */
const cardsOf = (h: ReturnType<typeof voyage>) =>
  h
    .buffer()
    .messages.flatMap((m) =>
      (m.askUserExchanges ?? []).map((e) => [m.turnId ?? m.streamTurnId, shownAnswer(e)]),
    );

for (const backend of BACKENDS)
  for (const kind of KINDS) {
    const [payload, other] = PAYLOADS[kind];
    const answer = answerIn(payload);

    test(`#6950 an open or dismissed ${kind} keeps what it did when history lacks its step, ${backend}`, async () => {
      for (const state of ["pending", "deferred"]) {
        const h = await askedAway(backend, kind);
        if (state === "deferred") h.defer("sail");
        const isOpen = (when: string) => {
          const label = `${when}, ${state}`;
          expect(h.drawn(), label).toEqual(["> Where?", "Ithaca. ", "{sail}"]);
          expect(cardsOf(h), label).toEqual([["one", undefined]]);
          expect(h.cards()[0]!.awaiting ?? false, label).toBe(state === "deferred");
          expect(h.buffer().askUser?.requestId, label).toBe("sail");
          expect(h.buffer().isStreaming, label).toBe(false);
        };
        await h.history();
        isOpen("STILL_OPEN");
        h.leave();
        h.greet();
        await h.history();
        isOpen("OPEN_AGAIN");
      }
      const h = await askedAway(backend, kind);
      h.finish("sail", "User dismissed the question", true);
      expect(h.cards(), "DISMISSED").toMatchObject([{ cancelled: true }]);
      await h.history();
      expect(h.drawn(), "NOT_KEPT").toEqual(["> Where?", "Ithaca. "]);
      expect(h.buffer().isStreaming, "NO_REPLY").toBe(false);
      await h.end();
      await h.history();
      expect(h.drawn().join(""), "COMPLETE").toBe("> Where?Ithaca. > Set sail[sail]{sail}");
      expect(h.cards(), "SAVED_AS_DISMISSED").toMatchObject([{ cancelled: true }]);
    });

    test(`#6950 a ${kind} never takes the answer of an earlier turn's with its ID, ${backend}`, async () => {
      for (const earlier of [payload, other]) {
        const label = `same answer ${earlier === payload}`;
        const h = await askedAway(backend, kind, await toolOutput(kind, earlier));
        const own = () => cardsOf(h).filter(([turn]) => turn === "one");
        await h.history();
        expect(own(), `STILL_ASKED, ${label}`).toEqual([["one", undefined]]);
        expect(h.buffer().askUser?.requestId, `STILL_ASKED, ${label}`).toBe("sail");
        h.finish("sail", await toolOutput(kind, payload));
        const stop = everyState(h, () => [h.cards().map(shownAnswer), own()]);
        await h.history();
        h.leave();
        h.greet();
        await h.history();
        expect(stop(), `EACH_ITS_OWN, ${label}`).toEqual([
          [[answerIn(earlier), answer], [["one", answer]]],
        ]);
        await h.end();
        await h.history();
        expect(own(), `COMPLETE, ${label}`).toEqual([["one", answer]]);
        expect(h.drawn().join(""), `COMPLETE, ${label}`).toBe(
          backend === "pi"
            ? "> Where?[sail]{sail}Ithaca. > Set sail[sail]{sail}"
            : "> Where?[sail]Ithaca. {sail}> Set sail[sail]{sail}",
        );
      }
    });

    test(`#6950 a later turn's ${kind} does not take the kept answer with its ID, ${backend}`, async () => {
      const h = await askedAway(backend, kind);
      h.finish("sail", await toolOutput(kind, payload));
      await h.history();
      await h.end();
      h.lag();
      h.prompt("two", "Row", "elsewhere");
      h.leave();
      h.ask("sail", kind);
      h.greet();
      h.request("sail", kind);
      const asked = [
        ["one", answer],
        ["two", undefined],
      ];
      expect(cardsOf(h), "ASKED_AGAIN").toEqual(asked);
      await h.history();
      expect(cardsOf(h), "STILL_ASKED").toEqual(asked);
      h.finish("sail", await toolOutput(kind, other));
      await h.history();
      expect(cardsOf(h), "EACH_ITS_OWN").toEqual([
        ["one", answer],
        ["two", answerIn(other)],
      ]);
    });

    test(`#6950 an answered ${kind} and another chat's with its ID stay apart, ${backend}`, async () => {
      const h = await askedAway(backend, kind);
      const chat = h.root.stores.chat.getState;
      const there = { sessionId: "aeolia" };
      const cardsThere = () =>
        chat().buffers[there.sessionId]!.messages.flatMap((m) =>
          (m.askUserExchanges ?? []).map((e) => shownAnswer(e)),
        );
      chat().setActiveSession(there.sessionId);
      h.frame({ ...there, type: "session_history", messages: [], totalMessages: 0 });
      h.frame({ ...there, type: "status", status: "thinking", turnId: "one" });
      h.frame({ ...requestFrame(kind, "sail", "one"), ...there });
      chat().setActiveSession(SESSION);
      h.finish("sail", await toolOutput(kind, payload));
      await h.history();
      expect(cardsThere(), "ASKED_THERE").toEqual([undefined]);
      const output = await toolOutput(kind, other);
      const result = { type: "tool_result", turnId: "one", toolUseId: "sail", isError: false };
      h.frame({ ...there, ...result, output });
      await h.history();
      expect(cardsOf(h), "ANSWERED_HERE").toEqual([["one", answer]]);
      expect(cardsThere(), "ANSWERED_THERE").toEqual([answerIn(other)]);
    });

    test(`#6950 a repeated frame or an early history leaves one answered ${kind}, ${backend}`, async () => {
      const output = await toolOutput(kind, payload);
      for (const saved of [true, false])
        for (const early of [true, false]) {
          const label = `step saved ${saved}, history first ${early}`;
          const h = await askedAway(backend, kind);
          if (saved) h.catchUp();
          h.request("sail", kind);
          if (early) await h.history();
          await submitHere(h, "sail", payload);
          const [{ submissionId, turnId }] = h.answers() as [Record<string, string>];
          const again = { requestId: "sail", submissionId, turnId, state: "accepted" };
          const result = { type: "tool_result", turnId, toolUseId: "sail", output, isError: false };
          h.finish("sail", output);
          const stop = everyState(h, () => h.cards().map(shownAnswer));
          for (let i = 0; i < 2; i++) {
            h.receipt(again);
            h.frame(result);
            await h.history();
          }
          expect(h.answers(), `SENT_ONCE, ${label}`).toHaveLength(1);
          h.leave();
          h.greet();
          h.frame(result);
          await h.history();
          expect(h.answers(), `NOT_SENT_AGAIN, ${label}`).toEqual([]);
          expect(stop(), `ALWAYS_ONCE, ${label}`).toEqual([[answer]]);
          await h.end();
          await h.history();
          expect(h.drawn().join(""), `COMPLETE, ${label}`).toBe(
            "> Where?Ithaca. > Set sail[sail]{sail}",
          );
          expect(cardsOf(h), `COMPLETE, ${label}`).toEqual([["one", answer]]);
        }
    });
  }

for (const backend of BACKENDS)
  test(`#6950 an answered question stays beside the turn's next one, which stays open, ${backend}`, async () => {
    const h = await askedAway(backend, "ask_user");
    h.answer("sail");
    h.leave();
    h.ask("oars");
    h.greet();
    h.request("oars");
    await h.history();
    const pylos = ["one", { "Which harbour first?": "Pylos" }];
    expect(cardsOf(h), "ONE_OPEN").toEqual([pylos, ["one", undefined]]);
    expect(h.buffer().askUser?.requestId, "ONE_OPEN").toBe("oars");
    h.answer("oars");
    await h.history();
    expect(cardsOf(h), "BOTH_ANSWERED").toEqual([pylos, pylos]);
  });

for (const backend of BACKENDS)
  for (const first of ["question", "approval"])
    for (const then of ["nothing", "a call"])
      test(`#6950 an answered ${first} and ${then} join the step a read already began, ${backend}`, async () => {
        const h = voyage(backend);
        h.leave();
        h.prompt("one", "Set sail", "elsewhere");
        h.call("mast");
        h.finish("mast");
        h.greet();
        await h.history();
        h.leave();
        h.lag();
        const call = first === "question" ? h.ask("sail") : h.call("sail");
        h.greet();
        if (first === "question") {
          h.request("sail");
          h.answer("sail");
        } else {
          h.approval(call);
          h.finish("sail");
        }
        await h.history();
        if (then === "a call") {
          h.call("oars");
          h.finish("oars");
        }
        h.lag();
        const card = first === "question" ? "{sail}" : "";
        const oars = then === "a call" ? "[oars]" : "";
        const steps =
          backend === "pi"
            ? ["[mast]", `[sail]${card}`, ...(oars ? [oars] : [])]
            : [`[mast][sail]${oars}${card}`];
        await h.history();
        expect(h.drawn(), "ONCE").toEqual(["> Set sail", ...steps]);
        h.say("Oars out. ");
        await h.history();
        expect(h.drawn().join("").split("[sail]"), "ONCE_BELOW_TEXT").toHaveLength(2);
        expect(h.drawn().join("").split("[oars]"), "ONCE_BELOW_TEXT").toHaveLength(oars ? 2 : 1);
        expect(h.cards(), "ONE_CARD").toHaveLength(card ? 1 : 0);
      });

for (const backend of BACKENDS)
  test(`#6950 an answered question and an open one join the step a read already began, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.call("mast");
    h.finish("mast");
    h.greet();
    await h.history();
    h.leave();
    h.lag();
    h.ask("sail");
    h.greet();
    h.request("sail");
    h.answer("sail");
    h.leave();
    h.ask("oars");
    h.greet();
    h.request("oars");
    h.lag();
    await h.history();
    expect(h.drawn().join(""), "ONCE").toMatch(/^> Set sail\[mast\]\[sail\](\{sail\})?\[oars\]/);
    expect(
      h.drawn().filter((row) => !row),
      "NO_EMPTY_ROW",
    ).toEqual([]);
    expect(h.cards(), "BOTH_CARDS").toHaveLength(2);
    expect(h.buffer().askUser?.requestId, "STILL_OPEN").toBe("oars");
  });

for (const backend of BACKENDS)
  test(`#6950 an answered question waits for its own step, not a further call of the one read, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.call("mast");
    h.finish("mast");
    h.greet();
    await h.history();
    h.leave();
    h.call("oars");
    h.finish("oars");
    h.lag();
    h.ask("sail");
    h.greet();
    h.request("sail");
    h.answer("sail");
    await h.history();
    expect(cardsOf(h), "KEPT").toHaveLength(1);
    h.lag();
    await h.history();
    expect(h.drawn().join(""), "COMPLETE").toBe("> Set sail[mast][oars][sail]{sail}");
  });

for (const backend of BACKENDS)
  test(`#6950 text the step grew by is drawn once when its call is not saved, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.call("mast");
    h.finish("mast");
    h.greet();
    await h.history();
    h.say("Oars out. ");
    h.call("oars");
    h.lag(1);
    await h.history();
    expect(h.drawn().join(""), "ONCE").toBe("> Set sail[mast]Oars out. [oars]");
  });

/** A turn of 80 large calls and then an answered question. Pi saves a row per
 * step, so its history takes several frames. A reply saved as one row is over
 * the host's limit: 64 calls are sent with the question, and a notice stands for the rest. */
const OARS = 80;
/** So much that the host cuts the row of 80 calls that return it. */
const STOWED = "oar ".repeat(2000);
const NOTICE = "…[16 tool calls elided]";
const PYLOS = { "Which harbour first?": "Pylos" };
type Long = {
  backend: Backend;
  earlier: number;
  joins: "watched" | "joined" | "joined late";
  /** The turns before it asked a question with the same ID. */
  reused?: boolean;
  unnamed?: boolean;
  paged?: boolean;
  saved: "per step" | "in one row";
  from: "this page" | "another page";
};

/** Every row has its own ID, each call of the turn is drawn once at most, and
 * the question has one card, with its answer and on its own turn. */
function expectWhole(h: ReturnType<typeof voyage>, when: string) {
  const { messages } = h.buffer();
  const ids = messages.map((m) => m.id);
  expect(new Set(ids).size, `UNIQUE_ROWS, ${when}`).toBe(ids.length);
  expect(
    h.cards().map((e) => [e.requestId, e.turnId ?? "one", shownAnswer(e)]),
    `ONE_CARD, ${when}`,
  ).toEqual([["sail", "one", PYLOS]]);
  const calls = messages.flatMap((m) => m.toolCalls.map((t) => t.id));
  expect(calls, `EACH_CALL_ONCE, ${when}`).toEqual([...new Set(calls)]);
  for (const m of messages)
    expect(m.parts.filter((p) => p.kind === "tool")).toHaveLength(m.toolCalls.length);
}

/** The page after the question was answered, before it reads any of it. */
async function longTurn({ backend, earlier, joins, saved, from, paged, reused, unnamed }: Long) {
  const h = voyage(backend, paged);
  if (paged || unnamed) h.leave();
  for (let i = 0; i < earlier; i++) {
    h.prompt(`zero-${i}`, `Where? ${i}`, paged || unnamed ? "elsewhere" : "here");
    if (reused) {
      h.call("mast");
      h.finish("mast");
      h.ask("sail");
      h.request("sail");
      h.finish("sail", JSON.stringify({ answers: { "Which harbour first?": "Ithaca" } }));
    }
    h.say(earlier > 1 && !paged ? `Ithaca ${i}. ${"oar ".repeat(2000)}` : "Ithaca. ");
    await h.end();
  }
  if (unnamed) h.restart();
  if (paged || unnamed) h.greet();
  if (earlier) await (paged ? h.page() : h.history());
  const away = joins !== "watched";
  if (away) h.leave();
  h.prompt("one", "Set sail", away ? "elsewhere" : "here");
  if (!away) h.take();
  const oars = Array.from({ length: OARS }, (_, i) => `oar-${i}`);
  if (saved === "in one row")
    h.step(() => {
      for (const id of oars) h.call(id);
      h.ask("sail");
    });
  for (const id of oars) {
    if (saved === "per step") h.call(id);
    h.finish(id, STOWED);
  }
  if (saved === "per step") h.ask("sail");
  if (away) h.greet();
  h.request("sail");
  if (from === "this page") await submitHere(h, "sail", { kind: "ask_user", answers: PYLOS });
  h.answer("sail");
  return h;
}

/** What is drawn of the turn, from its prompt on. */
const turnOne = (h: ReturnType<typeof voyage>) => {
  const drawn = h.drawn();
  const prompt = drawn.indexOf("> Set sail");
  return drawn.slice(prompt < 0 ? drawn.findIndex((row) => /^\[|\{/.test(row)) : prompt);
};

for (const earlier of [0, 1, 60])
  for (const joins of ["watched", "joined", "joined late"] as const)
    for (const from of ["this page", "another page"] as const)
      for (const [backend, ends] of earlier === 60
        ? ([
            ["claude", "text"],
            ["pi", "text"],
          ] as const)
        : ([
            ["pi", "text"],
            ["pi", "a call"],
          ] as const))
        test(`#6950 an answered question stays single when history takes several frames, ${joins}, ${earlier} earlier turns, answered on ${from}, ends on ${ends}, ${backend}`, async () => {
          const h = await longTurn({ backend, earlier, joins, saved: "per step", from });
          const read = async (when: string) => {
            await h.history();
            expect(h.frames.length, "SEVERAL_FRAMES").toBeGreaterThan(1);
            expectWhole(h, when);
          };
          expectWhole(h, "answered");
          if (joins !== "joined late") {
            await read("read");
            for (const again of ["first", "second"]) {
              h.leave();
              h.greet();
              await read(`${again} reconnect`);
            }
          }
          h.say("Oars out. ");
          expectWhole(h, "text");
          if (ends === "a call") {
            h.call("rope");
            h.finish("rope");
            expectWhole(h, "call");
          }
          await h.end();
          expectWhole(h, "ended");
          await read("ended, read");
          const turn = turnOne(h).join("");
          for (const id of ["oar-0", "oar-79", "sail", ...(ends === "a call" ? ["rope"] : [])])
            if (backend === "pi") expect(turn.split(`[${id}]`), `COMPLETE, ${id}`).toHaveLength(2);
          expect(turn.split("Oars out."), "COMPLETE").toHaveLength(2);
          h.leave();
          h.greet();
          await read("reconnect after the end");
        });

const noticesOf = (h: ReturnType<typeof voyage>) => h.drawn().join("").split(NOTICE).length - 1;

for (const backend of BACKENDS)
  for (const earlier of [0, 1])
    for (const joins of ["watched", "joined", "joined late"] as const)
      for (const from of ["this page", "another page"] as const)
        test(`#6950 a question below the calls the host cut from a long row stays where it was drawn, ${joins}, ${earlier} earlier turns, answered on ${from}, ${backend}`, async () => {
          const h = await longTurn({ backend, earlier, joins, saved: "in one row", from });
          expect(h.drawn().join("")).toContain("{sail}");
          // The page that watched has every call. One that joined lacks those the host cut.
          const notices = joins === "watched" ? 0 : 1;
          const read = async (when: string) => {
            await h.history();
            const sent = h.frames.flat().find((m) => m.toolCalls?.length === 65);
            expect(sent?.content, "SHORTENED").toContain(NOTICE);
            expect(sent?.toolCalls.at(-1)?.id, "QUESTION_SENT").toBe("sail");
            expectWhole(h, when);
            expect(noticesOf(h), `NOTICE, ${when}`).toBe(notices);
          };
          if (joins !== "joined late") {
            await read("read");
            for (const again of ["first", "second"]) {
              h.leave();
              h.greet();
              await read(`${again} reconnect`);
            }
          }
          h.say("Oars out. ");
          expectWhole(h, "text");
          if (joins === "joined")
            expect(h.drawn().join(""), "BELOW_THE_NOTICE").toContain(`${NOTICE}\n\nOars out. `);
          await h.end();
          expectWhole(h, "ended");
          for (const when of ["ended, read", "read again"]) {
            await read(when);
            const turn = turnOne(h);
            expect(turn.join("").split("Oars out."), `COMPLETE, ${when}`).toHaveLength(2);
            const row = turn.find((drawn) => drawn.includes("{sail}"))!;
            expect(row, `ON_ITS_STEP, ${when}`).toContain("[oar-63]");
            h.leave();
            h.greet();
          }
        });

/** A chat of 300 rows or more opens on its newest 100. Older ones are read above
 * them, and if those changed since, the host sends the whole chat again. */
for (const backend of BACKENDS)
  for (const saved of ["per step", "in one row"] as const)
    for (const joins of ["watched", "joined", "joined late"] as const)
      for (const grows of [false, true])
        test(`#6950 an answered question stays single over a history read in pages, ${joins}, saved ${saved}, ${grows ? "changed" : "the same"} between two pages, ${backend}`, async () => {
          const from = "this page";
          const h = await longTurn({ backend, earlier: 160, joins, saved, from, paged: true });
          const cut = backend === "claude" || saved === "in one row";
          const first = () => h.buffer().historyPage?.startIndex ?? 0;
          const check = (when: string) => {
            expectWhole(h, when);
            const drawn = h.drawn();
            const turn = drawn.slice(Math.max(0, drawn.lastIndexOf("> Set sail"))).join("");
            expect(turn.split(NOTICE).length - 1, `NOTICE, ${when}`).toBe(
              cut && joins !== "watched" ? 1 : 0,
            );
            if (!cut) expect(turn.split("[sail]"), `COMPLETE, ${when}`).toHaveLength(2);
          };
          const end = async () => {
            h.say("Oars out. ");
            await h.end();
          };
          if (joins === "watched") expect(first(), "PAGED").toBe(220);
          if (joins === "joined late" || !grows) await end();
          if (joins !== "watched") await h.history();
          if (joins === "joined" && grows) await end();
          if (joins === "watched" && first()) await h.page(first());
          check("read");
          if (joins === "watched" && grows) await end();
          while (first()) {
            const was = first();
            await h.page(was);
            expect(first()).toBeLessThan(was);
            check(`from row ${first()}`);
          }
          await h.history();
          check("all read");
          const drawn = h.drawn();
          expect(drawn[0], "ALL_PAGES").toBe("> Where? 0");
          // The host leaves out the text below the calls it cut, and a whole new
          // copy of the turn stands for what a page that watched it has.
          if (!(backend === "claude" && joins === "watched" && !grows))
            expect(drawn.join("").split("Oars out."), "COMPLETE").toHaveLength(2);
        });

/** Each card, by the prompt it stands below. History can lack the last one. */
function answersOf(h: ReturnType<typeof voyage>): unknown[][] {
  let prompt = "";
  return h.buffer().messages.flatMap((m) => {
    if (m.role === "user") prompt = m.content;
    return (m.askUserExchanges ?? []).map((e) => [
      e.requestId,
      m.streamTurnId === "two" ? "Row on" : prompt,
      shownAnswer(e)?.["Which harbour first?" as never],
    ]);
  });
}

for (const backend of BACKENDS)
  for (const joins of ["watched", "joined", "joined late"] as const)
    for (const [saved, unnamed] of [
      ["per step", false],
      ["in one row", false],
      ["in one row", true],
    ] as const)
      // With one result for an ID, and no turn, nothing tells Claude's two apart.
      if (!(unnamed && backend === "claude" && joins === "joined late"))
        test(`#6950 a question cut from a long row and the same ID in the turns around it stay apart, ${joins}, saved ${saved}, ${unnamed ? "after the host restarted, " : ""}${backend}`, async () => {
          const from = "another page";
          const h = await longTurn({
            backend,
            earlier: 1,
            reused: true,
            unnamed,
            joins,
            saved,
            from,
          });
          // Claude's history has one result for an ID: the last one saved.
          const before = (last: string) => [
            "sail",
            "Where? 0",
            backend === "claude" ? last : "Ithaca",
          ];
          const own = ["sail", "Set sail", "Pylos"];
          const check = (when: string, ...cards: unknown[][]) => {
            const ids = h.buffer().messages.map((m) => m.id);
            expect(new Set(ids).size, `UNIQUE_ROWS, ${when}`).toBe(ids.length);
            expect(answersOf(h), `OWN_ANSWERS, ${when}`).toEqual(cards);
            const turn = turnOne(h).join("");
            expect(turn, `OWN_CALLS, ${when}`).not.toContain("[mast]");
          };
          if (joins !== "joined late") {
            await h.history();
            check("read", before("Pylos"), own);
          }
          h.say("Oars out. ");
          await h.end();
          await h.history();
          check("ended", before("Pylos"), own);
          h.leave();
          h.lag();
          h.prompt("two", "Row on", "elsewhere");
          h.ask("sail");
          h.greet();
          h.request("sail");
          h.finish("sail", JSON.stringify({ answers: { "Which harbour first?": "Scheria" } }));
          const after = ["sail", "Row on", "Scheria"];
          await h.history();
          check("the next one is not saved", before("Pylos"), own, after);
          h.catchUp();
          await h.end();
          await h.history();
          check("all saved", before("Scheria"), own, after);
        });

for (const joins of ["watched", "joined"] as const)
  for (const asks of [1, 2])
    for (const frames of [1, 2])
      test(`#6950 a question cut from long step ${asks} of two stays drawn once its turn has ended, ${joins}, ${frames} frames, pi`, async () => {
        const h = voyage("pi");
        if (joins === "joined") h.leave();
        h.prompt("one", "Set sail", joins === "joined" ? "elsewhere" : "here");
        if (joins === "watched") h.take();
        const steps = [1, 2].map((n) => Array.from({ length: OARS }, (_, i) => `oar-${n}-${i}`));
        // The host keeps the first 64 calls. Two rows that are long only below
        // those fit in one frame.
        const long = (k: number) => (frames === 2 ? STOWED : k < 64 ? "" : STOWED.repeat(2));
        for (const [i, oars] of steps.entries()) {
          h.step(() => {
            for (const [k, id] of oars.entries())
              h.call(id, "Write", { file_path: `${id}.md`, content: frames === 2 ? "" : long(k) });
            if (asks === i + 1) h.ask("sail");
          });
          for (const [k, id] of oars.entries()) h.finish(id, long(k));
          if (asks !== i + 1) continue;
          if (joins === "joined") h.greet();
          h.request("sail");
          h.answer("sail");
          await h.history();
          expectWhole(h, "read");
        }
        await h.history();
        expectWhole(h, "both steps saved");
        h.say("Oars out. ");
        await h.end();
        for (const when of ["ended", "read again"]) {
          await h.history();
          expect(h.frames, `FRAMES, ${when}`).toHaveLength(frames);
          expectWhole(h, when);
          const rows = h.drawn().slice(1);
          expect(rows, when).toHaveLength(3);
          const shown = rows.map((row) => row.includes("{sail}"));
          // A page that watched both steps kept no record of which of them holds
          // the calls that were cut, so its card can stand on either.
          if (joins === "joined")
            expect(shown, `ON_ITS_STEP, ${when}`).toEqual([asks === 1, asks === 2, false]);
          if (joins === "watched") {
            expect(shown.slice(0, 2), `ON_A_LONG_STEP, ${when}`).toContain(true);
            expect(rows[shown.indexOf(true)], `WITH_ITS_CALL, ${when}`).toContain("[sail]");
            expect(rows.join(""), `NO_NOTICE, ${when}`).not.toContain("elided");
            const calls = h.buffer().messages.flatMap((m) => m.toolCalls.map((t) => t.id));
            expect(calls.toSorted(), `EVERY_CALL, ${when}`).toEqual(
              [...steps.flat(), "sail"].toSorted(),
            );
          }
        }
      });

test("#6950 an answered question waits below a long step for its own, pi", async () => {
  const h = voyage("pi");
  h.leave();
  h.prompt("one", "Set sail", "elsewhere");
  const oars = Array.from({ length: OARS }, (_, i) => `oar-${i}`);
  h.step(() => oars.forEach((id) => void h.call(id)));
  for (const id of oars) h.finish(id, STOWED);
  h.lag();
  h.ask("sail");
  h.greet();
  h.request("sail");
  h.answer("sail");
  await h.history();
  expectWhole(h, "its step is not saved");
  h.catchUp();
  h.say("Oars out. ");
  await h.end();
  for (const when of ["ended", "read again"]) {
    await h.history();
    expectWhole(h, when);
    const [, long, own, last] = h.drawn();
    expect(long, `LONG_STEP, ${when}`).toMatch(/^(\[oar-\d+\]){64}\n…\[16 tool calls elided\]$/);
    expect([own, last], `ITS_STEP, ${when}`).toEqual(["[sail]{sail}", "Oars out. "]);
  }
});

for (const backend of BACKENDS) {
  test(`#6950 a page that missed some cut calls counts only those, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.take();
    const oars = Array.from({ length: OARS }, (_, i) => `oar-${i}`);
    h.step(() => {
      for (const id of oars) {
        if (id === "oar-70") h.leave();
        h.call(id);
      }
    });
    for (const id of oars) h.finish(id, STOWED);
    await h.end();
    h.greet();
    for (const when of ["ended", "read again"]) {
      await h.history();
      const drawn = h.drawn().join("");
      expect(drawn, `NOTICE, ${when}`).toContain("[oar-69]\n…[10 tool calls elided]");
      expect(drawn, `NOTICE, ${when}`).not.toContain("[oar-70]");
    }
  });

  test(`#6950 a long row keeps the notice it shows when older rows make the host send it all again, ${backend}`, async () => {
    const h = voyage(backend, true);
    h.leave();
    for (let i = 0; i < 160; i++) {
      h.prompt(`zero-${i}`, `Where? ${i}`, "elsewhere");
      h.say("Ithaca. ");
      await h.end();
    }
    h.prompt("one", "Set sail", "elsewhere");
    h.step(() => {
      for (let i = 0; i < OARS; i++) h.call(`oar-${i}`);
    });
    for (let i = 0; i < OARS; i++) h.finish(`oar-${i}`, STOWED);
    await h.end();
    h.greet();
    await h.page();
    const first = h.buffer().historyPage!.startIndex;
    const notices = () => h.drawn().join("").split("…[16 tool calls elided]").length - 1;
    expect([first > 0, notices()], "PAGED").toEqual([true, 1]);
    h.prompt("two", "Row on");
    h.say("Oars out. ");
    await h.end();
    await h.page(first);
    expect(h.frames.flat()[0]?.content, "SENT_ALL_AGAIN").toBe("Where? 0");
    expect(notices(), "NOTICE").toBe(1);
  });

  test(`#6950 a question among the first calls of a long row has one card, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.take();
    const oars = Array.from({ length: OARS }, (_, i) => `oar-${i}`);
    h.step(() => {
      h.ask("sail");
      for (const id of oars) h.call(id);
    });
    h.request("sail");
    h.answer("sail");
    for (const id of oars) h.finish(id, STOWED);
    await h.end();
    for (const when of ["ended", "read again"]) {
      await h.history();
      expectWhole(h, when);
    }
  });

  for (const alone of [true, false])
    test(`#6950 an open question cut from a long row does not wait once its turn has ended elsewhere, ${alone ? "" : "another chat runs, "}${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.take();
      h.step(() => {
        for (let i = 0; i < OARS; i++) h.call(`oar-${i}`);
        h.ask("sail");
      });
      for (let i = 0; i < OARS; i++) h.finish(`oar-${i}`, STOWED);
      h.request("sail");
      h.leave();
      h.finish("sail", "Stopped", true);
      await h.end();
      h.greet(alone);
      for (const when of ["ended", "read again"]) {
        await h.history();
        expect(h.cards(), `ONE_CARD, ${when}`).toMatchObject([
          { requestId: "sail", turnId: "one", cancelled: true, terminal: true },
        ]);
      }
    });

  test(`#6950 an approval cut from a long row is not asked for again once its turn has ended elsewhere, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.take();
    const calls: Call[] = [];
    h.step(() => {
      for (let i = 0; i < OARS; i++) calls.push(h.call(`oar-${i}`));
    });
    for (let i = 0; i < OARS - 1; i++) h.finish(`oar-${i}`, STOWED);
    h.approval(calls.at(-1)!);
    h.leave();
    h.finish(`oar-${OARS - 1}`, STOWED);
    await h.end();
    h.greet();
    for (const when of ["ended", "read again"]) {
      await h.history();
      const last = h
        .buffer()
        .messages.flatMap((m) => m.toolCalls)
        .at(-1);
      expect(last, when).toMatchObject({ id: `oar-${OARS - 1}`, restored: true });
    }
  });
}

test("#6950 a long row that grew while the page was away counts what the page did not see, claude", async () => {
  const h = voyage("claude");
  h.leave();
  h.prompt("one", "Set sail", "elsewhere");
  const row = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      h.call(`oar-${i}`);
      h.finish(`oar-${i}`, STOWED);
    }
  };
  row(0, 80);
  h.greet();
  await h.history();
  expect(h.drawn().join(""), "READ").toContain("…[16 tool calls elided]");
  row(80, 84);
  h.leave();
  row(84, 90);
  await h.end();
  h.greet();
  for (const when of ["ended", "read again"]) {
    await h.history();
    const calls = h.buffer().messages.flatMap((m) => m.toolCalls.map((t) => t.id));
    expect(calls, `EACH_CALL_ONCE, ${when}`).toHaveLength(68);
    expect(h.drawn().join(""), `NOTICE, ${when}`).toContain("[oar-83]\n…[22 tool calls elided]");
  }
});

for (const backend of BACKENDS)
  test(`#6950 a long row keeps its notice when history ends above what the page drew, ${backend}`, async () => {
    const h = voyage(backend);
    h.leave();
    h.prompt("one", "Set sail", "elsewhere");
    h.step(() => {
      for (let i = 0; i < OARS; i++) h.call(`oar-${i}`);
    });
    for (let i = 0; i < OARS; i++) h.finish(`oar-${i}`, STOWED);
    await h.end();
    h.greet();
    await h.history();
    for (const id of ["two", "three"]) {
      h.prompt(id, `Row on, ${id}`);
      h.take();
      h.say("Oars out. ");
      await h.end();
    }
    h.lag(4);
    h.leave();
    h.greet();
    for (const when of ["read", "read again"]) {
      await h.history();
      const drawn = h.drawn().join("");
      expect(drawn.split("…[16 tool calls elided]"), `NOTICE, ${when}`).toHaveLength(2);
    }
  });

const oarIds = (n: number, name = "oar") => Array.from({ length: n }, (_, i) => `${name}-${i}`);
const marks = (ids: string[]) => ids.map((id) => `[${id}]`).join("");

/** A turn of 80 large calls in one step. The page sees the first `seen` of them. */
function longStep(h: ReturnType<typeof voyage>, seen: number, name = "oar", opening = "") {
  const oars = oarIds(OARS, name);
  h.step(() => {
    if (opening) h.say(opening);
    for (const [i, id] of oars.entries()) {
      if (i === seen) h.leave();
      h.call(id);
    }
  });
  for (const id of oars) h.finish(id, STOWED);
}

for (const backend of BACKENDS) {
  for (const seen of [70, 80])
    for (const [asks, opening] of [
      [false, ""],
      [true, ""],
      [true, "Oars out. "],
    ] as const)
      test(`#6832 the next turn's ${asks ? "question" : "call"} is not drawn on a long reply ${opening ? "with text " : ""}too, ${seen} calls seen, ${backend}`, async () => {
        const h = voyage(backend);
        h.prompt("one", "Set sail");
        h.take();
        longStep(h, seen, "oar", opening);
        h.leave();
        await h.end();
        h.greet();
        h.prompt("two", "Row", "elsewhere");
        h.lag();
        h.call("crew");
        if (asks) {
          h.ask("sail");
          h.request("sail");
          h.answer("sail");
        }
        const check = (when: string) => {
          const [, one, , ...two] = h.drawn();
          expect(one, `PREVIOUS_TURN, ${when}`).toBe(
            opening +
              marks(oarIds(seen)) +
              (seen < OARS ? `\n…[${OARS - seen} tool calls elided]` : ""),
          );
          expect(two.join(""), `NEXT_TURN, ${when}`).toBe(asks ? "[crew][sail]{sail}" : "[crew]");
        };
        for (const when of ["read", "read again"]) {
          await h.history();
          check(when);
        }
        h.catchUp();
        await h.end();
        for (const when of ["ended", "ended, read again"]) {
          await h.history();
          check(when);
        }
      });

  for (const seen of [70, 79, 80])
    for (const again of ["read", "reconnect"])
      for (const asks of [false, true])
        test(`#6832 the next turn's ${asks ? "call and question do" : "call does"} not count as cut from a long reply while its prompt is not saved, ${seen} calls seen, ${again} again, ${backend}`, async () => {
          const h = voyage(backend);
          h.prompt("one", "Set sail");
          h.take();
          longStep(h, seen);
          h.leave();
          await h.end();
          h.greet();
          h.lag();
          h.prompt("two", "Row", "elsewhere");
          h.call("crew");
          h.finish("crew");
          let asked = false;
          const left = OARS - seen;
          const notice = left ? `\n…[${left} tool calls elided]` : "";
          const check = (when: string) => {
            const drawn = h.drawn().join("");
            expect(drawn.match(/\d+ tool calls elided/g) ?? [], `COUNT, ${when}`).toEqual(
              left ? [`${left} tool calls elided`] : [],
            );
            for (const id of [...oarIds(seen), "crew", ...(asked ? ["sail"] : [])])
              expect(drawn.split(`[${id}]`), `SHOWN_ONCE, ${id}, ${when}`).toHaveLength(2);
            const ids = h.buffer().messages.map((m) => m.id);
            expect(new Set(ids).size, `UNIQUE_ROWS, ${when}`).toBe(ids.length);
            expect(h.cards(), `ONE_CARD, ${when}`).toHaveLength(asked ? 1 : 0);
          };
          const read = async (when: string) => {
            for (const nth of ["first", "second"]) {
              await h.history();
              check(`${when}, ${nth}`);
              if (again === "read") continue;
              h.leave();
              h.greet();
              check(`${when}, ${nth}, greeted`);
            }
          };
          await read("prompt not saved");
          if (asks) {
            h.ask("sail");
            h.request("sail");
            h.answer("sail");
            asked = true;
            await read("question not saved");
          }
          h.say("Past the rocks. ");
          await read("text not saved");
          expect(h.drawn().join("").split("Past the rocks. "), "TEXT_ONCE").toHaveLength(2);
          h.catchUp();
          const whole = async (when: string) => {
            await read(when);
            const [, one, prompt, ...two] = h.drawn();
            expect(one, `PREVIOUS_TURN, ${when}`).toBe(marks(oarIds(seen)) + notice);
            expect(prompt, when).toBe("> Row");
            expect(two.join("").replace("{sail}", ""), `NEXT_TURN, ${when}`).toBe(
              `[crew]${asks ? "[sail]" : ""}Past the rocks. `,
            );
          };
          await whole("caught up");
          await h.end();
          await whole("ended");
        });

  test(`#6832 a long next turn drawn on a long reply gets back only its own calls, ${backend}`, async () => {
    const h = voyage(backend);
    h.prompt("one", "Set sail");
    h.take();
    longStep(h, 70);
    await h.end();
    h.greet();
    h.prompt("two", "Row", "elsewhere");
    longStep(h, 75, "rope");
    await h.end();
    h.greet();
    for (const when of ["ended", "read again"]) {
      await h.history();
      expect(h.drawn(), when).toEqual([
        "> Set sail",
        `${marks(oarIds(70))}\n…[10 tool calls elided]`,
        "> Row",
        `${marks(oarIds(75, "rope"))}\n…[5 tool calls elided]`,
      ]);
    }
  });
}

const TABLE = "| Island | Nights |\n| - | - |\n| Aeaea | 365 |";
/** The reply's calls as a count, its text, and its tables where they are drawn. */
const segmentsOf = (m: ReturnType<ReturnType<typeof voyage>["buffer"]>["messages"][number]) =>
  shareSegments(m).map((s) => (s.kind === "block" ? `<${s.block.kind}>` : s.text));

for (const backend of BACKENDS) {
  for (const seen of [0, 70])
    test(`#6950 the table in the text below the last call of a shortened row stays a table, ${seen} calls seen, ${backend}`, async () => {
      const h = voyage(backend);
      if (!seen) h.leave();
      h.prompt("one", "Set sail", seen ? "here" : "elsewhere");
      if (seen) h.take();
      h.classify(TABLE);
      h.step(() => {
        h.say("Oars out. ");
        for (const [i, id] of oarIds(OARS).entries()) {
          if (seen && i === seen) h.leave();
          // The host keeps 64 parts: the text, 62 calls and the table.
          if (i === 62) h.say(TABLE);
          h.call(id);
        }
      });
      for (const id of oarIds(OARS)) h.finish(id, STOWED);
      await h.end();
      h.greet();
      for (const when of ["ended", "read again"]) {
        await h.history();
        const reply = h.buffer().messages.at(-1)!;
        const sent = h.frames.flat().at(-1)!;
        expect(sent.parts!.slice(-2), "SHORTENED").toMatchObject([
          { text: TABLE },
          { text: "\n…[16 tool calls elided]" },
        ]);
        expect(segmentsOf(reply), `ITS_TABLE, ${when}`).toEqual([
          "Oars out. ",
          "<table>",
          `\n…[${seen ? 10 : 16} tool calls elided]`,
        ]);
        if (!seen) expect(reply.parts, `AS_SENT, ${when}`).toMatchObject(sent.parts!);
      }
    });

  for (const steps of [false, true])
    test(`#6950 a table written below the notice of a running reply stays a table, ${steps ? "below another call" : "right below it"}, ${backend}`, async () => {
      const h = voyage(backend);
      h.prompt("one", "Set sail");
      h.take();
      longStep(h, 10);
      h.greet();
      const notice = "\n…[16 tool calls elided]";
      for (const _ of ["read", "read again"]) await h.history();
      if (steps) h.finish(h.call("rope").id);
      h.say(`${TABLE}\n\nSee [the log](draft.md).`);
      await h.end();
      const links = [{ from: "draft.md", to: "log/day-one.md" }];
      h.frame({ type: "message_links", turnId: "one", links });
      const block = { ...h.classify(TABLE), partIndex: 0 };
      h.frame({ type: "message_blocks", turnId: "one", blocks: [block] });
      const drawn = segmentsOf(h.buffer().messages.at(-1)!);
      expect(drawn, "ITS_TABLE").toEqual([
        `${notice}\n\n`,
        "<table>",
        "\n\nSee [the log](log/day-one.md).",
      ]);
    });

  const LITERAL = "\n…[2 tool calls elided]";
  for (const joins of ["watched", "joined"] as const)
    for (const [name, text, below] of [
      ["with more text", `${LITERAL}\nSo the log says. `, true],
      ["with nothing else", LITERAL, true],
      ["at the end", LITERAL, false],
      ["at the end, in a sentence", `${LITERAL} is in the log. `, false],
    ] as const)
      test(`#6950 reply text that looks like the notice stays as it was written, ${name}, ${joins}, ${backend}`, async () => {
        const h = voyage(backend);
        if (joins === "joined") h.leave();
        h.prompt("one", "Set sail", joins === "joined" ? "elsewhere" : "here");
        if (joins === "watched") h.take();
        h.step(() => {
          h.call("mast");
          h.say(text);
          if (below) h.call("sheet");
        });
        h.finish("mast");
        if (below) h.finish("sheet");
        if (joins === "joined") h.greet();
        const whole = `> Set sail[mast]${text}${below ? "[sheet]" : ""}`;
        for (const when of ["read", "read again"]) {
          await h.history();
          // Claude can save a reply with its text while it still runs.
          expect(h.drawn().join(""), when).toBe(whole);
        }
        await h.end();
        for (const when of ["ended", "ended, read again"]) {
          await h.history();
          expect(h.drawn().join(""), when).toBe(whole);
          h.leave();
          h.greet();
        }
      });

  for (const seen of [0, 70, 80])
    for (const count of [2, 16])
      test(`#6950 reply text that looks like the notice stays above the real one, says ${count}, ${seen} calls seen, ${backend}`, async () => {
        const literal = `\n…[${count} tool calls elided]`;
        const h = voyage(backend);
        if (!seen) h.leave();
        h.prompt("one", "Set sail", seen ? "here" : "elsewhere");
        if (seen) h.take();
        h.step(() => {
          for (const [i, id] of oarIds(OARS).entries()) {
            if (seen && i === seen) h.leave();
            if (i === 10) h.say(literal);
            h.call(id);
          }
        });
        for (const id of oarIds(OARS)) h.finish(id, STOWED);
        if (!seen) h.greet();
        if (!seen) await h.history();
        h.leave();
        await h.end();
        h.greet();
        const left = OARS - (seen || 64);
        for (const when of ["ended", "read again"]) {
          await h.history();
          const [, reply] = h.drawn();
          const calls = oarIds(OARS);
          const placed = h.buffer().messages[1]!.parts.filter((p) => p.kind === "tool").length;
          expect(reply, when).toBe(
            marks(calls.slice(0, 10)) +
              literal +
              marks(calls.slice(10, placed)) +
              (left ? `\n…[${left} tool calls elided]` : ""),
          );
          expect(h.buffer().messages[1]!.toolCalls, `CALLS, ${when}`).toHaveLength(seen || 64);
        }
      });
}

/** What each kind of question returns. */
const RESULTS: Record<Kind, object> = {
  ask_user: { answers: PYLOS },
  ask_user_list: { answers: { oars: "Aboard" }, skipped: ["wine"] },
  ask_user_rank: { order: ["scheria", "aeolia"], unchanged: false },
  ask_user_form: { answers: { course: { value: "Coast" } }, visibleNodes: ["course"] },
};
const shownResult = (kind: Kind) => {
  const { answers, order } = RESULTS[kind] as { answers?: unknown; order?: unknown };
  return answers ?? order;
};

for (const backend of BACKENDS) {
  for (const kind of KINDS)
    for (const seen of [0, 64, 70, OARS])
      for (const earlier of [0, 1])
        test(`#6960 an answered ${kind} below the cut calls of a long reply is shown with its answer, ${seen} calls seen, ${earlier} earlier turns, ${backend}`, async () => {
          const h = voyage(backend);
          const result = JSON.stringify(RESULTS[kind]);
          if (earlier) {
            h.prompt("zero", "Where?");
            h.call("mast");
            h.finish("mast");
            h.say("Ithaca. ");
            await h.end();
          }
          if (!seen) h.leave();
          h.prompt("one", "Set sail", seen ? "here" : "elsewhere");
          if (seen) h.take();
          h.step(() => {
            for (const [i, id] of oarIds(OARS).entries()) {
              if (i === seen) h.leave();
              h.call(id);
            }
            h.ask("sail", kind);
          });
          for (const id of oarIds(OARS)) h.finish(id, STOWED);
          h.request("sail", kind);
          h.finish("sail", result);
          const check = (when: string) => {
            const held = Math.max(64, seen);
            const left = OARS - held;
            const [row] = h.drawn().filter((drawn) => drawn.includes("[oar-0]"));
            expect(row!.replaceAll("\n\n", ""), `IN_ORDER, ${when}`).toBe(
              marks([...oarIds(held), "sail"]) +
                (left ? `\n…[${left} tool calls elided]` : "") +
                "{sail}",
            );
            const cards = h.cards().map((e) => [e.requestId, shownAnswer(e)]);
            expect<unknown>(cards, `ITS_ANSWER, ${when}`).toEqual([["sail", shownResult(kind)]]);
            expect(h.answers(), `NOTHING_SENT, ${when}`).toEqual([]);
          };
          const read = async (when: string) => {
            for (const nth of ["first", "second"]) {
              h.leave();
              h.greet();
              await h.history();
              check(`${when}, ${nth}`);
              await h.history();
              check(`${when}, ${nth}, again`);
            }
          };
          await read("running");
          await h.end();
          await read("ended");
        });

  for (const seen of [0, 82, 84])
    test(`#6960 the questions a long reply has no room for are counted until the page has them, ${seen} calls seen, ${backend}`, async () => {
      const h = voyage(backend);
      if (!seen) h.leave();
      h.prompt("one", "Set sail", seen ? "here" : "elsewhere");
      if (seen) h.take();
      const asks = ["one", "two", "three", "four"];
      const calls = [...oarIds(OARS), ...asks];
      h.step(() => {
        for (const [i, id] of calls.entries()) {
          if (i === seen) h.leave();
          if (asks.includes(id)) h.ask(id);
          else h.call(id);
        }
      });
      for (const id of oarIds(OARS)) h.finish(id, STOWED);
      // The second and the third do not fit beside the first.
      const notes = (size: number) => ({ Harbour: { notes: "w".repeat(size) } });
      for (const [i, id] of asks.entries())
        h.finish(
          id,
          JSON.stringify({
            answers: { asked: id },
            annotations: notes([300, 200, 150, 1][i]! * 1000),
          }),
        );
      await h.end();
      h.greet();
      for (const when of ["ended", "read again"]) {
        await h.history();
        const sent = h.frames.flat().find((m) => m.toolCalls.some((t) => t.id === "oar-0"))!;
        const kept = sent.toolCalls.map((t) => t.id);
        expect(
          kept.filter((id) => asks.includes(id)),
          `SENT, ${when}`,
        ).toEqual(["one", "four"]);
        const has = calls.filter((id, i) => i < seen || kept.includes(id));
        const left = calls.length - has.length;
        const questions = asks.filter((id) => !has.includes(id)).length;
        const notice =
          (left ? `\n…[${left} tool calls elided]` : "") +
          (questions ? `\n…[${questions} questions among them]` : "");
        const row = h.drawn().find((drawn) => drawn.includes("[oar-0]"))!;
        expect(row.slice(0, row.indexOf("{")), `COUNTS, ${when}`).toBe(marks(has) + notice);
        expect(
          h.cards().flatMap((e) => (e.answers ? [[e.requestId, e.answers.asked]] : [])),
          `OWN_ANSWERS, ${when}`,
        ).toEqual([
          ["one", "one"],
          ["four", "four"],
        ]);
      }
    });

  for (const long of [false, true])
    test(`#6960 an answered question on an older page is shown with its answer, ${long ? "below the cut calls of a long reply" : "in a reply the host did not cut"}, ${backend}`, async () => {
      const h = voyage(backend, true);
      h.leave();
      h.prompt("one", "Set sail", "elsewhere");
      const oars = long ? oarIds(OARS) : ["oar-0"];
      h.step(() => {
        for (const id of oars) h.call(id);
        h.ask("sail");
      });
      for (const id of oars) h.finish(id, long ? STOWED : "Stowed");
      h.request("sail");
      h.answer("sail");
      await h.end();
      // The host sends pages of a chat with 300 rows or more.
      for (let i = 0; i < 160; i++) {
        h.prompt(`night-${i}`, `Night ${i}`, "elsewhere");
        h.say("Row on. ");
        await h.end();
      }
      h.greet();
      await h.page();
      expect(h.cards(), "ON_AN_OLDER_PAGE").toEqual([]);
      const check = (when: string) => {
        const replies = h.drawn().filter((drawn) => drawn.includes("[oar-0]"));
        expect(
          replies.map((drawn) => drawn.replaceAll("\n\n", "")),
          `IN_ORDER, ${when}`,
        ).toEqual([
          long
            ? `${marks([...oarIds(64), "sail"])}\n…[16 tool calls elided]{sail}`
            : "[oar-0][sail]{sail}",
        ]);
        expect(
          h.cards().map((e) => e.answers),
          `ITS_ANSWER, ${when}`,
        ).toEqual([{ "Which harbour first?": "Pylos" }]);
        expect(h.answers(), `NOTHING_SENT, ${when}`).toEqual([]);
      };
      const above = () => h.buffer().historyPage?.startIndex ?? 0;
      while (above()) {
        const first = above();
        await h.page(first);
        expect(above(), "READS_ON").toBeLessThan(first);
      }
      check("read");
      h.leave();
      h.greet();
      await h.history();
      check("connected again");
    });
}
