/**
 * A failed turn that only this page has, over a history that arrives in part
 * (#577, #6277): the page places it against the host's whole history, so it
 * ends as it does over a full replay. The host half is the real
 * `sendSessionHistory`; the socket is a double.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  HISTORY_PAGING_CAPABILITY,
  INCREMENTAL_HISTORY_CAPABILITY,
  PROTOCOL_REV,
  type ClientSessionResume,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import { approvalRequestFrame, withTurnScope } from "../../ui-server/src/ws/frames.js";
import { sendSessionHistory } from "../../ui-server/src/ws/history.js";
import { draftOwner } from "../src/lib/ask-exchanges.js";
import { sentBelow } from "../src/lib/send-order.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import type { MessageAttachment } from "../src/stores/chat-state.js";
import type { DraftSend } from "../src/stores/draft-state.js";
import { connectionLogOf } from "../src/ws-client/connection-log.js";
import { followDigests, type PageDigests } from "./fixtures/page-digests.js";
import { mastImage, permitImage } from "./photo-set-fixtures.js";

const VOYAGE = "odysseus-voyage";
type Resume = ClientSessionResume & { type: string };

class Socket {
  static last: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.last = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
  }
  deliver(...frames: unknown[]) {
    for (const frame of frames) this.raw(JSON.stringify(frame));
  }
  raw(data: string) {
    this.onmessage?.({ data } as MessageEvent);
  }
  resumes() {
    return this.sent
      .map((raw) => JSON.parse(raw) as Resume)
      .filter((frame) => frame.type === "session_resume" && frame.sessionId === VOYAGE);
  }
}

const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
let older = false;
let paging = false;
let digests: PageDigests;
/** How far the page clock goes between two reads. No order of rows may depend on it. */
let step = 0;
let clock: ReturnType<typeof spyOn<DateConstructor, "now">>;
beforeEach(() => {
  paging = false;
  let time = Date.parse("2026-07-12T08:00:00Z");
  step = 0;
  clock = spyOn(Date, "now").mockImplementation(() => (time += step));
  digests = followDigests();
});
afterEach(async () => {
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    clock.mockRestore();
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
    await digests.restore();
  }
});

const row = (
  role: "user" | "assistant",
  content: string,
  turnId?: string,
): SessionHistoryMessage => ({ role, content, toolCalls: [], ...(turnId ? { turnId } : {}) });
const LOG = [
  row("user", "Where are we bound?", "t1"),
  row("assistant", "Ithaca.", "t1"),
  row("user", "And the Sirens?", "t2"),
  row("assistant", "Wax for the crew.", "t2"),
];
const ASK = "Set sail for Scylla";
const theirs = (answer = "She is near.", turnId = "their-turn") => [
  row("user", ASK, turnId),
  row("assistant", answer, turnId),
];
const LATER = [row("user", "And the tide?", "t9"), row("assistant", "It turns.", "t9")];
/** Long enough that the host sends it in chunks. */
const LONG = Array.from({ length: 20 }, (_, i) => [
  row("user", `Watch ${i}`, `watch-${i}`),
  row("assistant", `${i} ${"oar ".repeat(12_000)}`, `watch-${i}`),
]).flat();

const idle = { type: "status", status: "idle", sessionId: VOYAGE, detail: "Session loaded" };
const thinking = (turnId: string) => ({
  type: "status",
  status: "thinking",
  sessionId: VOYAGE,
  detail: "Session in progress",
  turnId,
});
const info = { type: "session_info", sessionId: VOYAGE, isNew: false };

function opened(incremental: boolean): Socket {
  const socket = Socket.last;
  socket.readyState = 1;
  socket.onopen?.();
  socket.deliver({
    type: "server_hello",
    protocolRev: PROTOCOL_REV,
    capabilities: {
      ...(incremental ? { [INCREMENTAL_HISTORY_CAPABILITY]: true } : {}),
      ...(paging ? { [HISTORY_PAGING_CAPABILITY]: true } : {}),
    },
    principalKey: "odysseus",
  });
  return socket;
}
/** The host's history frames for the socket's newest resume; an older host does not know the proof in it. */
function reply(socket: Socket, rows: SessionHistoryMessage[]): string[] {
  const asked = socket.resumes().at(-1)!;
  const raw: string[] = [];
  sendSessionHistory(
    { send: (data: string) => void raw.push(data) } as never,
    VOYAGE,
    rows,
    undefined,
    undefined,
    paging ? asked : undefined,
    null,
    { resume: older ? undefined : asked },
  );
  return raw;
}
function respond(socket: Socket, rows: SessionHistoryMessage[], status: object = idle) {
  const raw = reply(socket, rows);
  socket.deliver(info);
  for (const data of raw) socket.raw(data);
  socket.deliver(status);
  return raw.map((data) => JSON.parse(data) as { incremental?: true; unchanged?: true });
}

/** The voyage in view on a host that sends only what is missing, or on one that cannot. */
async function sailing(incremental: boolean, log = LOG) {
  older = !incremental;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  root.connection.connect();
  const socket = opened(incremental);
  const chat = () => root.stores.chat.getState();
  chat().setActiveSession(VOYAGE);
  respond(socket, log);
  /** The next connection; `proven` once the page has the proof of the rows it holds. */
  const reconnect = async (proven = true) => {
    if (proven) await digests.settled();
    const old = Socket.last;
    old.readyState = 3;
    old.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    root.connection.reconnectNow();
    const next = opened(incremental);
    if (incremental) expect(next.resumes().at(-1)!.headDigest !== undefined).toBe(proven);
    return next;
  };
  /** The reader sends the message; the host's turn fails after `partial`. */
  const send = (partial = "") => {
    chat().addUserMessage(VOYAGE, ASK);
    chat().startAssistantMessage(VOYAGE);
    if (partial) chat().appendText(VOYAGE, partial);
  };
  const fail = (turnId = "my-turn") =>
    Socket.last.deliver({
      type: "error",
      code: "WORKER_HOST_UNAVAILABLE",
      message: "No crew",
      sessionId: VOYAGE,
      turnId,
    });
  const drawn = () =>
    chat().buffers[VOYAGE]!.messages.map((m): Shown => [
      m.content.slice(0, 40),
      m.failure?.message,
    ]);
  const now = () => connectionLogOf(root).store.getState().live.session;
  return { root, socket, reconnect, send, fail, drawn, now };
}

type Shown = [content: string, failure: string | undefined];
const shown = (rows: SessionHistoryMessage[]): Shown[] =>
  rows.map((r) => [r.content.slice(0, 40), undefined]);
const failed = (partial = ""): Shown[] => [
  [ASK, undefined],
  [partial, "No crew"],
];

describe("a failed turn of this page alone", () => {
  /** What the host holds at the reconnect, and what the page then shows. */
  const cases: Array<{
    name: string;
    rows: SessionHistoryMessage[];
    status?: object;
    expected: (partial: string) => Shown[];
  }> = [
    {
      name: "a history without new rows",
      rows: LOG,
      expected: (partial) => [...shown(LOG), ...failed(partial)],
    },
    {
      name: "the same words under another client's turn",
      rows: [...LOG, ...theirs()],
      expected: (partial) => [...shown(LOG), ...failed(partial), ...shown(theirs())],
    },
    {
      name: "the same words of another client, twice",
      rows: [...LOG, ...theirs(), ...theirs("She has six heads.", "their-second")],
      expected: (partial) => [
        ...shown(LOG),
        ...failed(partial),
        ...shown([...theirs(), ...theirs("She has six heads.")]),
      ],
    },
    {
      name: "another client's turn that runs, its answer still without a name",
      rows: [...LOG, row("user", ASK), row("assistant", "She is")],
      status: thinking("their-turn"),
      expected: (partial) => [
        ...shown(LOG),
        ...failed(partial),
        [ASK, undefined],
        ["She is", undefined],
      ],
    },
    {
      name: "many rows in chunks, with the same words in the last one",
      rows: [...LOG, ...LONG, ...theirs()],
      expected: (partial) => [...shown(LOG), ...failed(partial), ...shown([...LONG, ...theirs()])],
    },
  ];
  for (const partial of ["", "The oars"])
    for (const { name, rows, status, expected } of cases)
      for (const incremental of [true, false])
        test(`stays over ${name} (${partial || "no answer"}, ${incremental ? "only what is missing" : "whole"})`, async () => {
          const page = await sailing(incremental);
          page.send(partial);
          page.fail();
          const next = await page.reconnect();
          const frames = respond(next, rows, status);
          const part = rows === LOG ? frames[0]!.unchanged : frames[0]!.incremental;
          expect(part).toBe(incremental || undefined);
          if (rows.length > 20) expect(frames.length).toBeGreaterThan(2);
          expect(page.drawn()).toEqual(expected(partial));
          expect(next.sent.join(), "nothing is sent again").not.toContain("Scylla");
          // Over another drop too: what is held is the host's rows, never the page's.
          respond(await page.reconnect(), rows, status);
          expect(page.drawn()).toEqual(expected(partial));
        });

  for (const rows of [LOG, [...LOG, ...theirs()]]) {
    const missing = rows.length - LOG.length;
    const after = [...shown(LOG), ...failed("The oars"), ...shown(rows.slice(LOG.length))];
    const told = missing ? { incremental: true, startIndex: LOG.length } : { unchanged: true };

    test(`stays over a whole history while the page's proof is not there yet (${missing} new rows)`, async () => {
      digests.hold();
      const page = await sailing(true);
      page.send("The oars");
      page.fail();
      const next = await page.reconnect(false);
      expect(digests.pending()).toBe(1);
      const [whole] = respond(next, rows);
      expect(whole).toMatchObject({ messages: rows });
      expect([whole!.unchanged, whole!.incremental]).toEqual([undefined, undefined]);
      expect(page.drawn()).toEqual(after);
      // A proof that comes late is of rows no longer held; the next one is of all of them.
      digests.release();
      const last = await page.reconnect();
      expect(digests.pending()).toBe(0);
      expect(last.resumes().at(-1)!.sinceIndex).toBe(rows.length);
      expect(respond(last, rows)[0]).toMatchObject({ unchanged: true, messages: [] });
      expect(page.drawn()).toEqual(after);
    });

    for (const proof of ["at once", "late"])
      test(`stays when the page's proof comes ${proof} (${missing} new rows)`, async () => {
        if (proof === "late") digests.hold();
        else digests.atOnce();
        const page = await sailing(true);
        page.send("The oars");
        page.fail();
        expect(digests.pending()).toBe(proof === "late" ? 1 : 0);
        digests.release();
        const next = await page.reconnect();
        const [frame] = respond(next, rows);
        expect(frame).toMatchObject({ ...told, messages: rows.slice(LOG.length) });
        expect(page.drawn()).toEqual(after);
      });
  }

  test("is not mixed up by its own stored turn of the same name", async () => {
    for (const incremental of [true, false]) {
      const page = await sailing(incremental);
      page.send("The oars");
      page.fail();
      const mine = [row("user", ASK, "my-turn"), row("assistant", "The oars bite.", "my-turn")];
      respond(await page.reconnect(), [...LOG, ...mine, ...theirs()]);
      expect(page.drawn()).toEqual([
        ...shown(LOG),
        [ASK, undefined],
        ["The oars bite.", "No crew"],
        ...shown(theirs()),
      ]);
    }
  });

  test("ends the same when a partial reply is refused and the whole history follows", async () => {
    const rows = [...LOG, ...theirs()];
    const page = await sailing(true);
    page.send("The oars");
    page.fail();
    const kept = page.drawn();
    const next = await page.reconnect();
    const [good] = reply(next, rows);
    next.deliver(info, { ...JSON.parse(good!), startIndex: 3 });
    expect(page.drawn(), "a reply that cannot be placed is not shown").toEqual(kept);
    next.deliver(idle);
    expect([page.now(), next.resumes().length]).toEqual(["resync", 2]);
    respond(next, rows);
    expect(page.drawn()).toEqual([...shown(LOG), ...failed("The oars"), ...shown(theirs())]);
    expect(page.now()).toBe("ready");
  });

  test("ends the same when a reply's digest does not come out", async () => {
    const rows = [...LOG, ...theirs()];
    const page = await sailing(true);
    page.send("The oars");
    page.fail();
    const next = await page.reconnect();
    const [good] = reply(next, rows);
    next.deliver(info, { ...JSON.parse(good!), headDigest: "0".repeat(64) }, idle);
    await digests.settled();
    expect(next.resumes(), "the whole history is asked for").toHaveLength(2);
    expect(page.now()).toBe("resync");
    respond(next, rows);
    expect(page.drawn()).toEqual([...shown(LOG), ...failed("The oars"), ...shown(theirs())]);
    expect(page.now()).toBe("ready");
  });

  for (const lost of ["cut short by its status", "lost with its socket"])
    test(`ends the same when a reply is ${lost}`, async () => {
      const rows = [...LOG, ...LONG, ...theirs()];
      const page = await sailing(true);
      page.send("The oars");
      page.fail();
      let next = await page.reconnect();
      const chunks = reply(next, rows);
      expect(chunks.length).toBeGreaterThan(2);
      next.deliver(info);
      next.raw(chunks[0]!);
      expect(page.now()).toBe("resync");
      if (lost.startsWith("cut")) next.deliver(idle);
      else next = await page.reconnect();
      expect(page.now()).toBe("resync");
      respond(next, rows);
      expect(page.drawn()).toEqual([
        ...shown(LOG),
        ...failed("The oars"),
        ...shown([...LONG, ...theirs()]),
      ]);
      expect(page.now()).toBe("ready");
    });

  test("ends the same when the host's own snapshot overlaps the partial reply", async () => {
    const rows = [...LOG, ...theirs()];
    const page = await sailing(true);
    page.send("The oars");
    page.fail();
    const next = await page.reconnect();
    next.deliver({ ...info, turnId: "their-turn" }, info);
    next.deliver({ type: "session_history", sessionId: VOYAGE, messages: rows }, idle);
    expect(page.now()).toBe("resync");
    for (const data of reply(next, rows)) next.raw(data);
    next.deliver(idle);
    expect(page.drawn()).toEqual([...shown(LOG), ...failed("The oars"), ...shown(theirs())]);
    expect(page.now()).toBe("ready");
  });

  for (const incremental of [true, false])
    test(`that failed after the page had come back to it stays (${incremental ? "only what is missing" : "whole"})`, async () => {
      const page = await sailing(incremental);
      page.send("The oars");
      // Dropped with the outcome unknown; the host still runs it and has stored nothing.
      const next = await page.reconnect();
      respond(next, LOG, thinking("my-turn"));
      expect(page.drawn()).toEqual([...shown(LOG), [ASK, undefined], ["The oars", undefined]]);
      page.fail();
      // The error asks for what is left, and another client's turn has ended meanwhile.
      expect(next.resumes()).toHaveLength(2);
      respond(next, [...LOG, ...theirs()]);
      expect(page.drawn()).toEqual([...shown(LOG), ...failed("The oars"), ...shown(theirs())]);
      expect(page.now()).toBe("ready");
      respond(await page.reconnect(), [...LOG, ...theirs(), ...LATER]);
      expect(page.drawn()).toEqual([
        ...shown(LOG),
        ...failed("The oars"),
        ...shown([...theirs(), ...LATER]),
      ]);
    });
});

describe("a message sent after a failed one, while the host admits it", () => {
  const TIDE = "And the tide?";
  const STORM = { errorClass: "overloaded", message: "Storm" };
  const result = (turnId: string, failure?: object) => ({
    type: "result",
    sessionId: VOYAGE,
    turnId,
    outcome: failure ? "error" : "success",
    durationMs: 1,
    numTurns: 1,
    isError: !!failure,
    ...(failure ? { failure } : {}),
  });
  /** The host stored the failed turn's message, and nothing after it. */
  const HELD = [...LOG, row("user", ASK)];
  const answered = (text: string) => [
    row("user", text),
    row("assistant", "It turns.", "tide-turn"),
  ];

  /** The first turn fails, the second message is sent, and the page comes back during its admission. */
  async function admitting(
    incremental: boolean,
    { text = TIDE, partial = "The oars", named = false, seen = false },
  ) {
    const page = await sailing(incremental);
    const chat = page.root.stores.chat.getState;
    const send = (words: string, requestId: string) => {
      chat().addUserMessage(VOYAGE, words, "typed", undefined, { requestId });
      chat().startAssistantMessage(VOYAGE, undefined, requestId);
    };
    send(ASK, "first");
    Socket.last.deliver({ ...info, turnId: "my-turn", requestId: "first" });
    if (partial)
      Socket.last.deliver({
        type: "text_delta",
        sessionId: VOYAGE,
        turnId: "my-turn",
        text: partial,
      });
    Socket.last.deliver(result("my-turn", STORM), {
      type: "status",
      status: "idle",
      sessionId: VOYAGE,
      turnId: "my-turn",
    });
    if (seen) respond(await page.reconnect(), HELD);
    send(text, "second");
    if (named) Socket.last.deliver({ ...info, turnId: "tide-turn", requestId: "second" });
    const before: Shown[] = [...shown(LOG), [ASK, undefined], [partial, "Storm"]];
    const requests = () =>
      chat().buffers[VOYAGE]!.messages.flatMap((m) =>
        m.role === "user" && m.requestId ? [[m.content, m.requestId]] : [],
      );
    /** The host's answer to the newest resume, and to the ones of two more connections. */
    const replays = async (
      rows: SessionHistoryMessage[],
      status: object,
      expected: Shown[],
      asked = [
        [ASK, "first"],
        [text, "second"],
      ],
    ) => {
      for (const again of [false, true, true]) {
        const [frame] = respond(again ? await page.reconnect() : Socket.last, rows, status);
        if (again) expect(frame!.unchanged ?? frame!.incremental).toBe(incremental || undefined);
        expect(page.drawn()).toEqual(expected);
        expect(requests()).toEqual(asked);
        expect(Socket.last.sent.join(), "nothing is sent again").not.toContain(text);
      }
    };
    await page.reconnect();
    await replays(HELD, thinking("tide-turn"), [...before, [text, undefined], ["", undefined]]);
    return { page, before, replays };
  }
  const refusal = {
    type: "error",
    code: "WORKER_HOST_UNAVAILABLE",
    message: "No crew",
    sessionId: VOYAGE,
    turnId: "tide-turn",
    requestId: "second",
  };

  for (const state of ["pending", "unconfirmed", "refused"] as const)
    test(`a second message drawn outside the transcript is what runs while it is ${state}`, async () => {
      const page = await sailing(false);
      page.send("The oars");
      Socket.last.deliver(result("my-turn", STORM));
      const send = {
        requestId: "second",
        sessionId: VOYAGE,
        text: TIDE,
        attachments: [],
        state,
      } as unknown as DraftSend;
      const elsewhere = { ...send, requestId: "third", sessionId: "other-voyage", text: ASK };
      const next = await page.reconnect();
      page.root.stores.drafts.setState({
        sends: { second: send, third: { ...elsewhere, state: "pending" } },
      });
      respond(next, HELD, thinking("tide-turn"));
      const once: Shown[] = [...shown(LOG), [ASK, undefined], ["The oars", "Storm"]];
      expect(page.drawn()).toEqual(state === "refused" ? [...once, [ASK, undefined]] : once);
      respond(next, HELD);
      expect(page.drawn(), "nothing runs any more").toEqual(once);
    });

  for (const incremental of [true, false])
    for (const named of [true, false])
      for (const partial of ["The oars", ""])
        for (const seen of [true, false])
          for (const text of [TIDE, ASK]) {
            const how = [
              named ? "named" : "not named",
              partial ? "after a partial answer" : "after no answer",
              seen ? "to a page that read the first" : "to a page that did not read the first",
              text === ASK ? "in the same words" : "in other words",
              incremental ? "only what is missing" : "whole",
            ].join(", ");

            test(`stays with its own refusal (${how})`, async () => {
              const { page, before, replays } = await admitting(incremental, {
                text,
                partial,
                named,
                seen,
              });
              Socket.last.deliver(refusal);
              const both: Shown[] = [...before, [text, undefined], ["", "No crew"]];
              expect(page.drawn()).toEqual(both);
              await replays(HELD, idle, both);
              const later = [row("user", "And the wind?"), row("assistant", "West.", "wind-turn")];
              respond(await page.reconnect(), [...HELD, ...later]);
              expect(page.drawn()).toEqual([...both, ...shown(later)]);
            });

            test(`gets its own answer (${how})`, async () => {
              const { page, before } = await admitting(incremental, {
                text,
                partial,
                named,
                seen,
              });
              const delta = { type: "text_delta", sessionId: VOYAGE, turnId: "tide-turn" };
              Socket.last.deliver({ ...delta, text: "It tu" });
              const [asked, answer] = shown(answered(text));
              respond(await page.reconnect(), [...HELD, row("user", text)], thinking("tide-turn"));
              expect(page.drawn()).toEqual([...before, asked!, ["It tu", undefined]]);
              Socket.last.deliver({ ...delta, text: "rns." }, result("tide-turn"));
              for (let again = 0; again < 3; again++) {
                respond(await page.reconnect(), [...HELD, ...answered(text)]);
                expect(page.drawn()).toEqual([...before, asked!, answer!]);
              }
            });
          }
});

/** A page whose messages go out as the composer sends them, each under its own request. */
async function sending(incremental: boolean, log = LOG) {
  const page = await sailing(incremental, log);
  const chat = page.root.stores.chat.getState;
  const drafts = page.root.stores.drafts.getState;
  const begin = (text: string, requestId: string, sessionId: string | null = VOYAGE, more = {}) =>
    drafts().beginSend(
      {
        requestId,
        draftId: `draft-${requestId}`,
        sessionId,
        text,
        attachments: [],
        message: {
          type: "chat_message",
          text,
          ...(sessionId === null ? {} : { sessionId }),
          requestId,
          ...more,
        },
      },
      text,
    );
  const send = (text: string, requestId: string, pictures?: MessageAttachment[]) => {
    begin(text, requestId);
    chat().addUserMessage(VOYAGE, text, "typed", pictures, { requestId });
    chat().startAssistantMessage(VOYAGE, undefined, requestId);
  };
  const starts = (turnId: string, requestId: string) =>
    Socket.last.deliver({ ...info, turnId, requestId });
  const says = (turnId: string, text: string) =>
    Socket.last.deliver({ type: "text_delta", sessionId: VOYAGE, turnId, text });
  const error = (turnId: string, requestId?: string) => ({
    type: "error",
    code: "BACKEND_ERROR",
    message: "No crew",
    sessionId: VOYAGE,
    turnId,
    ...(requestId ? { requestId } : {}),
  });
  /** A turn from its message to its end: it fails, or `answer` is all it says. */
  const turn = (
    text: string,
    name: string,
    end: { partial?: string; answer?: string; pictures?: MessageAttachment[] },
  ) => {
    send(text, name, end.pictures);
    starts(name, name);
    const said = end.answer ?? end.partial;
    if (said) says(name, said);
    Socket.last.deliver(
      ...(end.answer === undefined
        ? [error(name, name), { ...idle, turnId: name }]
        : [{ type: "result", sessionId: VOYAGE, turnId: name, outcome: "success" }]),
    );
  };
  const requests = () =>
    chat().buffers[VOYAGE]!.messages.flatMap(({ role, requestId }) =>
      role === "user" && requestId ? [requestId] : [],
    );
  /** What is drawn after each of `times` connections that bring these rows. */
  const replays = async (rows: SessionHistoryMessage[], expected: Shown[], times = 3) => {
    for (let n = 0; n < times; n++) {
      respond(await page.reconnect(), rows);
      expect(page.drawn(), `replay ${n + 1}`).toEqual(expected);
    }
  };
  return { ...page, chat, drafts, begin, send, starts, says, error, turn, requests, replays };
}
const said = (text: string): Shown => [text, undefined];

describe("a failed message that the host keeps as one with the next (Claude)", () => {
  const TIDE = "And the tide?";
  const OARS = "Are the oars out?";
  const both = (...texts: string[]) => texts.join("\n\n");
  const fold = (texts: string[], turnId?: string) => [
    row("user", both(...texts)),
    row("assistant", "It turns.", turnId),
  ];

  for (const incremental of [true, false])
    for (const partial of ["", "The oars"])
      for (const named of [true, false]) {
        const how = [
          partial || "no answer",
          named ? "named" : "not named",
          incremental ? "only what is missing" : "whole",
        ].join(", ");
        const name = named ? "tide" : undefined;

        test(`is drawn once, with its failure, above the next one (${how})`, async () => {
          const page = await sending(incremental);
          page.turn(ASK, "first", { partial });
          page.turn(TIDE, "tide", { answer: "It turns." });
          const all = [...shown(LOG), ...failed(partial), said(TIDE), said("It turns.")];
          expect(page.drawn()).toEqual(all);
          await page.replays([...LOG, ...fold([ASK, TIDE], name)], all);
          expect(page.requests()).toEqual(["first", "tide"]);
          await page.replays(
            [...LOG, ...fold([ASK, TIDE], name), ...LATER],
            [...all, ...shown(LATER)],
          );
        });

        test(`is drawn once after the host had it on its own (${how})`, async () => {
          const page = await sending(incremental);
          page.turn(ASK, "first", { partial });
          await page.replays([...LOG, row("user", ASK)], [...shown(LOG), ...failed(partial)], 1);
          // Another client asks next, so this page never sent the second half.
          await page.replays(
            [...LOG, ...fold([ASK, TIDE], named ? "theirs" : undefined)],
            [...shown(LOG), ...failed(partial), said(TIDE), said("It turns.")],
          );
        });

        test(`is drawn once while the next one is answered (${how})`, async () => {
          const page = await sending(incremental);
          page.turn(ASK, "first", { partial });
          page.send(TIDE, "tide");
          if (named) page.starts("tide", "tide");
          const next = await page.reconnect();
          respond(next, [...LOG, row("user", both(ASK, TIDE))], thinking("tide"));
          const before = [...shown(LOG), ...failed(partial), said(TIDE)];
          expect(page.drawn().slice(0, before.length)).toEqual(before);
          page.starts("tide", "tide");
          page.says("tide", "It turns.");
          next.deliver({ type: "result", sessionId: VOYAGE, turnId: "tide", outcome: "success" });
          expect(page.drawn()).toEqual([...before, said("It turns.")]);
          await page.replays(
            [...LOG, ...fold([ASK, TIDE], name)],
            [...before, said("It turns.")],
            2,
          );
        });
      }

  test("is drawn once for each failure in a row, also in the same words", async () => {
    for (const words of [
      [ASK, OARS, TIDE],
      [ASK, ASK, TIDE],
      [ASK, ASK, ASK],
    ]) {
      const page = await sending(false);
      page.turn(words[0]!, "one", {});
      page.turn(words[1]!, "two", { partial: "Row" });
      page.turn(words[2]!, "three", { answer: "It turns." });
      const all: Shown[] = [
        ...shown(LOG),
        said(words[0]!),
        ["", "No crew"],
        said(words[1]!),
        ["Row", "No crew"],
        said(words[2]!),
        said("It turns."),
      ];
      expect(page.drawn()).toEqual(all);
      await page.replays([...LOG, ...fold(words, "three")], all);
    }
  });

  test("keeps the place of a refused one that the host never had", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", {});
    page.turn(OARS, "two", {});
    page.turn(TIDE, "three", { answer: "It turns." });
    const all = page.drawn();
    await page.replays([...LOG, ...fold([ASK, TIDE], "three")], all);
  });

  test("is found in a text the host shortened, and in a history in chunks", async () => {
    const page = await sending(false);
    const long = `${TIDE} ${"wave ".repeat(400)}`;
    page.turn(ASK, "first", {});
    page.turn(long, "tide", { answer: "It turns." });
    const all = both(ASK, long);
    const short = `${all.slice(0, 200)}\n…[${all.length - 200} chars elided]`;
    const rows = [row("user", short, "tide"), row("assistant", "It turns.", "tide")];
    await page.replays(
      [...LOG, ...LONG, ...rows],
      [...shown([...LOG, ...LONG]), ...failed(), said(long.slice(0, 40)), said("It turns.")],
    );
    // The page has the whole text of its own message, and keeps it.
    expect(page.chat().buffers[VOYAGE]!.messages.at(-2)!.content).toBe(long);
  });

  test("is found when the whole history replaces a page of it", async () => {
    paging = true;
    const log = Array.from({ length: 150 }, (_, i) => [
      row("user", `Watch ${i}`, `watch-${i}`),
      row("assistant", `All is well ${i}`, `watch-${i}`),
    ]).flat();
    const page = await sending(false, log);
    expect(page.drawn()).toEqual(shown(log.slice(200)));
    page.turn(ASK, "first", { partial: "The oars" });
    page.turn(TIDE, "tide", { answer: "It turns." });
    const asked = page.root.connection.send({
      type: "session_resume",
      sessionId: VOYAGE,
      beforeIndex: 200,
      limit: 100,
    });
    expect(asked).toBe(true);
    const rows = [...log, ...fold([ASK, TIDE], "tide")];
    for (const data of reply(page.socket, rows)) page.socket.raw(data);
    const all = [...shown(log), ...failed("The oars"), said(TIDE), said("It turns.")];
    expect(page.drawn()).toEqual(all);
    await page.replays(rows, all, 2);
  });

  test("a reply that is lost and asked for again ends the same", async () => {
    const page = await sending(true);
    page.turn(ASK, "first", { partial: "The oars" });
    page.turn(TIDE, "tide", { answer: "It turns." });
    const all = page.drawn();
    const rows = [...LOG, ...LONG, ...fold([ASK, TIDE], "tide")];
    const next = await page.reconnect();
    const chunks = reply(next, rows);
    next.deliver(info);
    for (const data of chunks.slice(0, -1)) next.raw(data);
    const expected = [...shown([...LOG, ...LONG]), ...all.slice(LOG.length)];
    await page.replays(rows, expected, 2);
  });

  test("gives each message its own pictures back", async () => {
    const page = await sending(false);
    const pictures = (count: number) =>
      Array.from({ length: count }, (_, i): MessageAttachment => ({
        previewUrl: `data:image/png;base64,${i}`,
        mediaType: "image/png",
      }));
    page.turn(ASK, "first", { pictures: pictures(1) });
    page.turn(TIDE, "tide", { answer: "It turns.", pictures: pictures(2) });
    const [asked, answer] = fold([ASK, TIDE], "tide");
    const all = page.drawn();
    await page.replays([...LOG, { ...asked!, attachmentCount: 3 }, answer!], all);
    const counts = page.chat().buffers[VOYAGE]!.messages.map((m) => m.attachmentCount);
    expect(counts.filter(Boolean)).toEqual([1, 2]);
  });

  // `A+B` is one message with the words of A and B, `/` a new connection. The host keeps every
  // message but a refused one, and none of what a failed turn (`part`) had said.
  for (const [named, voyages] of [
    [
      true,
      [
        "other:A / part:A / fail:B refused:A+B",
        "part:B / part:A / part:A+A / refused:A+A fail:A",
        "refused:A+B / fail:A / refused:A+B part:A refused:B / part:B",
        "ok:A+B / fail:A fail:A+A /",
        "ok:A+A / part:A ok:A /",
        "refused:A+B fail:A / part:B / ok:A+B /",
        "refused:A+A / fail:A fail:A / other:B /",
        "fail:A / ok:B / refused:A / fail:A+B",
        "part:A ok:A+B / refused:A / fail:A+B /",
        "refused:A+B / ok:A+B / fail:A+B / part:A ok:A /",
        "fail:A+B / fail:A / refused:A+B / refused:A+B / part:B fail:A+B /",
        "part:A+B / refused:A / part:A / refused:A+B part:B /",
      ],
    ],
    [
      false,
      [
        "ok:A+B / fail:A / refused:A+B / fail:B",
        "part:A / ok:B fail:A+B / fail:C",
        "part:A / refused:A+B / part:B ok:A+B",
        "ok:C / part:A+B / refused:A refused:A+B fail:A ok:B",
      ],
    ],
  ] as const)
    for (const voyage of voyages)
      test(`every message is drawn once, in its order: ${voyage} (${named ? "named" : "not named"})`, async () => {
        const page = await sending(false);
        const words = { A: ASK, B: TIDE, C: OARS };
        const host = [...LOG];
        const all = shown(LOG);
        const keep = (text: string) => {
          const last = host.at(-1)!;
          if (last.role === "user") host[host.length - 1] = row("user", both(last.content, text));
          else host.push(row("user", text));
        };
        const answers = (text: string, id: string) =>
          host.push(row("assistant", text, named ? id : undefined));
        for (const [n, step] of voyage.split(" ").entries()) {
          if (step === "/") {
            respond(await page.reconnect(), host);
            continue;
          }
          const [kind, letters] = step.split(":") as [string, string];
          const text = both(...letters.split("+").map((letter) => words[letter as "A"]));
          const [id, answer] = [`turn-${n}`, `Aye, ${n}.`];
          const partial = kind === "part" ? `Well, ${n}` : "";
          const ok = kind === "ok" || kind === "other";
          if (kind !== "other") page.turn(text, id, ok ? { answer } : { partial });
          if (kind !== "refused") keep(text);
          if (ok) answers(answer, id);
          all.push(said(text.slice(0, 40)), ok ? said(answer) : [partial, "No crew"]);
        }
        await page.replays(host, all, 2);
      });

  describe("one message that has the words of both", () => {
    const compound = both(ASK, TIDE);

    test("stays one when this page sent it as one", async () => {
      const page = await sending(false);
      page.turn(ASK, "first", { partial: "The oars" });
      page.turn(compound, "again", { answer: "It turns." });
      const all = page.drawn();
      // The host never had the refused one.
      await page.replays([...LOG, ...fold([ASK, TIDE], "again")], all);
      expect(all).toContainEqual(said(compound));
    });

    test("is told from the two sent apart by the turn that answered it", async () => {
      const page = await sending(false);
      page.turn(ASK, "first", {});
      page.turn(TIDE, "tide", { answer: "It turns." });
      page.turn(compound, "again", { answer: "It turns twice." });
      const all = page.drawn();
      const again = [row("user", compound), row("assistant", "It turns twice.", "again")];
      await page.replays([...LOG, ...fold([ASK, TIDE], "tide"), ...again], all);
    });

    // Nothing here tells another client's one long message from its shorter one that the
    // host joined to the failed one. So both stay whole, also when the words are then twice.
    for (const partial of ["", "The oars"])
      for (const turnId of ["theirs", undefined])
        for (const answer of ["It turns.", ""])
          test(`stays whole below the failed one that this page never read from the host (${partial || "no partial answer"}, ${turnId ?? "no name"}, ${answer || "no answer yet"})`, async () => {
            const page = await sending(false);
            page.turn(ASK, "first", { partial });
            const theirRow = row("user", compound);
            const rows = [...LOG, theirRow, ...(answer ? [row("assistant", answer, turnId)] : [])];
            const all = [...shown(LOG), ...failed(partial), ...shown(rows.slice(LOG.length))];
            await page.replays(rows, all, 2);
            await page.replays([...rows, ...LATER], [...all, ...shown(LATER)]);
            const { messages } = page.chat().buffers[VOYAGE]!;
            expect(messages.filter(({ content }) => content === compound)).toHaveLength(1);
            expect(page.requests()).toEqual(["first"]);
          });

    for (const between of [[], LONG])
      test(`stays one beside the failed one the host still has${between.length ? ", in another chunk" : ""}`, async () => {
        const page = await sending(false);
        page.turn(ASK, "first", {});
        await page.replays([...LOG, row("user", ASK)], [...shown(LOG), ...failed()], 1);
        const held = [...LOG, row("user", ASK), row("assistant", "", "first"), ...between];
        await page.replays(
          [...held, ...fold([ASK, TIDE], "theirs")],
          [...shown(LOG), ...failed(), ...shown(between), said(compound), said("It turns.")],
        );
      });

    test("stays one when another turn than this page's next one answered it", async () => {
      const page = await sending(false);
      page.turn(ASK, "first", {});
      page.turn(TIDE, "tide", { answer: "It turns." });
      const other = [row("user", compound), row("assistant", "It never turned.", "theirs")];
      const own = [row("user", TIDE), row("assistant", "It turns.", "tide")];
      await page.replays(
        [...LOG, ...other, ...own],
        [...shown(LOG), ...failed(), ...shown([...other, ...own])],
      );
    });

    test("stays one when it only begins with the failed one's words", async () => {
      const page = await sending(false);
      const long = "wave ".repeat(400).trim();
      page.turn("Row", "first", {});
      page.turn(long, "second", {});
      const text = `Row: ${long}`;
      const cut = `${text.slice(0, 200)}\n…[${text.length - 200} chars elided]`;
      const rows = [...LOG, row("user", cut), row("assistant", "Aye.")];
      const drawn = [
        said("Row"),
        ["", "No crew"],
        said(long.slice(0, 40)),
        ["", "No crew"],
      ] as Shown[];
      await page.replays(rows, [...shown(LOG), ...drawn, ...shown(rows.slice(-2))]);
    });
  });
});

describe("the running turn's own message, in words that were sent before", () => {
  const TIDE = "And the tide?";

  test("is not the earlier one, when the host's last message is an earlier one too", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: "The oars" });
    page.turn(TIDE, "two", { partial: "The sea" });
    const rows = [...LOG, row("user", ASK), row("user", TIDE)];
    const before = page.drawn();
    page.send(ASK, "three");
    page.starts("three", "three");
    for (let n = 0; n < 2; n++) {
      respond(await page.reconnect(), rows, thinking("three"));
      expect(page.drawn().slice(0, before.length + 1)).toEqual([...before, said(ASK)]);
    }
    Socket.last.deliver(page.error("three", "three"));
    await page.replays(rows, [...before, ...failed()], 2);
  });

  for (const partial of ["", "Heave"])
    test(`is stored when a follow-up in earlier words comes after it (${partial || "no answer yet"})`, async () => {
      const page = await sending(false);
      page.turn(TIDE, "one", {});
      page.turn(ASK, "two", { answer: "Aye." });
      if (partial) page.turn(TIDE, "three", { answer: "It turns." });
      const before = page.drawn();
      page.send(ASK, "four");
      page.starts("four", "four");
      if (partial) page.says("four", partial);
      const rows = [
        ...LOG,
        row("user", ASK),
        row("assistant", "Aye.", "two"),
        ...(partial ? [row("user", TIDE), row("assistant", "It turns.", "three")] : []),
        row("user", ASK),
        ...(partial ? [row("assistant", partial)] : []),
        row("user", TIDE),
      ];
      const next = [said(ASK), ...(partial ? [said(partial)] : []), said(TIDE)];
      for (let n = 0; n < 2; n++) {
        respond(await page.reconnect(), rows, thinking("four"));
        expect(page.drawn().slice(0, before.length + next.length)).toEqual([...before, ...next]);
      }
    });
});

for (const [clockName, by] of [
  ["stands still", 0],
  ["goes back", -1],
  ["goes on", 1],
] as const)
  describe(`a message whose receipt comes after the history that has it (the clock ${clockName})`, () => {
    beforeEach(() => void (step = by));
    const unnamed = row("user", ASK);
    /** Sent, its receipt lost with the socket, and read back from the host's history. */
    async function late(rows: SessionHistoryMessage[], status: object = idle, incremental = false) {
      const page = await sending(incremental);
      page.begin(ASK, "lost", VOYAGE, { thinkingLevel: "high" });
      const next = await page.reconnect();
      expect(page.drafts().sends.lost?.state).toBe("unconfirmed");
      respond(next, rows, status);
      return { ...page, next };
    }

    for (const incremental of [true, false])
      for (const partial of ["", "The oars"])
        for (const status of [idle, thinking("mine")]) {
          const how = `${partial || "no answer"}, ${status === idle ? "ended" : "runs"}, ${incremental ? "only what is missing" : "whole"}`;
          const rows = [...LOG, unnamed, ...(partial ? [row("assistant", partial)] : [])];

          test(`is drawn once when that is its turn's error (${how})`, async () => {
            const page = await late(rows, status, incremental);
            page.next.deliver(page.error("mine", "lost"));
            expect(page.drawn()).toEqual([...shown(LOG), ...failed(partial)]);
            expect(page.requests()).toEqual(["lost"]);
            await page.replays(rows, [...shown(LOG), ...failed(partial)]);
            expect(page.next.sent.join(), "nothing is sent again").not.toContain("Scylla");
          });

          test(`is drawn once when that is its turn's start (${how})`, async () => {
            const page = await late(rows, status, incremental);
            page.starts("mine", "lost");
            page.says("mine", " bite.");
            page.next.deliver({
              type: "result",
              sessionId: VOYAGE,
              turnId: "mine",
              outcome: "success",
            });
            const all = [...shown(LOG), said(ASK), said(`${partial} bite.`)];
            expect(page.drawn()).toEqual(all);
            await page.replays(
              [...LOG, unnamed, row("assistant", `${partial} bite.`, "mine")],
              all,
            );
          });
        }

    test("shows the failure on the answer its history names", async () => {
      const rows = [...LOG, unnamed, row("assistant", "The oars", "mine")];
      const page = await late(rows);
      page.next.deliver(page.error("mine", "lost"));
      await page.replays(rows, [...shown(LOG), ...failed("The oars")]);
    });

    test("is drawn once above a follow-up its turn took", async () => {
      const rows = [...LOG, unnamed, row("assistant", "The oars"), row("user", "Row!")];
      const page = await late(rows, thinking("mine"));
      page.next.deliver(page.error("mine", "lost"));
      const all = [...shown(LOG), ...failed("The oars"), said("Row!")];
      expect(page.drawn().filter(([text]) => text)).toEqual(all);
      await page.replays(rows, all);
    });

    for (const answer of ["error", "start"])
      for (const after of [[], theirs("Not yet.")])
        test(`is the one of the turn that its ${answer} names${after.length ? ", also above another one's" : ""}`, async () => {
          const page = await late([
            ...LOG,
            unnamed,
            row("assistant", "The oars", "mine"),
            ...after,
          ]);
          if (answer === "error") page.next.deliver(page.error("mine", "lost"));
          else page.starts("mine", "lost");
          expect(page.drawn()).toEqual([
            ...shown(LOG),
            said(ASK),
            ["The oars", answer === "error" ? "No crew" : undefined],
            ...shown(after),
          ]);
          const { messages } = page.chat().buffers[VOYAGE]!;
          expect(messages.find(({ requestId }) => requestId)?.thinkingLevel).toBe("high");
          if (answer === "start") expect(messages.some((m) => m.isStreaming)).toBe(false);
        });

    test("is the newest of several that can be it", async () => {
      const other = [unnamed, row("assistant", "She is near.")];
      const page = await sending(false);
      page.begin(ASK, "lost");
      // These went out later, but none of them can be this message's own row.
      page.begin("Row!", "words");
      page.begin(ASK, "chat", "odysseus-harbour");
      page.begin(ASK, "over");
      page.drafts().refused("over");
      respond(await page.reconnect(), [...LOG, ...other, unnamed]);
      Socket.last.deliver(page.error("mine", "lost"));
      expect(page.drawn()).toEqual([...shown([...LOG, ...other]), ...failed()]);
    });

    test("goes on below the follow-up that its turn took", async () => {
      const rows = [...LOG, unnamed, row("assistant", "The oars"), row("user", "Row!")];
      const page = await late(rows, thinking("mine"));
      page.starts("mine", "lost");
      page.says("mine", "Aye.");
      expect(page.drawn()).toEqual([...shown(rows), said("Aye.")]);
      expect(page.requests()).toEqual(["lost"]);
    });

    test("does not take a row that this page drew itself", async () => {
      const page = await late(LOG);
      page.chat().addUserMessage(VOYAGE, ASK);
      page.next.deliver(page.error("mine", "lost"));
      expect(page.drawn()).toEqual([...shown(LOG), said(ASK), ...failed()]);
    });

    test("is a second one when the history has only an earlier one, or another client's", async () => {
      for (const [log, held] of [
        [
          [...LOG, ...theirs()],
          [...LOG, ...theirs()],
        ],
        [LOG, [...LOG, ...theirs()]],
        [[...LOG, unnamed, row("assistant", "She is near.")], undefined],
      ] as const) {
        const page = await sending(false, [...log]);
        page.send(ASK, "lost");
        const rows = [...(held ?? log)];
        respond(await page.reconnect(), rows);
        Socket.last.deliver(page.error("mine", "lost"));
        await page.replays(rows, [...shown(rows), ...failed()]);
      }
    });

    test("each of two in the same words takes its own", async () => {
      const page = await sending(false);
      page.send(ASK, "one");
      page.send(ASK, "two");
      const rows = [...LOG, unnamed, row("assistant", "Aye."), unnamed];
      respond(await page.reconnect(), rows);
      Socket.last.deliver(page.error("first", "one"));
      expect(page.requests()).toEqual(["one"]);
      expect(page.drawn()).toEqual([...shown(LOG), said(ASK), ["Aye.", "No crew"], said(ASK)]);
      Socket.last.deliver(page.error("second", "two"));
      expect(page.requests()).toEqual(["one", "two"]);
      await page.replays(rows, [...shown(LOG), said(ASK), ["Aye.", "No crew"], ...failed()]);
    });

    test("the second of two in the same words is added when the history has one", async () => {
      const page = await sending(false);
      page.begin(ASK, "one");
      page.begin(ASK, "two");
      respond(await page.reconnect(), [...LOG, unnamed], thinking("first"));
      page.starts("first", "one");
      page.starts("second", "two");
      expect(page.requests()).toEqual(["one", "two"]);
    });

    for (const partial of ["", "The oars"])
      test(`a queued one that started meanwhile is drawn once, with its picture (${partial || "no answer"})`, async () => {
        const page = await sending(false);
        page.turn("Row!", "row", { answer: "Aye." });
        const attachments = [{ previewUrl: "data:image/png;base64,1", mediaType: "image/png" }];
        page.root.stores.followUp.getState().addLocal(VOYAGE, {
          requestId: "queued",
          text: ASK,
          source: "typed",
          attachments,
          queuedAt: Date.now(),
        });
        const rows = [
          ...LOG,
          row("user", "Row!"),
          row("assistant", "Aye.", "row"),
          { ...unnamed, attachmentCount: 1 },
          ...(partial ? [row("assistant", partial, "mine")] : []),
        ];
        // The same connection: a read of the history overtakes the report that the turn started.
        respond(Socket.last, rows, partial ? idle : thinking("mine"));
        Socket.last.deliver(page.error("mine", "queued"));
        const all = [...shown(rows.slice(0, LOG.length + 2)), ...failed(partial)];
        expect(page.drawn()).toEqual(all);
        const own = page.chat().buffers[VOYAGE]!.messages.find((m) => m.requestId === "queued");
        expect(own?.attachments).toEqual(attachments);
        await page.replays(rows, all);
      });

    for (const [what, stored, taken] of [
      ["its own", permitImage, true],
      ["another", mastImage, false],
    ] as const)
      test(`a queued one that started meanwhile ${taken ? "takes" : "leaves"} the row that has ${what} file`, async () => {
        const page = await sending(false);
        const { fileId } = permitImage;
        const picture = { previewUrl: "data:image/png;base64,1", mediaType: "image/png", fileId };
        page.root.stores.followUp.getState().addLocal(VOYAGE, {
          requestId: "queued",
          text: ASK,
          source: "typed",
          attachments: [picture],
          attachmentFiles: [permitImage],
          queuedAt: Date.now(),
        });
        const saved = { ...unnamed, attachmentCount: 1, attachmentFiles: [stored] };
        respond(Socket.last, [...LOG, saved]);
        page.starts("mine", "queued");
        const { messages } = page.chat().buffers[VOYAGE]!;
        const asked = messages.filter((m) => m.role === "user" && m.content === ASK);
        const own = ["queued", fileId, picture.previewUrl];
        const drawn = asked.map((m) => [
          m.requestId,
          m.attachmentFiles?.[0]?.fileId,
          m.attachments?.[0]?.previewUrl,
        ]);
        expect(drawn).toEqual(taken ? [own] : [[undefined, mastImage.fileId, undefined], own]);
      });

    test("sent again on purpose is a message of its own", async () => {
      const page = await late([...LOG, unnamed]);
      expect(page.root.connection.drafts.resend("lost")).toBe(true);
      expect(page.drawn()).toEqual([...shown(LOG), said(ASK), said(ASK), said("")]);
    });

    const aye = row("assistant", "Aye.");
    for (const incremental of [true, false])
      for (const stored of [[], [unnamed], [unnamed, row("assistant", "The oars")]])
        for (const partial of ["error", "start"])
          test(`is told from an older one that the replay draws anew, by its ${partial} (${stored.length} rows stored, ${incremental ? "only what is missing" : "whole"})`, async () => {
            const page = await sending(incremental);
            page.turn(ASK, "older", { answer: "Aye." });
            page.begin(ASK, "lost");
            // The page never saw the turn above it, so the older one is at another place now.
            const above = [row("user", "And the tide?"), row("assistant", "It turns.")];
            const rows = [...LOG, ...above, unnamed, aye, ...stored];
            respond(await page.reconnect(), rows);
            const old = shown([...LOG, ...above, unnamed, aye]);
            if (partial === "start") {
              page.starts("mine", "lost");
              const all = page.drawn();
              expect(all.slice(0, old.length)).toEqual(old);
              expect(all.slice(old.length).filter(([text]) => text === ASK)).toHaveLength(1);
              return;
            }
            Socket.last.deliver(page.error("mine", "lost"));
            const all = [...old, ...failed(stored[1]?.content)];
            expect(page.drawn()).toEqual(all);
            await page.replays(rows, all);
          });

    for (const stored of [false, true])
      test(`is told from an older one that the page did not have yet (${stored ? "stored" : "not stored"})`, async () => {
        paging = true;
        const log = Array.from({ length: 150 }, (_, i) => [
          row("user", i === 50 ? ASK : `Watch ${i}`),
          row("assistant", `All is well ${i}`),
        ]).flat();
        const page = await sending(false, log);
        expect(page.drawn()).toEqual(shown(log.slice(200)));
        page.begin(ASK, "lost");
        // A page that reconnects asks for all of it.
        const rows = stored ? [...log, unnamed] : log;
        respond(await page.reconnect(), rows);
        expect(page.drawn()).toEqual(shown(rows));
        Socket.last.deliver(page.error("mine", "lost"));
        expect(page.drawn()).toEqual([...shown(log), ...failed()]);
        expect(page.requests()).toEqual(["lost"]);
      });

    for (const stored of [false, true])
      test(`is told from the same words sent all along, also those the page did not have (${stored ? "stored" : "not stored"})`, async () => {
        paging = true;
        const log = Array.from({ length: 150 }, () => [unnamed, aye]).flat();
        const page = await sending(false, log);
        expect(page.drawn()).toHaveLength(100);
        page.begin(ASK, "lost");
        respond(await page.reconnect(), stored ? [...log, unnamed] : log);
        Socket.last.deliver(page.error("mine", "lost"));
        expect(page.drawn()).toEqual([...shown(log), ...failed()]);
      });

    for (const stored of [[], [unnamed], [unnamed, row("assistant", "The oars")]])
      test(`is told from an older one below another client's in the same words (${stored.length} rows stored)`, async () => {
        const page = await sending(false);
        page.turn(ASK, "older", { answer: "Aye." });
        page.begin(ASK, "lost");
        const held = [...LOG, unnamed, row("assistant", "Not yet."), unnamed, aye];
        respond(await page.reconnect(), [...held, ...stored]);
        Socket.last.deliver(page.error("mine", "lost"));
        expect(page.drawn()).toEqual([...shown(held), ...failed(stored[1]?.content)]);
      });

    for (const [name, stored, once] of [
      ["one without an answer", [unnamed], true],
      ["an answered one", [unnamed, aye], false],
      ["one above another", [unnamed, ...LATER], false],
      ["one above another without a name", [unnamed, row("user", "Row!")], false],
    ] as const)
      test(`sent before the chat was read, it is ${once ? "" : "not "}${name}`, async () => {
        const page = await sending(false);
        page.chat().setActiveSession("odysseus-harbour");
        page.root.stores.chat.setState({ buffers: {} });
        page.chat().setActiveSession(VOYAGE);
        page.begin(ASK, "lost");
        const rows = [...LOG, ...stored];
        respond(await page.reconnect(), rows);
        Socket.last.deliver(page.error("mine", "lost"));
        // Nothing says which came first, so an answered one keeps its answer.
        await page.replays(
          rows,
          once ? [...shown(LOG), ...failed()] : [...shown(rows), ...failed()],
        );
      });

    for (const cut of [false, true])
      test(`sent while the chat is still being read, it is not one of the rows to come (${cut ? "a second read" : "the first"})`, async () => {
        const page = await sending(false);
        page.root.stores.chat.setState({ buffers: {} });
        const rows = [...LOG, ...LONG, unnamed, aye];
        const [first, ...others] = reply(await page.reconnect(), rows);
        Socket.last.deliver(info);
        Socket.last.raw(first!);
        if (cut) {
          await page.reconnect();
          Socket.last.deliver(info);
          Socket.last.raw(first!);
        }
        page.begin(ASK, "lost");
        for (const data of others) Socket.last.raw(data);
        Socket.last.deliver(idle);
        respond(await page.reconnect(), rows);
        Socket.last.deliver(page.error("mine", "lost"));
        expect(page.drawn()).toEqual([...shown(rows), ...failed()]);
        await page.replays(rows, [...shown(rows), ...failed()]);
      });

    for (const answered of [true, false])
      test(`sent by an earlier page, it is ${answered ? "not taken for an answered one" : "the last one without an answer"}`, async () => {
        const rows = [...LOG, unnamed, ...(answered ? [aye] : [])];
        const page = await sending(false, rows);
        page.begin(ASK, "now");
        const { state: _state, sentAt: _sentAt, ...send } = page.drafts().sends.now!;
        page.drafts().refused("now");
        page.drafts().beginSnapshotSend({
          ...send,
          requestId: "lost",
          snapshotId: "snapshot",
          unconfirmedAs: "disconnected",
        });
        Socket.last.deliver(page.error("mine", "lost"));
        expect(page.drawn()).toEqual([...shown(answered ? rows : LOG), ...failed()]);
      });

    for (const answer of [[], [row("assistant", "Not yet.")]])
      for (const stored of [[], [unnamed], [unnamed, aye]])
        for (const above of [[], [row("user", "And the tide?"), row("assistant", "It turns.")]])
          for (const older of [[], [unnamed, aye]])
            test(`is told from another client's that had no answer yet (${older.length} older rows, ${answer.length} answers since, ${stored.length} rows stored, ${above.length} new ones above)`, async () => {
              const page = await sending(false, [...LOG, ...older, unnamed]);
              page.begin(ASK, "lost");
              const held = [...LOG, ...older, ...above, unnamed, ...answer];
              respond(await page.reconnect(), [...held, ...stored]);
              Socket.last.deliver(page.error("mine", "lost"));
              expect(page.drawn()).toEqual([...shown(held), ...failed(stored[1]?.content)]);
            });

    test("is not an answered one when nothing of the chat then is known any more", async () => {
      const page = await sending(false);
      page.begin(ASK, "lost");
      const rows = [row("user", "And the tide?"), row("assistant", "It turns."), unnamed, aye];
      respond(await page.reconnect(), rows);
      Socket.last.deliver(page.error("mine", "lost"));
      expect(page.drawn()).toEqual([...shown(rows), ...failed()]);
    });

    test("is the one of the turn that its error names, whatever was drawn before", async () => {
      const rows = [...LOG, unnamed, row("assistant", "The oars", "mine")];
      const page = await sending(false, rows);
      page.begin(ASK, "lost");
      respond(await page.reconnect(), rows);
      Socket.last.deliver(page.error("mine", "lost"));
      expect(page.drawn()).toEqual([...shown(LOG), ...failed("The oars")]);
    });

    test("is the answered one of the session that a new chat became", async () => {
      const page = await sending(false);
      page.chat().clearMessages();
      page.begin(ASK, "lost", null);
      page.chat().setActiveSession(VOYAGE);
      const rows = [unnamed, row("assistant", "The oars")];
      respond(await page.reconnect(), rows);
      Socket.last.deliver(page.error("mine", "lost"));
      expect(page.drawn()).toEqual(failed("The oars"));
    });

    for (const how of ["error", "start", "report"])
      for (const stored of [[], [unnamed], [unnamed, row("assistant", "The oars")]])
        test(`a queued one is told from an older one in its words, by its ${how} (${stored.length} rows stored)`, async () => {
          const page = await sending(false);
          page.turn(ASK, "older", { answer: "Aye." });
          page.root.stores.followUp.getState().addLocal(VOYAGE, {
            requestId: "queued",
            text: ASK,
            source: "typed",
            queuedAt: Date.now(),
          });
          const above = [row("user", "And the tide?"), row("assistant", "It turns.")];
          const held = shown([...LOG, ...above, unnamed, aye]);
          const rows = [...LOG, ...above, unnamed, aye, ...stored];
          respond(Socket.last, rows, thinking("mine"));
          if (how === "error") Socket.last.deliver(page.error("mine", "queued"));
          else if (how === "start") page.starts("mine", "queued");
          else
            Socket.last.deliver({
              type: "session_queue",
              sessionId: VOYAGE,
              followUps: [],
              started: { id: "q", turnId: "mine", requestId: "queued", text: ASK, queuedAt: 0 },
            });
          const partial = stored[1]?.content ?? "";
          if (how === "error") {
            expect(page.drawn()).toEqual([...held, ...failed(partial)]);
            await page.replays(rows, [...held, ...failed(partial)]);
          } else {
            expect(page.drawn().slice(0, held.length + 1)).toEqual([...held, said(ASK)]);
            expect(page.drawn().filter(([text]) => text === ASK)).toHaveLength(2);
          }
          expect(page.requests().filter((requestId) => requestId === "queued")).toHaveLength(1);
        });

    for (const named of ["with a request", "without a request"])
      test(`stays below one that failed before it, which the host does not have (${named})`, async () => {
        const page = await sending(false, []);
        if (named === "without a request") {
          page.chat().addUserMessage(VOYAGE, "Row!");
          page.chat().startAssistantMessage(VOYAGE);
          page.fail("one");
        } else page.send("Row!", "one");
        if (named === "with a request") Socket.last.deliver(page.error("one", "one"));
        page.begin(ASK, "lost");
        const rows = [unnamed, row("assistant", "The oars")];
        respond(await page.reconnect(), rows);
        const all = [said("Row!"), ["", "No crew"], ...shown(rows)] as Shown[];
        expect(page.drawn()).toEqual(all);
      });

    test("what was drawn when it was sent is forgotten once it is settled", async () => {
      const page = await sending(false);
      const { stores } = page.root;
      page.begin(ASK, "sent");
      page.begin(ASK, "gone");
      stores.followUp.getState().addLocal(VOYAGE, {
        requestId: "queued",
        text: ASK,
        source: "typed",
        queuedAt: 0,
      });
      const known = () =>
        ["sent", "gone", "queued"].filter((requestId) => sentBelow(stores, requestId));
      expect(known()).toEqual(["sent", "gone", "queued"]);
      page.starts("mine", "sent");
      expect(known()).toEqual(["gone", "queued"]);
      page.drafts().refused("gone");
      stores.followUp.getState().dropLocal("queued");
      expect(known()).toEqual([]);
      page.begin(ASK, "last");
      page.root.dispose();
      roots.length = 0;
      expect(sentBelow(stores, "last")).toBeUndefined();
    });
  });

describe("a message sent again in the words of one that failed", () => {
  const unnamed = row("user", ASK);
  /** The first failed, the second went out, and the socket went before its receipt. */
  async function again(incremental: boolean, partial = "", log = LOG) {
    const page = await sending(incremental, log);
    page.turn(ASK, "one", { partial });
    page.send(ASK, "two");
    return page;
  }
  type Page = Awaited<ReturnType<typeof again>>;
  /** The second turn's end, on the page: its error with its request, or a result without one. */
  const ends = {
    error: (page: Page) => Socket.last.deliver(page.error("two", "two")),
    result: () =>
      Socket.last.deliver({
        type: "result",
        sessionId: VOYAGE,
        turnId: "two",
        outcome: "error",
        isError: true,
        durationMs: 1,
        numTurns: 1,
        failure: { errorClass: "overloaded", message: "No wind" },
      }),
    answer: () =>
      Socket.last.deliver({
        type: "result",
        sessionId: VOYAGE,
        turnId: "two",
        outcome: "success",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      }),
  };
  const both = (page: Page) =>
    page.drawn().map(([text, failure]): Shown => [text, failure && "failed"]);
  const lost = (text = ""): Shown[] => [said(ASK), [text, "failed"]];

  for (const log of [LOG, []])
    for (const incremental of log.length ? [true, false] : [false])
      for (const end of ["error", "result"] as const)
        for (const first of ["", "The oars"])
          for (const text of ["", "Heave"])
            for (const name of ["two", undefined])
              for (const early of [true, false]) {
                const how = `${end}, ${first || "no text"} and ${text || "no text"}, ${name ?? "no name"}, ${early ? "stored" : "not stored"} at the return, ${incremental ? "partial" : "whole"}${log.length ? "" : ", new chat"}`;
                test(`keeps its own failure (${how})`, async () => {
                  const page = await again(incremental, first, log);
                  respond(await page.reconnect(), early ? [...log, unnamed] : log, thinking("two"));
                  if (text) page.says("two", text);
                  ends[end](page);
                  Socket.last.deliver({ ...idle, turnId: "two" });
                  const rows = [...log, unnamed, ...(text ? [row("assistant", text, name)] : [])];
                  const all = [...shown(log), ...lost(first), ...lost(text)];
                  for (let n = 0; n < 3; n++) {
                    respond(n ? await page.reconnect() : Socket.last, rows);
                    expect(both(page)).toEqual(all);
                  }
                  expect(page.requests()).toEqual(end === "error" ? ["one", "two"] : ["one"]);
                  // What the host has next goes below, and moves neither.
                  respond(await page.reconnect(), [...rows, ...LATER]);
                  expect(both(page)).toEqual([...all, ...shown(LATER)]);
                  expect(Socket.last.sent.join(), "nothing is sent again").not.toContain("Scylla");
                });
              }

  for (const incremental of [true, false])
    for (const first of ["", "The oars"])
      for (const name of ["two", undefined])
        for (const seen of ["nothing", "its answer", "its message and answer"])
          test(`keeps its answer free of the first one's failure (${first || "no text"}, ${name ?? "no name"}, the page saw ${seen}, ${incremental ? "partial" : "whole"})`, async () => {
            const page = await again(incremental, first);
            const rows = [...LOG, unnamed, row("assistant", "Aye.", name)];
            if (seen !== "nothing") {
              const early = seen === "its answer" ? LOG : [...LOG, unnamed];
              respond(await page.reconnect(), early, thinking("two"));
              page.says("two", "Aye.");
              ends.answer();
              Socket.last.deliver({ ...idle, turnId: "two" });
            }
            const all = [...shown(LOG), ...lost(first), said(ASK), said("Aye.")];
            for (let n = 0; n < 3; n++) {
              respond(await page.reconnect(), rows);
              expect(both(page)).toEqual(all);
              expect(page.requests()).toEqual(["one"]);
            }
            page.starts("two", "two");
            expect(both(page)).toEqual(all);
            expect(page.requests()).toEqual(["one", "two"]);
          });

  // The page has the turn's text before anything says which message it answers.
  for (const first of [true, false])
    for (const kind of ["message", "follow-up"])
      for (const by of ["error", "receipt"])
        for (const held of ["nothing", "its message", "its message and answer"])
          test(`stays above an answer drawn before its ${by} (${kind}, ${first ? "after a failed one" : "alone"}, the host has ${held})`, async () => {
            const page = await sending(false);
            if (first) page.turn(ASK, "one", {});
            if (kind === "message") page.send(ASK, "two");
            else {
              page.root.stores.followUp
                .getState()
                .addLocal(VOYAGE, { requestId: "two", text: ASK, source: "typed", queuedAt: 1 });
              page.begin(ASK, "two");
            }
            respond(await page.reconnect(), LOG, thinking("two"));
            page.says("two", "Heave");
            page.says("two", " ho");
            if (by === "receipt") page.starts("two", "two");
            ends.error(page);
            Socket.last.deliver({ ...idle, turnId: "two" });
            const all = [...shown(LOG), ...(first ? lost() : []), ...lost("Heave ho")];
            expect(both(page)).toEqual(all);
            expect(page.root.stores.chat.getState().buffers[VOYAGE]!.isStreaming).toBe(false);
            const rows = [...LOG];
            if (held !== "nothing") rows.push(unnamed);
            if (held === "its message and answer") rows.push(row("assistant", "Heave ho", "two"));
            for (let n = 0; n < 3; n++) {
              respond(n ? await page.reconnect() : Socket.last, rows);
              expect(both(page)).toEqual(all);
              expect(page.requests()).toEqual(first ? ["one", "two"] : ["two"]);
            }
            expect(Socket.last.sent.join(), "nothing is sent again").not.toContain("Scylla");
          });

  describe("beside an earlier answer without a name", () => {
    const answered = [...LOG, unnamed, row("assistant", "Aye.")];
    for (const end of ["error", "result"] as const)
      for (const text of ["", "Heave"])
        for (const words of [ASK, "Row!"])
          test(`leaves that answer without a failure (${end}, ${text || "no text"}, ${words})`, async () => {
            const page = await sending(false, answered);
            page.send(words, "two");
            respond(await page.reconnect(), answered, thinking("two"));
            if (text) page.says("two", text);
            ends[end](page);
            Socket.last.deliver({ ...idle, turnId: "two" });
            const own = end === "error" ? [said(words)] : [];
            const all = [...shown(answered), ...own, [text, "failed"]] as Shown[];
            expect(both(page)).toEqual(all);
            for (let n = 0; n < 3; n++) {
              respond(await page.reconnect(), answered);
              expect(both(page)).toEqual(all);
            }
            expect(page.requests()).toEqual(end === "error" ? ["two"] : []);
          });
  });

  // The same text twice: the host's words for the first are in its history by then.
  for (const named of [true, false])
    test(`keeps its answer when that repeats what the failed one said (${named ? "named" : "no name"})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "one", { partial: "Heave" });
      respond(await page.reconnect(), [...LOG, unnamed]);
      page.send(ASK, "two");
      respond(await page.reconnect(), [...LOG, unnamed], thinking("two"));
      page.says("two", "Heave");
      ends.answer();
      Socket.last.deliver({ ...idle, turnId: "two" });
      const rows = [...LOG, unnamed, unnamed, row("assistant", "Heave", named ? "two" : undefined)];
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), rows);
        expect(both(page)).toEqual([...shown(LOG), ...lost("Heave"), said(ASK), said("Heave")]);
      }
    });

  // Nothing says whose message it answers, but the host's next one has another turn.
  for (const words of [ASK, "Row!"])
    for (const answer of ["", "Aye."])
      test(`stays below a failure that has no message here (${words}, ${answer || "no answer"})`, async () => {
        const page = await sending(false);
        page.send(ASK, "one");
        respond(await page.reconnect(), LOG, thinking("one"));
        page.says("one", "The oars");
        Socket.last.deliver({ ...page.error("one") }, { ...idle, turnId: "one" });
        page.turn(words, "two", answer ? { answer } : {});
        const rows = [...LOG, row("user", words), ...(answer ? [row("assistant", answer)] : [])];
        const next: Shown[] = [said(words), answer ? said(answer) : ["", "failed"]];
        for (let n = 0; n < 3; n++) {
          respond(await page.reconnect(), rows);
          expect(both(page)).toEqual([...shown(LOG), ["The oars", "failed"], ...next]);
        }
      });

  // Each row of the host's is drawn once, and the failure below the message it is of.
  describe("beside one that was lost", () => {
    const aye = row("assistant", "Aye.");
    const heave: Shown = ["Heave", "failed"];
    const cases: {
      name: string;
      log?: SessionHistoryMessage[];
      run: (page: Page) => Promise<unknown>;
      rows: SessionHistoryMessage[];
      all: Shown[];
      requests: string[];
    }[] = [
      {
        name: "whose message the host has already",
        run: async (page) => {
          page.send(ASK, "one");
          respond(await page.reconnect(), [...LOG, unnamed]);
          page.turn(ASK, "two", { partial: "Heave" });
        },
        rows: [unnamed, unnamed],
        all: [said(ASK), said(ASK), heave],
        requests: ["two"],
      },
      {
        name: "both of whose messages the host has, one already",
        run: async (page) => {
          page.send(ASK, "one");
          page.send(ASK, "other");
          respond(await page.reconnect(), [...LOG, unnamed]);
          page.turn(ASK, "two", {});
        },
        rows: [unnamed, unnamed],
        all: [said(ASK), said(ASK), ["", "failed"]],
        requests: ["two"],
      },
      {
        name: "that failed below its own message",
        log: [],
        run: async (page) => {
          page.send(ASK, "one");
          respond(await page.reconnect(), [], thinking("one"));
          page.says("one", "Heave");
          Socket.last.deliver(page.error("one"), { ...idle, turnId: "one" });
        },
        rows: [unnamed, row("assistant", "Heave")],
        all: [said(ASK), heave],
        requests: [],
      },
      {
        name: "that failed without a word, with more below it",
        run: async (page) => {
          page.send(ASK, "two");
          respond(await page.reconnect(), LOG, thinking("two"));
          ends.result();
          Socket.last.deliver({ ...idle, turnId: "two" });
        },
        rows: [unnamed, ...LATER],
        all: [said(ASK), ["", "failed"], ...shown(LATER)],
        requests: [],
      },
      {
        name: "whose words are others, after the host answered the failed one",
        run: async (page) => {
          page.turn(ASK, "one", {});
          page.send("Row!", "two");
        },
        rows: [unnamed, aye],
        all: [said(ASK), ["Aye.", "failed"]],
        requests: ["one"],
      },
      {
        name: "when another client's failure was drawn before it was sent",
        run: async (page) => {
          page.says("theirs", "Heave");
          Socket.last.deliver(page.error("theirs"), { ...idle, turnId: "theirs" });
          page.send(ASK, "two");
        },
        rows: [unnamed, aye],
        all: [heave, said(ASK), said("Aye.")],
        requests: [],
      },
    ];
    /** The page misses the start of the second turn, which then fails without its request. */
    const unnamedEnd = async (page: Page, held: SessionHistoryMessage[], text = "") => {
      respond(await page.reconnect(), held, thinking("two"));
      if (text) page.says("two", text);
      ends.result();
      Socket.last.deliver({ ...idle, turnId: "two" });
    };
    const refused: Shown = ["", "failed"];
    const unseen: typeof cases = [
      {
        name: "when the later of two in the same words is stored",
        run: async (page) => {
          page.send("Row!", "zero");
          respond(await page.reconnect(), LOG);
          page.turn(ASK, "one", { partial: "Heave" });
          page.send("Row!", "two");
        },
        rows: [row("user", "Row!")],
        all: [said(ASK), heave, said("Row!")],
        requests: ["one"],
      },
      {
        name: "whose failure came before a message sent twice",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, LOG);
          page.turn("Row!", "three", { answer: "Aye." });
          page.send("Row!", "four");
        },
        rows: [row("user", "Row!"), aye, row("user", "Row!")],
        all: [refused, said("Row!"), said("Aye."), said("Row!")],
        requests: ["three"],
      },
      {
        name: "whose text is not the answer that the host has",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, LOG, "Heave");
          page.turn("Row!", "three", {});
          page.send(ASK, "four");
        },
        rows: [unnamed, aye],
        all: [heave, said("Row!"), refused, said(ASK), said("Aye.")],
        requests: ["three"],
      },
      {
        name: "before one that failed, and after it",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, LOG);
          page.turn(ASK, "three", {});
          page.send(ASK, "four");
        },
        rows: [unnamed],
        all: [refused, said(ASK), refused],
        requests: ["three"],
      },
      {
        name: "that said something, below the only message of the chat",
        log: [],
        run: async (page) => {
          page.send(ASK, "one");
          respond(await page.reconnect(), []);
          page.send(ASK, "two");
          await unnamedEnd(page, [], "Heave");
        },
        rows: [unnamed],
        all: [said(ASK), heave],
        requests: [],
      },
      {
        name: "when the host has its message, its text and the next one",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, LOG, "Heave");
          page.turn(ASK, "three", {});
        },
        rows: [unnamed, row("assistant", "Heave"), unnamed],
        all: [said(ASK), heave, said(ASK), refused],
        requests: ["three"],
      },
      {
        name: "when the host has another client's turn in its words",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, LOG);
        },
        rows: theirs(),
        all: [refused, ...shown(theirs())],
        requests: [],
      },
      {
        // Nothing says that this text is of the turn that failed, so it stays as the host has it.
        name: "right below a text that the host had before the failure",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, [...LOG, unnamed, row("assistant", "Heave")]);
        },
        rows: [unnamed, row("assistant", "Heave")],
        all: [said(ASK), said("Heave"), refused],
        requests: [],
      },
      {
        name: "whose failure came before the message that the host has",
        run: async (page) => {
          page.send("Row!", "two");
          await unnamedEnd(page, LOG);
          page.send(ASK, "three");
        },
        rows: [unnamed],
        all: [refused, said(ASK)],
        requests: [],
      },
      {
        // Which of them the host has is open. All four failures stay.
        name: "when others say the same and the host has one of them",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, LOG, "Heave");
          page.turn(ASK, "three", { partial: "Heave" });
          page.turn(ASK, "four", {});
          page.turn(ASK, "five", { partial: "Heave" });
        },
        rows: [unnamed, row("assistant", "Heave")],
        all: [heave, said(ASK), heave, said(ASK), refused, said(ASK), heave],
        requests: ["three", "four", "five"],
      },
      {
        name: "whose text the host has under the name of its turn",
        run: async (page) => {
          page.send(ASK, "two");
          await unnamedEnd(page, [...LOG, unnamed, row("assistant", "Heave", "two")]);
        },
        rows: [unnamed, row("assistant", "Heave", "two")],
        all: [said(ASK), heave],
        requests: [],
      },
      {
        name: "whose failure came before two in the same words, both lost",
        run: async (page) => {
          page.send("Row!", "two");
          await unnamedEnd(page, LOG);
          page.send(ASK, "three");
          respond(await page.reconnect(), [...LOG, unnamed], thinking("three"));
          page.says("three", "Aye.");
          Socket.last.deliver({ ...idle, turnId: "three" });
          page.send(ASK, "four");
          respond(await page.reconnect(), [...LOG, unnamed, aye], thinking("four"));
          Socket.last.deliver(page.error("four", "four"), { ...idle, turnId: "four" });
        },
        rows: [unnamed, aye, unnamed],
        all: [refused, said(ASK), said("Aye."), said(ASK), refused],
        requests: ["four"],
      },
      {
        name: "when the first of a new chat is stored and failed without an answer",
        log: [],
        run: async (page) => {
          page.turn(ASK, "one", {});
          page.send(ASK, "two");
          respond(await page.reconnect(), [unnamed, unnamed], thinking("two"));
          page.says("two", "Heave");
          ends.error(page);
          Socket.last.deliver({ ...idle, turnId: "two" });
        },
        rows: [unnamed, unnamed, row("assistant", "Heave")],
        all: [said(ASK), refused, said(ASK), heave],
        requests: ["one", "two"],
      },
    ];
    for (const { name, log = LOG, run, rows, all, requests } of [...cases, ...unseen])
      test(name, async () => {
        const page = await sending(false, log);
        await run(page);
        for (let n = 0; n < 3; n++) {
          respond(await page.reconnect(), [...log, ...rows]);
          expect(both(page)).toEqual([...shown(log), ...all]);
          expect(page.requests()).toEqual(requests);
        }
      });
  });

  // The page saw the answer come from another turn than the one that failed.
  for (const text of ["", "Heave"])
    for (const name of ["theirs", undefined])
      test(`gives its failure to no answer of another client's (${text || "no text"}, ${name ?? "no name"})`, async () => {
        const page = await sending(false);
        page.says("first", text);
        Socket.last.deliver(page.error("first"), { ...idle, turnId: "first" });
        const asked = row("user", "And the tide?");
        respond(await page.reconnect(), [...LOG, asked], thinking("theirs"));
        page.says("theirs", "It turns.");
        Socket.last.deliver({ ...idle, turnId: "theirs" });
        const rows = [...LOG, asked, row("assistant", "It turns.", name)];
        for (let n = 0; n < 3; n++) {
          respond(await page.reconnect(), rows);
          expect(both(page)).toEqual([
            ...shown(LOG),
            [text, "failed"],
            said("And the tide?"),
            said("It turns."),
          ]);
        }
      });

  for (const answer of ["Aye.", "Heave"])
    test(`keeps its message when the host has another client's in the same words (${answer})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "one", { partial: "Heave" });
      respond(await page.reconnect(), LOG);
      page.says("theirs", answer.slice(0, 2));
      respond(await page.reconnect(), [...LOG, unnamed], thinking("theirs"));
      page.says("theirs", answer.slice(2));
      Socket.last.deliver({ ...idle, turnId: "theirs" });
      const rows = [...LOG, unnamed, row("assistant", answer)];
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), rows);
        expect(both(page)).toEqual([...shown(LOG), ...lost("Heave"), said(ASK), said(answer)]);
        expect(page.requests()).toEqual(["one"]);
      }
    });

  test("keeps its message when the host has its row for another client's by then", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: "Heave" });
    respond(await page.reconnect(), [...LOG, unnamed]);
    page.says("theirs", "Aye.");
    Socket.last.deliver({ ...idle, turnId: "theirs" });
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...LOG, unnamed, row("assistant", "Aye.")]);
      expect(both(page)).toEqual([...shown(LOG), ...lost("Heave"), said(ASK), said("Aye.")]);
      expect(page.requests()).toEqual(["one"]);
    }
  });

  test("keeps its failure on its own message when a later answer is the same", async () => {
    const page = await sending(false);
    page.turn("Row!", "one", {});
    respond(await page.reconnect(), [...LOG, row("user", "Row!")]);
    page.turn(ASK, "two", { answer: "Aye." });
    const rows = [row("user", "Row!"), row("assistant", "Aye."), unnamed, row("assistant", "Aye.")];
    const all = [said("Row!"), ["Aye.", "failed"], said(ASK), said("Aye.")] as Shown[];
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...LOG, ...rows]);
      expect(both(page)).toEqual([...shown(LOG), ...all]);
    }
  });

  test("goes with its message when the host drops that, whatever another client is told", async () => {
    const page = await sending(false);
    respond(await page.reconnect(), [...LOG, unnamed], thinking("two"));
    ends.result();
    Socket.last.deliver({ ...idle, turnId: "two" });
    expect(both(page)).toEqual([...shown(LOG), ...lost()]);
    page.says("other", "Aye.");
    Socket.last.deliver({ ...idle, turnId: "other" });
    const rows = [...LOG, row("user", "Row!"), row("assistant", "Aye.")];
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), rows);
      expect(both(page)).toEqual(shown(rows));
    }
  });

  test("fails the answer at hand when the host names no turn", async () => {
    const page = await sending(false);
    page.send(ASK, "two");
    const { turnId: _name, ...running } = thinking("two");
    const rows = [...LOG, unnamed, row("assistant", "Heave")];
    respond(await page.reconnect(), rows, running);
    Socket.last.deliver({
      type: "result",
      sessionId: VOYAGE,
      outcome: "error",
      isError: true,
      durationMs: 1,
      numTurns: 1,
      failure: { errorClass: "overloaded", message: "No wind" },
    });
    expect(both(page)).toEqual([...shown(LOG), said(ASK), ["Heave", "failed"]]);
  });

  // Where the failed one goes follows from what was drawn when each was sent.
  for (const log of [[], LOG])
    test(`stays above one that failed after it was sent (${log.length} rows above)`, async () => {
      const page = await sending(false, log);
      page.send("Row!", "lost");
      respond(await page.reconnect(), log);
      page.turn(ASK, "refused", {});
      await page.replays([...log, row("user", "Row!")], [...shown(log), said("Row!"), ...failed()]);
    });

  for (const first of [true, false])
    test(`goes ${first ? "above" : "below"} one that was sent ${first ? "after" : "before"} it, with another client's answer here`, async () => {
      const page = await sending(false, []);
      page.says("theirs", "Heave");
      Socket.last.deliver({ ...idle, turnId: "theirs" });
      if (first) page.turn(ASK, "one", {});
      page.send("Row!", "two");
      if (!first) page.turn(ASK, "one", {});
      const all = first ? [...lost(), said("Row!")] : [said("Row!"), ...lost()];
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), [row("user", "Row!")]);
        expect(both(page)).toEqual(all);
      }
    });

  for (const text of ["", "Aye."])
    test(`takes its own of two rows (${text || "no answer"})`, async () => {
      const page = await again(false);
      const rows = [...LOG, unnamed, unnamed, ...(text ? [row("assistant", text)] : [])];
      respond(await page.reconnect(), rows);
      const all = [...shown(LOG), ...lost(), said(ASK), ...(text ? [said(text)] : [])];
      expect(both(page)).toEqual(all);
      await page.replays(rows, page.drawn(), 2);
    });

  test("is kept after it is sent once more, with the failure of each", async () => {
    const page = await again(false);
    respond(await page.reconnect(), [...LOG, unnamed], thinking("two"));
    ends.result();
    Socket.last.deliver({ ...idle, turnId: "two" });
    expect(page.root.connection.drafts.resend("two")).toBe(true);
    page.starts("three", "two");
    respond(Socket.last, [...LOG, unnamed], thinking("three"));
    expect(both(page).slice(0, LOG.length + 4)).toEqual([...shown(LOG), ...lost(), ...lost()]);
  });

  // The page waits for no message of its own, so the host's one is the failed one's.
  for (const partial of ["", "The oars"])
    test(`is not made up when only the first was sent (${partial || "no text"})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "one", { partial });
      const rows = [...LOG, unnamed, ...(partial ? [row("assistant", partial)] : [])];
      respond(await page.reconnect(), rows, thinking("theirs"));
      respond(Socket.last, rows);
      await page.replays(rows, [...shown(LOG), ...failed(partial)]);
      expect(page.requests()).toEqual(["one"]);
    });

  test("leaves the first one's answer to it when the host has that one", async () => {
    const page = await again(false, "The oars");
    const rows = [...LOG, unnamed, row("assistant", "The oars bite.")];
    respond(await page.reconnect(), rows);
    expect(both(page)).toEqual([...shown(LOG), ...lost("The oars bite.")]);
    expect(page.drafts().sends.two?.state).toBe("unconfirmed");
  });

  test("another client's answer in the same words has no failure of this page's", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", {});
    page.says("theirs", "She is near.");
    Socket.last.deliver({ ...idle, turnId: "theirs" });
    const rows = [...LOG, unnamed, row("assistant", "She is near.")];
    await page.replays(rows, [...shown(LOG), ...failed(), ...shown(rows.slice(LOG.length))]);
  });
});

describe("a first message that was refused in a new chat", () => {
  /** The first is refused, the second makes the session, and its turn takes a follow-up. */
  async function started(follow: string[], stored: string, first = ASK) {
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    older = true;
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://ithaca-harbour.example" },
    });
    roots.push(root);
    root.connection.connect();
    const socket = opened(false);
    const chat = root.stores.chat.getState;
    const send = (text: string, requestId: string) => {
      chat().addUserMessage(chat().activeSessionId, text, "typed", undefined, { requestId });
    };
    send(first, "first");
    chat().startAssistantMessage(null, undefined, "first");
    socket.deliver({
      type: "error",
      code: "BACKEND_ERROR",
      message: "No crew",
      turnId: "one",
      requestId: "first",
    });
    send("Row!", "second");
    chat().startAssistantMessage(null, undefined, "second");
    socket.deliver({ ...info, isNew: true, turnId: "two", requestId: "second" });
    if (stored)
      socket.deliver({ type: "text_delta", sessionId: VOYAGE, turnId: "two", text: stored });
    follow.forEach((text, n) => send(text, `follow-${n}`));
    const drawn = () =>
      chat().buffers[VOYAGE]!.messages.map((m): Shown => [m.content, m.failure?.message]);
    const replay = (rows: SessionHistoryMessage[], status: object) => {
      const old = Socket.last;
      old.readyState = 3;
      old.onclose?.({ code: 1006, reason: "" } as CloseEvent);
      root.connection.reconnectNow();
      respond(opened(false), rows, status);
    };
    return { drawn, replay };
  }

  for (const follow of [[], ["Faster!"], ["Row!"], ["Faster!", "Faster!"], [ASK]])
    for (const stored of ["Aye", ""])
      test(`stays first when its successor's turn took ${follow.join(" and ") || "nothing"} (${stored || "no answer yet"})`, async () => {
        const page = await started(follow, stored);
        const rows = [
          row("user", "Row!"),
          ...(stored ? [row("assistant", stored)] : []),
          ...follow.map((text) => row("user", text)),
        ];
        for (let n = 0; n < 2; n++) {
          page.replay(rows, thinking("two"));
          expect(page.drawn().slice(0, 3)).toEqual([...failed(), said("Row!")]);
          if (stored) expect(page.drawn().slice(3)).toEqual(shown(rows.slice(1)));
        }
        const done = [
          row("user", "Row!"),
          row("assistant", "Aye.", "two"),
          ...follow.flatMap((text) => [row("user", text), row("assistant", "Yes.", "two")]),
        ];
        for (let n = 0; n < 2; n++) {
          page.replay(done, idle);
          expect(page.drawn()).toEqual([...failed(), ...shown(done)]);
        }
      });

  for (const stored of ["Aye", ""])
    test(`stays first when its successor has its words and took a follow-up (${stored || "no answer yet"})`, async () => {
      const page = await started(["Faster!"], stored, "Row!");
      const rows = [
        row("user", "Row!"),
        ...(stored ? [row("assistant", stored)] : []),
        row("user", "Faster!"),
      ];
      for (let n = 0; n < 2; n++) {
        page.replay(rows, thinking("two"));
        expect(page.drawn().slice(0, 3)).toEqual([said("Row!"), ["", "No crew"], said("Row!")]);
        if (stored) expect(page.drawn().slice(3)).toEqual(shown(rows.slice(1)));
      }
    });

  for (const status of [thinking("two"), idle])
    test(`stays above the second one while that has no receipt (${status === idle ? "ended" : "runs"})`, async () => {
      const page = await sending(false, []);
      page.turn(ASK, "first", {});
      page.begin("Row!", "second");
      for (let n = 0; n < 2; n++) {
        respond(await page.reconnect(), [row("user", "Row!")], status);
        expect(page.drafts().sends.second?.state).toBe("unconfirmed");
        expect(page.drawn().slice(0, 3)).toEqual([...failed(), said("Row!")]);
      }
    });

  test("stays below an earlier one that has no receipt yet", async () => {
    const page = await sending(false, []);
    page.begin("Row!", "lost");
    respond(await page.reconnect(), []);
    page.turn(ASK, "refused", {});
    await page.replays([row("user", "Row!")], [said("Row!"), ...failed()]);
  });
});

// The host sends a waiting approval again after the history, and only then the status (#1259).
describe("a failed message when the next one waits for an approval", () => {
  const TIDE = "And the tide?";
  type Page = Awaited<ReturnType<typeof sending>>;
  /** The host's own frame for a waiting approval of the turn. */
  const card = (toolUseId: string, turnId = "two") =>
    withTurnScope(
      approvalRequestFrame(
        { toolUseId, toolName: "Bash", input: { command: "row" }, description: "Row" } as never,
        true,
      ),
      { turnId, sessionId: VOYAGE } as never,
    );
  /** The next connection, in the host's order: the history, the cards, the status. */
  async function returns(
    page: Page,
    rows: SessionHistoryMessage[],
    cards: object[],
    turnId = "two",
  ) {
    const next = await page.reconnect();
    const raw = reply(next, rows);
    next.deliver(info);
    for (const data of raw) next.raw(data);
    next.deliver(...cards, thinking(turnId));
  }
  const messages = (page: Page) => page.chat().buffers[VOYAGE]!.messages;
  /** What is drawn, less the rows that have only a card. */
  const words = (page: Page) =>
    messages(page)
      .filter((m) => m.role === "user" || m.content || m.failure || !m.toolCalls.length)
      .map((m): Shown => [m.content, m.failure && "failed"]);
  const pending = (page: Page) =>
    messages(page).flatMap((m) =>
      m.toolCalls.flatMap((t) =>
        t.status === "pending_approval" && !t.readOnly ? [[t.id, m.turnId ?? m.streamTurnId]] : [],
      ),
    );
  const failure = { errorClass: "overloaded", message: "No wind" };
  /** The ends that the host sends: each error names its request, and a result does not. */
  const ends = {
    "an error": { type: "error", code: "BACKEND_ERROR", message: "No wind", requestId: "second" },
    "a backend's error": {
      type: "error",
      code: "agent_error",
      message: "No wind",
      requestId: "second",
    },
    "a refusal": {
      type: "error",
      code: "BACKEND_REQUEST_ERROR",
      message: "No wind",
      failure,
      requestId: "second",
    },
    "a result": {
      type: "result",
      outcome: "error",
      isError: true,
      durationMs: 1,
      numTurns: 1,
      failure,
    },
  };
  const expired = (id: string) => ({
    type: "tool_resolution",
    toolUseId: id,
    outcome: "expired",
    sessionId: VOYAGE,
    turnId: "two",
    reason: "The turn ended.",
    expiryCause: "turn_ended",
  });
  const over = (end: keyof typeof ends, ids: string[]) =>
    Socket.last.deliver(
      ...ids.map(expired),
      { ...ends[end], sessionId: VOYAGE, turnId: "two" },
      { ...idle, turnId: "two" },
    );
  const lost = (text: string, answer = ""): Shown[] => [said(text), [answer, "failed"]];

  for (const second of [TIDE, ASK])
    for (const log of [LOG, []])
      for (const incremental of log.length ? [true, false] : [false])
        for (const end of Object.keys(ends) as (keyof typeof ends)[])
          for (const text of ["", "Heave"])
            for (const name of text ? ["two", undefined] : [undefined])
              for (const ids of [["row"], ["row", "anchor"]]) {
                const how = [
                  second === ASK ? "same words" : "other words",
                  end,
                  text || "no text",
                  name ?? "no name",
                  `${ids.length} waiting`,
                  incremental ? "partial" : "whole",
                  log.length ? "" : "new chat",
                ];
                test(`stays above it, and each is drawn once (${how.filter(Boolean).join(", ")})`, async () => {
                  const page = await sending(incremental, log);
                  page.turn(ASK, "first", {});
                  page.send(second, "second");
                  const asked = [...log, row("user", second)];
                  for (let n = 0; n < 3; n++) {
                    await returns(
                      page,
                      asked,
                      ids.map((id) => card(id)),
                    );
                    expect(words(page)).toEqual([...shown(log), ...lost(ASK), said(second)]);
                    expect(pending(page)).toEqual(ids.map((id) => [id, "two"]));
                    expect(messages(page).at(-1)!.toolCalls).toHaveLength(ids.length);
                  }
                  if (text) page.says("two", text);
                  over(end, ids);
                  const all = [...shown(log), ...lost(ASK), ...lost(second, text)];
                  expect(words(page)).toEqual(all);
                  const rows = [...asked, ...(text ? [row("assistant", text, name)] : [])];
                  for (let n = 0; n < 3; n++) {
                    respond(await page.reconnect(), rows);
                    expect(words(page)).toEqual(all);
                    expect(pending(page)).toEqual([]);
                  }
                  respond(await page.reconnect(), [...rows, ...LATER]);
                  expect(words(page)).toEqual([...all, ...shown(LATER)]);
                  expect(Socket.last.sent.join(), "nothing is sent again").not.toContain(second);
                });
              }

  // The host saved the first one's answer without a name, and the second one's
  // starts alike. Only the first is the whole of what the host has.
  const SAID = "I'll check the tide.";
  const first = [row("user", ASK), row("assistant", SAID)];
  const tried = lost(ASK, SAID);
  for (const incremental of [true, false])
    for (const ids of [[], ["row"]])
      for (const receipt of [true, false])
        for (const stored of [true, false])
          for (const start of ["I'll", SAID, `${SAID} Then`])
            for (const end of Object.keys(ends) as (keyof typeof ends)[]) {
              const how = [
                start === SAID ? "the same so far" : `"${start}" so far`,
                end,
                receipt ? "received" : "no receipt",
                stored ? "its message stored" : "nothing stored",
                `${ids.length} waiting`,
                incremental ? "partial" : "whole",
              ].join(", ");
              test(`keeps its own words when they start as the failed one's (${how})`, async () => {
                const page = await sending(incremental);
                page.turn(ASK, "first", { partial: SAID });
                page.send(ASK, "second");
                const host = [...LOG, ...first, ...(stored ? [row("user", ASK)] : [])];
                const cards = ids.map((id) => card(id));
                if (receipt) page.starts("two", "second");
                else await returns(page, host, cards);
                page.says("two", start);
                // Without a receipt the page draws the message apart, until the host has it.
                const asked = receipt || stored ? [said(ASK)] : [];
                const top = [...shown(LOG), ...tried];
                for (let n = 0; n < 3; n++) {
                  await returns(page, host, cards);
                  expect(words(page), `return ${n + 1}`).toEqual([...top, ...asked, said(start)]);
                  expect(pending(page)).toEqual(ids.map((id) => [id, "two"]));
                }
                page.says("two", " Ask Circe.");
                over(end, ids);
                const whole = `${start} Ask Circe.`;
                const [prompt, answer] = lost(ASK, whole);
                const drawn = end === "a result" ? asked : [prompt!];
                const all = [...top, ...drawn, answer!];
                expect(words(page)).toEqual(all);
                for (let n = 0; n < 3; n++) {
                  respond(await page.reconnect(), host);
                  expect(words(page), `replay ${n + 1}`).toEqual(all);
                }
                // The host can save the second one late, and then has each in full.
                const both = [...LOG, ...first, row("user", ASK), row("assistant", whole)];
                for (const rows of [both, both, [...both, ...LATER]]) {
                  respond(await page.reconnect(), rows);
                  expect(words(page)).toEqual([
                    ...top,
                    ...lost(ASK, whole),
                    ...shown(rows.slice(both.length)),
                  ]);
                }
                expect(Socket.last.sent.join(), "nothing is sent again").not.toContain("Scylla");
              });
            }

  // A result names no request, so the page has the failed answer without its
  // message. The next turn's answer is no reason to drop it.
  for (const incremental of [true, false])
    for (const ids of [[], ["row"]])
      for (const second of [ASK, TIDE])
        for (const answer of [SAID, `${SAID} Ask Circe.`])
          for (const named of [true, false])
            test(`stays without its message beside a next answer that ${answer === SAID ? "is the same" : "starts alike"} (${second === ASK ? "same words" : "other words"}, ${named ? "named" : "no name"}, ${ids.length} waiting, ${incremental ? "partial" : "whole"})`, async () => {
              const page = await sending(incremental);
              page.send(ASK, "second");
              await returns(
                page,
                LOG,
                ids.map((id) => card(id)),
              );
              page.says("two", SAID);
              over("a result", ids);
              const failed: Shown[] = [...shown(LOG), [SAID, "failed"]];
              respond(await page.reconnect(), LOG);
              expect(words(page)).toEqual(failed);
              page.turn(second, "third", { answer });
              const rows = [
                ...LOG,
                row("user", second),
                row("assistant", answer, named ? "third" : undefined),
              ];
              for (let n = 0; n < 3; n++) {
                respond(await page.reconnect(), rows);
                expect(words(page), `replay ${n + 1}`).toEqual([
                  ...failed,
                  said(second),
                  said(answer),
                ]);
              }
            });

  // Each attempt keeps what it said and did, whichever of them the host has.
  const had: Record<string, number[]> = {
    none: [],
    "the first": [0],
    "the last": [2],
    both: [0, 2],
    all: [0, 1, 2],
  };
  const long = `${SAID} ${"oar ".repeat(100)}`;
  for (const log of [LOG, []])
    for (const elided of [false, true])
      for (const [held, which] of Object.entries(had))
        // An answer that did not fail is the host's to keep.
        for (const last of which.includes(2) ? (["answer", "partial"] as const) : ["partial"])
          test(`keeps three attempts that start alike (the host has ${held}, ${elided ? "shortened" : "in full"}, the last ${last === "answer" ? "answered" : "failed"}, ${log.length ? "later" : "new"} chat)`, async () => {
            const page = await sending(false, log);
            const text = elided ? long : SAID;
            const tries = [text, text, `${text} Ask Circe.`];
            page.turn(ASK, "one", { partial: tries[0]! });
            page.turn(ASK, "two", { partial: tries[1]! });
            page.turn(ASK, "three", { [last]: tries[2]! });
            Socket.last.deliver({ ...idle, turnId: "three" });
            const cut = (all: string) =>
              all.length > 200 ? `${all.slice(0, 200)}\n…[${all.length - 200} chars elided]` : all;
            const rows = which.flatMap((n) => [row("user", ASK), row("assistant", cut(tries[n]!))]);
            for (let n = 0; n < 3; n++) {
              respond(await page.reconnect(), [...log, ...rows]);
              expect(
                words(page).map(([said, failed]) => [
                  said.replace(/\n….*/, "").slice(0, 200),
                  failed,
                ]),
                `replay ${n + 1}`,
              ).toEqual([
                ...shown(log),
                ...tries.flatMap((said, n): Shown[] => [
                  [ASK, undefined],
                  [said.slice(0, 200), n === 2 && last === "answer" ? undefined : "failed"],
                ]),
              ]);
            }
          });

  for (const stored of ["a", "b"])
    test(`keeps the tools of two that said the same (the host has ${stored})`, async () => {
      const page = await sending(false);
      for (const id of ["a", "b"]) {
        page.send(ASK, id);
        page.starts(id, id);
        page.says(id, SAID);
        const tool = { sessionId: VOYAGE, turnId: id, toolUseId: id };
        Socket.last.deliver(
          { ...tool, type: "tool_use_start", toolName: "Read" },
          { ...tool, type: "tool_use_complete", input: {} },
          page.error(id, id),
          { ...idle, turnId: id },
        );
      }
      const used = { id: stored, name: "Read", input: {}, status: "complete" };
      const rows = [
        ...LOG,
        row("user", ASK),
        { ...row("assistant", SAID), toolCalls: [used] } as SessionHistoryMessage,
      ];
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), rows);
        expect(words(page)).toEqual([...shown(LOG), ...tried, ...tried]);
        expect(messages(page).flatMap((m) => m.toolCalls.map((t) => t.id))).toEqual(["a", "b"]);
      }
    });

  /** The host's answer of this page's `request`, whose receipt was lost, up to its end. */
  const unnamed = async (
    page: Page,
    host: SessionHistoryMessage[],
    request: string,
    answer: string,
    end: object,
  ) => {
    page.send(ASK, request);
    await returns(page, host, [], request);
    page.says(request, answer);
    Socket.last.deliver(
      { ...end, sessionId: VOYAGE, turnId: request },
      { ...idle, turnId: request },
    );
  };
  const success = { type: "result", outcome: "success" };
  /** Another client's turn: the page never has its message, and the host has `rows` before it. */
  const theirsAfter = async (
    page: Page,
    rows: SessionHistoryMessage[],
    turnId: string,
    text: string,
    end: object,
  ) => {
    respond(await page.reconnect(), [...LOG, ...rows]);
    page.says(turnId, text);
    Socket.last.deliver({ ...end, sessionId: VOYAGE, turnId }, { ...idle, turnId });
  };
  const tide = [row("user", TIDE), row("assistant", "It turns.")];
  const more = `${SAID} Ask Circe.`;
  const answered = [row("user", ASK), row("assistant", more)];
  const sequences: Record<
    string,
    [run: (page: Page) => Promise<void> | void, host: SessionHistoryMessage[], drawn: Shown[]]
  > = {
    "a failed one and an answered one, both without a receipt": [
      async (page) => {
        await unnamed(page, LOG, "one", SAID, ends["a result"]);
        await unnamed(page, LOG, "two", more, success);
      },
      answered,
      [[SAID, "failed"], ...shown(answered)],
    ],
    "a failed one below the answer of another": [
      async (page) => {
        await unnamed(page, LOG, "one", SAID, success);
        respond(await page.reconnect(), [...LOG, ...first]);
        await unnamed(page, [...LOG, ...first], "two", SAID, ends["a result"]);
      },
      first,
      [...shown(first), [SAID, "failed"]],
    ],
    "an answered one that says what the failed one did": [
      async (page) => {
        page.turn(ASK, "one", { partial: SAID });
        await unnamed(page, LOG, "two", SAID, success);
      },
      first,
      [...tried, ...shown(first)],
    ],
    "one that the host had without an answer, and a failed one": [
      async (page) => {
        const asked = [...LOG, row("user", ASK)];
        respond(await page.reconnect(), asked);
        await unnamed(page, asked, "one", SAID, { ...ends["an error"], requestId: "one" });
      },
      [row("user", ASK)],
      [said(ASK), ...tried],
    ],
    "an answered one with its receipt that says what the failed one did": [
      (page) => {
        page.turn(ASK, "one", { partial: SAID });
        page.turn(ASK, "two", { answer: SAID });
        Socket.last.deliver({ ...idle, turnId: "two" });
      },
      first,
      [...tried, ...shown(first)],
    ],
    "an answered one that says what the failed one did, neither with a receipt": [
      async (page) => {
        await unnamed(page, LOG, "one", SAID, { ...ends["an error"], requestId: "one" });
        await unnamed(page, LOG, "two", SAID, success);
      },
      first,
      [...tried, ...shown(first)],
    ],
    "a failed one between two answers that say the same": [
      async (page) => {
        await unnamed(page, LOG, "one", SAID, success);
        respond(await page.reconnect(), [...LOG, ...first]);
        await unnamed(page, [...LOG, ...first], "two", SAID, ends["a result"]);
        await unnamed(page, [...LOG, ...first], "three", SAID, success);
      },
      [...first, ...first],
      [...shown(first), [SAID, "failed"], ...shown(first)],
    ],
    "another client's failed one, whose message comes later": [
      (page) => theirsAfter(page, tide, "theirs", SAID, page.error("theirs")),
      [...tide, ...first],
      [...shown(tide), ...tried],
    ],
    "another client's failed one that starts as the answer above it": [
      (page) => theirsAfter(page, first, "theirs", "I'll", page.error("theirs")),
      [...first, row("user", ASK)],
      [...shown(first), ...lost(ASK, "I'll")],
    ],
    "another client's failed one, the same words answered, and a longer answer": [
      async (page) => {
        const asked = row("user", ASK);
        await theirsAfter(page, [], "one", SAID, page.error("one"));
        await theirsAfter(page, [asked], "two", SAID, success);
        await theirsAfter(page, [asked, ...first], "three", more, success);
      },
      [row("user", ASK), ...first, row("user", TIDE), row("assistant", more)],
      [...tried, ...shown(first), said(TIDE), said(more)],
    ],
  };
  for (const [name, [run, host, drawn]] of Object.entries(sequences))
    test(`keeps both: ${name}`, async () => {
      const page = await sending(false);
      await run(page);
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), [...LOG, ...host]);
        expect(words(page), `replay ${n + 1}`).toEqual([...shown(LOG), ...drawn]);
      }
    });

  test("leaves the host's fuller text to the one that still runs", async () => {
    const page = await sending(false);
    page.turn(ASK, "first", { partial: "I'll" });
    page.send(ASK, "second");
    page.starts("two", "second");
    page.says("two", "I'll check");
    for (let n = 0; n < 3; n++) {
      await returns(page, [...LOG, ...first], []);
      expect(words(page)).toEqual([...shown(LOG), ...lost(ASK, "I'll"), ...shown(first)]);
    }
  });

  test("tells two answers without a message by their tools", async () => {
    const page = await sending(false);
    const used = { id: "b", name: "Read", input: {}, status: "complete" };
    for (const id of ["a", "b"]) {
      respond(await page.reconnect(), LOG);
      const tool = { sessionId: VOYAGE, turnId: id, toolUseId: id };
      page.says(id, SAID);
      Socket.last.deliver(
        { ...tool, type: "tool_use_start", toolName: "Read" },
        { ...tool, type: "tool_use_complete", input: {} },
        id === "a" ? page.error(id) : { ...success, sessionId: VOYAGE, turnId: id },
        { ...idle, turnId: id },
      );
    }
    const rows = [
      row("user", ASK),
      { ...row("assistant", SAID), toolCalls: [used] } as SessionHistoryMessage,
    ];
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...LOG, ...rows]);
      expect(words(page)).toEqual([...shown(LOG), [SAID, "failed"], ...shown(first)]);
      expect(messages(page).flatMap((m) => m.toolCalls.map((t) => t.id))).toEqual(["a", "b"]);
    }
  });

  // Another client's: the page has two answers and not the messages of either.
  for (const ends of ["answers", "fails"])
    test(`keeps its text when the host's answer is another one's that starts alike (it ${ends})`, async () => {
      const page = await sending(false);
      page.says("first", SAID);
      Socket.last.deliver(page.error("first"), { ...idle, turnId: "first" });
      const asked = [...LOG, row("user", ASK)];
      respond(await page.reconnect(), asked, thinking("theirs"));
      const answer = `${SAID} Ask Circe.`;
      page.says("theirs", answer);
      Socket.last.deliver(
        ends === "fails"
          ? page.error("theirs")
          : { type: "result", sessionId: VOYAGE, turnId: "theirs", outcome: "success" },
        { ...idle, turnId: "theirs" },
      );
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), [...asked, row("assistant", answer)]);
        expect(words(page), `replay ${n + 1}`).toEqual([
          ...shown(LOG),
          [SAID, "failed"],
          said(ASK),
          [answer, ends === "fails" ? "failed" : undefined],
        ]);
      }
    });

  // Its words are no reason to draw it otherwise than a message in others.
  for (const ids of [[], ["row"]])
    for (const start of ["I'll", SAID])
      for (const outcome of ["success", "cancelled"])
        test(`is drawn as one in other words when it ends without a failure (${start}, ${outcome}, ${ids.length} waiting)`, async () => {
          const ran = async (second: string) => {
            const page = await sending(false);
            page.turn(ASK, "first", { partial: SAID });
            page.send(second, "second");
            page.starts("two", "second");
            page.says("two", start);
            const host = [...LOG, ...first];
            const seen: Shown[][] = [];
            const see = () =>
              seen.push(words(page).map(([text, failed]) => [text.replace(TIDE, ASK), failed]));
            await returns(
              page,
              host,
              ids.map((id) => card(id)),
            );
            see();
            page.says("two", " Ask Circe.");
            Socket.last.deliver(
              ...ids.map(expired),
              { type: "result", sessionId: VOYAGE, turnId: "two", outcome, isError: false },
              { ...idle, turnId: "two" },
            );
            see();
            const whole = [row("user", second), row("assistant", `${start} Ask Circe.`)];
            for (const rows of [host, host, [...host, ...whole], [...host, ...whole]]) {
              respond(await page.reconnect(), rows);
              see();
            }
            return seen;
          };
          const same = await ran(ASK);
          expect(same).toEqual(await ran(TIDE));
          expect(same[1]).toEqual([
            ...shown(LOG),
            ...tried,
            said(ASK),
            said(`${start} Ask Circe.`),
          ]);
        });

  test("stays above it when the backend's tool prefix arrives within the replay (#1345)", async () => {
    const name = "crew__get_current_location";
    const page = await sending(false, []);
    const { chat, provider } = page.root.stores;
    page.send(ASK, "first");
    page.starts("first", "first");
    const tool = { sessionId: VOYAGE, turnId: "first", toolUseId: "look" };
    Socket.last.deliver(
      { ...tool, type: "tool_use_start", toolName: name },
      { ...tool, type: "tool_use_complete", input: {} },
      page.error("first", "first"),
      { ...idle, turnId: "first" },
    );
    page.send(TIDE, "second");
    const log = [row("user", TIDE)];
    const next = await page.reconnect();
    const raw = reply(next, log);
    next.deliver(info);
    for (const data of raw) next.raw(data);
    chat.setState({ backendIds: { [VOYAGE]: "odyssey" } });
    provider.setState({ backends: { odyssey: { bridgeToolPrefix: "crew__" } } } as never);
    next.deliver(card("row"), thinking("two"));
    const all = [...lost(ASK), said(TIDE)];
    const tools = () =>
      messages(page).flatMap(({ toolCalls }) =>
        toolCalls.map(({ id, bridgeTool }) => [id, bridgeTool]),
      );
    const drawn = () =>
      messages(page)
        .filter((m) => m.role === "user" || m.content || m.failure)
        .map((m): Shown => [m.content, m.failure && "failed"]);
    for (let n = 0; n < 3; n++) {
      expect(drawn()).toEqual(all);
      expect(tools()).toEqual([
        ["look", "get_current_location"],
        ["row", undefined],
      ]);
      await returns(page, log, [card("row")]);
    }
  });

  // The host has no row for the message that waits: only its error says which one it was.
  for (const first of [true, false])
    for (const second of [TIDE, ASK])
      for (const end of ["an error", "a backend's error", "a refusal"] as const)
        for (const text of ["", "Heave"])
          for (const ids of [["row"], ["row", "anchor"]])
            test(`keeps it when the host does not have it (${first ? "below a failed one" : "alone"}, ${second === ASK ? "same words" : "other words"}, ${end}, ${text || "no text"}, ${ids.length} waiting)`, async () => {
              const page = await sending(false);
              if (first) page.turn(ASK, "first", {});
              page.send(second, "second");
              const cards = ids.map((id) => card(id));
              for (let n = 0; n < 2; n++) await returns(page, LOG, cards);
              expect(pending(page)).toEqual(ids.map((id) => [id, "two"]));
              if (text) page.says("two", text);
              over(end, ids);
              const all = [...shown(LOG), ...(first ? lost(ASK) : []), ...lost(second, text)];
              for (let n = 0; n < 3; n++) {
                respond(await page.reconnect(), LOG);
                expect(words(page)).toEqual(all);
                expect(page.requests()).toEqual(first ? ["first", "second"] : ["second"]);
                const drawn = messages(page).flatMap(({ toolCalls }) => toolCalls);
                expect(drawn.map(({ id, readOnly }) => [id, readOnly])).toEqual(
                  ids.map((id) => [id, "ended"]),
                );
              }
              respond(await page.reconnect(), [...LOG, ...LATER]);
              expect(words(page)).toEqual([...all, ...shown(LATER)]);
            });

  test("keeps the failure on an answer that the host has in part", async () => {
    const page = await sending(false);
    page.turn(ASK, "first", {});
    page.send(TIDE, "second");
    const asked = [...LOG, row("user", TIDE)];
    await returns(page, asked, [card("row")]);
    page.says("two", "Heave ho");
    over("an error", ["row"]);
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...asked, row("assistant", "Heave")]);
      expect(words(page)).toEqual([...shown(LOG), ...lost(ASK), ...lost(TIDE, "Heave")]);
    }
  });

  const used = (id: string) => ({ id, name: "Bash", input: {}, status: "complete" });
  // The turn's name, or a tool of it, says that the host's shorter answer is its own.
  for (const [how, answer] of [
    ["name", row("assistant", SAID, "two")],
    ["tool", { ...row("assistant", SAID), toolCalls: [used("row")] } as SessionHistoryMessage],
  ] as const)
    test(`keeps the failure on a part that has the turn's ${how}`, async () => {
      const page = await sending(false);
      page.send(ASK, "second");
      await returns(page, LOG, [card("row")]);
      page.says("two", more);
      over("an error", ["row"]);
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), [...LOG, row("user", ASK), answer]);
        expect(words(page)).toEqual([...shown(LOG), ...tried]);
      }
    });

  // The host's shorter answer can be another turn's that this page never saw,
  // or all that the host has of the failed one. Neither text is lost for it.
  const bare = (text: string) => row("user", text);
  const shorter: Record<
    string,
    [before: SessionHistoryMessage[], sent: string, end: keyof typeof ends, asked: string[]]
  > = {
    "its message not stored": [[], ASK, "an error", [ASK]],
    "its message stored, and another in the same words": [[bare(ASK)], ASK, "a result", [ASK, ASK]],
    "below a message in other words": [[bare(TIDE)], ASK, "a result", [TIDE, TIDE]],
  };
  for (const [name, [before, sent, end, asked]] of Object.entries(shorter))
    for (const incremental of [true, false])
      for (const ids of [[], ["row"]])
        test(`keeps its longer text beside the host's (${name}, ${ids.length} waiting, ${incremental ? "partial" : "whole"})`, async () => {
          const page = await sending(incremental);
          const theirs = sent !== asked[0];
          if (theirs) respond(await page.reconnect(), [...LOG, ...before]);
          page.send(sent, "second");
          await returns(
            page,
            [...LOG, ...before],
            ids.map((id) => card(id)),
          );
          page.says("two", more);
          over(end, ids);
          const host = [...LOG, ...asked.map(bare), row("assistant", SAID)];
          const all = [...shown(host), [more, "failed"]] as Shown[];
          const next = [...host, bare("Which wind?")];
          for (const rows of [host, host, next, [...next, row("assistant", "Boreas.")], host]) {
            respond(await page.reconnect(), rows);
            expect(words(page)).toEqual([...all, ...shown(rows.slice(host.length))]);
            expect(messages(page).flatMap((m) => m.toolCalls.map((t) => t.id))).toEqual(ids);
          }
          // An answer that grows to the failed one's is that one.
          for (let n = 0; n < 2; n++) {
            respond(await page.reconnect(), [...host.slice(0, -1), row("assistant", more)]);
            expect(words(page)).toEqual([...shown(host.slice(0, -1)), [more, "failed"]]);
          }
        });

  for (const ids of [[], ["row"]])
    test(`keeps its text beside a stored answer that says something else (${ids.length} waiting)`, async () => {
      const page = await sending(false);
      page.send(ASK, "second");
      await returns(
        page,
        [...LOG, bare(ASK)],
        ids.map((id) => card(id)),
      );
      page.says("two", SAID);
      over("an error", ids);
      const host = [...LOG, bare(ASK), row("assistant", "She is near.")];
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), host);
        expect(words(page)).toEqual([...shown(host), [SAID, "failed"]]);
      }
    });

  test("keeps the card drawn before the first word of an answer without its message", async () => {
    const page = await sending(false);
    page.send(ASK, "second");
    await returns(page, LOG, [card("row")]);
    page.says("two", SAID);
    over("a result", ["row"]);
    for (const rows of [LOG, LOG, [...LOG, ...tide], LOG]) {
      respond(await page.reconnect(), rows);
      const drawn = messages(page).flatMap(({ toolCalls }) => toolCalls);
      expect(drawn.map(({ id, readOnly }) => [id, readOnly])).toEqual([["row", "ended"]]);
      expect(words(page)).toEqual([
        ...shown(LOG),
        [SAID, "failed"],
        ...shown(rows.slice(LOG.length)),
      ]);
    }
  });

  test("draws one failure for an error without its turn's name and the result with it", async () => {
    const page = await sending(false);
    page.send(ASK, "one");
    page.starts("one", "one");
    Socket.last.deliver(
      { ...ends["an error"], requestId: "one", sessionId: VOYAGE },
      { ...ends["a result"], sessionId: VOYAGE, turnId: "one" },
    );
    expect(words(page)).toEqual([...shown(LOG), ...lost(ASK)]);
  });

  test("keeps an older failure without its message above a turn that this page never saw", async () => {
    const page = await sending(false);
    await theirsAfter(page, [], "theirs", "I'll", ends["a result"]);
    page.turn(TIDE, "one", { answer: "It turns." });
    Socket.last.deliver({ ...idle, turnId: "one" });
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...LOG, ...tide, ...first]);
      expect(words(page)).toEqual([
        ...shown(LOG),
        ["I'll", "failed"],
        ...shown([...tide, ...first]),
      ]);
    }
  });

  test("keeps all that a running answer says below what the host has of it", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: SAID });
    page.send(ASK, "second");
    page.starts("two", "second");
    page.says("two", more);
    for (let n = 0; n < 3; n++) {
      await returns(page, [...LOG, ...first], [card("row")]);
      expect(words(page)).toEqual([...shown(LOG), ...tried, ...shown(answered)]);
    }
  });

  test("gives the host's part of an answer to the one that runs", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: SAID });
    page.send(ASK, "second");
    page.starts("two", "second");
    page.says("two", more);
    for (let n = 0; n < 3; n++) {
      await returns(page, [...LOG, row("user", ASK), row("assistant", "I'll")], [card("row")]);
      expect(words(page)).toEqual([...shown(LOG), ...tried, ...shown(answered)]);
    }
  });

  test("draws a longer answer once when the host has its turn after the shorter one", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: more });
    for (const later of [[], [], answered, answered]) {
      respond(await page.reconnect(), [...LOG, ...first, ...later]);
      expect(words(page)).toEqual([
        ...shown([...LOG, ...first]),
        ...(later.length ? [said(ASK)] : []),
        [more, "failed"],
      ]);
    }
  });

  test.each([ASK, TIDE])(
    "stays below an answer to %p that the host words otherwise",
    async (asks) => {
      const page = await sending(false);
      page.turn(asks, "one", { answer: "It turns, slowly." });
      page.turn(ASK, "two", { partial: SAID });
      const reworded = [row("user", asks), row("assistant", "Slowly.")];
      const after = [row("user", "Which wind?"), row("assistant", "Boreas.")];
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), [...LOG, ...reworded, ...after]);
        expect(words(page)).toEqual([...shown([...LOG, ...reworded]), ...tried, ...shown(after)]);
      }
    },
  );

  test("stays below an answer with a name that the host has in part", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { answer: more });
    page.turn(ASK, "two", { partial: SAID });
    const part = [row("user", ASK, "one"), row("assistant", "I'll", "one")];
    const after = [row("user", "Which wind?"), row("assistant", "Boreas.")];
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...LOG, ...part, ...after]);
      expect(words(page)).toEqual([...shown([...LOG, ...part]), ...tried, ...shown(after)]);
    }
  });

  // The page saw all of an answer that ended well, so a shorter one is not it.
  test("leaves the host's last answer in place when it is shorter than the page's own", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { answer: SAID });
    respond(await page.reconnect(), [...LOG, ...first]);
    page.turn(ASK, "two", { partial: SAID });
    page.turn(ASK, "three", { answer: more });
    Socket.last.deliver({ ...idle, turnId: "three" });
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...LOG, ...first, ...answered, ...first]);
      expect(words(page), `replay ${n + 1}`).toEqual([
        ...shown([...LOG, ...first]),
        ...tried,
        ...shown([...answered, ...first]),
      ]);
    }
  });

  // The live answer is right below another's that the host gave no name, and
  // its message comes with the next history.
  for (const incremental of [true, false])
    for (const ids of [[], ["row"]])
      for (const second of [ASK, TIDE])
        for (const older of ["I'll", SAID])
          for (const answer of [SAID, more])
            for (const named of [true, false])
              test(`keeps an older failure without its message when a live answer is below an unnamed one (${older}, ${answer}, ${second === ASK ? "same" : "other"} words, ${named ? "named" : "no name"}, ${ids.length} waiting, ${incremental ? "partial" : "whole"})`, async () => {
                const page = await sending(incremental);
                await theirsAfter(page, [], "zero", older, ends["a result"]);
                respond(await page.reconnect(), LOG);
                const cards = (turn: string) => ids.map((id) => card(`${id}-${turn}`, turn));
                page.send(TIDE, "one");
                page.starts("one", "one");
                page.says("one", "I'll");
                await returns(page, [...LOG, bare(TIDE)], cards("one"), "one");
                Socket.last.deliver(
                  { ...ends["a result"], sessionId: VOYAGE, turnId: "one" },
                  { ...idle, turnId: "one" },
                );
                page.says("their", more);
                Socket.last.deliver(
                  { ...success, sessionId: VOYAGE, turnId: "their" },
                  { ...idle, turnId: "their" },
                );
                const host = [...LOG, bare(TIDE), bare(TIDE), row("assistant", more)];
                respond(await page.reconnect(), host);
                page.send(second, "three");
                await returns(page, host, cards("three"), "three");
                page.says("three", answer);
                Socket.last.deliver(
                  { ...success, sessionId: VOYAGE, turnId: "three" },
                  { ...idle, turnId: "three" },
                );
                const asked = [bare(second), row("assistant", answer, named ? "three" : undefined)];
                for (let n = 0; n < 3; n++) {
                  respond(await page.reconnect(), [...host, ...asked]);
                  expect(words(page), `replay ${n + 1}`).toEqual([
                    ...shown(LOG),
                    [older, "failed"],
                    ...lost(TIDE, "I'll"),
                    ...shown([...host.slice(LOG.length + 1), ...asked]),
                  ]);
                }
              });

  test("keeps its failure when the host names an answer that had no name", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: SAID });
    for (const name of [undefined, undefined, "one", "one"]) {
      const rows = [...LOG, row("user", ASK, name), row("assistant", SAID, name)];
      respond(await page.reconnect(), rows);
      expect(words(page)).toEqual([...shown(LOG), ...tried]);
    }
  });

  test("keeps its failure when another client's turn fails without a word", async () => {
    const page = await sending(false);
    const asked = [...LOG, bare(ASK)];
    page.says("theirs", "I'll");
    await returns(page, asked, [card("row", "theirs")], "theirs");
    page.says("theirs", SAID.slice("I'll".length));
    Socket.last.deliver(
      { ...ends["a result"], sessionId: VOYAGE, turnId: "theirs" },
      { ...idle, turnId: "theirs" },
    );
    const host = [...asked, row("assistant", SAID)];
    respond(Socket.last, host);
    const failure = { errorClass: "overloaded", message: "No oars" };
    Socket.last.deliver({ ...ends["a result"], failure, sessionId: VOYAGE, turnId: "next" });
    const failures = () => messages(page).flatMap((m) => (m.failure ? [m.failure.message] : []));
    expect(words(page)).toEqual([...shown(LOG), ...tried, ["", "failed"]]);
    expect(failures()).toEqual(["No wind", "No oars"]);
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), host);
      expect(words(page)).toEqual([...shown(LOG), ...tried, ["", "failed"]]);
      expect(failures()).toEqual(["No wind", "No oars"]);
    }
  });

  // A card is drawn at once, so it does not say which message its turn is of.
  for (const text of ["", "Heave"])
    test(`takes no older message in the same words for it (${text || "no text"})`, async () => {
      const page = await sending(false);
      page.send(ASK, "one");
      await returns(page, [...LOG, row("user", ASK)], [card("oar", "one")], "one");
      Socket.last.deliver(
        { ...ends["a result"], sessionId: VOYAGE, turnId: "one" },
        { ...idle, turnId: "one" },
      );
      page.send(ASK, "second");
      await returns(page, [...LOG, row("user", ASK)], [card("row")]);
      if (text) page.says("two", text);
      over("an error", ["row"]);
      for (let n = 0; n < 3; n++) {
        respond(n ? await page.reconnect() : Socket.last, [...LOG, row("user", ASK)]);
        expect(words(page)).toEqual([...shown(LOG), ...lost(ASK), ...lost(ASK, text)]);
        expect(page.requests()).toEqual(["second"]);
      }
    });

  test("keeps both when the older one has not failed", async () => {
    const page = await sending(false);
    page.send(ASK, "one");
    respond(await page.reconnect(), [...LOG, row("user", ASK)]);
    page.send(ASK, "second");
    await returns(page, [...LOG, row("user", ASK)], [card("row")]);
    over("an error", ["row"]);
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...LOG, row("user", ASK)]);
      expect(words(page)).toEqual([...shown(LOG), said(ASK), ...lost(ASK)]);
      expect(page.requests()).toEqual(["second"]);
    }
  });

  for (const second of [TIDE, ASK])
    test(`leaves the approval to answer, and the answer without a failure (${second === ASK ? "same words" : "other words"})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "first", {});
      page.send(second, "second");
      const asked = [...LOG, row("user", second)];
      for (let n = 0; n < 2; n++) await returns(page, asked, [card("row")]);
      const tool = () => messages(page).flatMap(({ toolCalls }) => toolCalls);
      expect(tool()).toMatchObject([
        { id: "row", name: "Bash", input: { command: "row" }, approvalDescription: "Row" },
      ]);
      page.chat().resolveToolApproval(VOYAGE, "row", true);
      expect(pending(page)).toEqual([]);
      Socket.last.deliver({
        type: "tool_result",
        sessionId: VOYAGE,
        turnId: "two",
        toolUseId: "row",
        output: "Rowed",
        isError: false,
      });
      page.says("two", "It turns.");
      Socket.last.deliver(
        { type: "result", sessionId: VOYAGE, turnId: "two", outcome: "success" },
        { ...idle, turnId: "two" },
      );
      const rows = [...asked, row("assistant", "It turns.", "two")];
      const all = [...shown(LOG), ...lost(ASK), said(second), said("It turns.")];
      expect(words(page)).toEqual(all);
      for (let n = 0; n < 2; n++) {
        respond(await page.reconnect(), rows);
        expect(words(page)).toEqual(all);
      }
    });

  // The page draws the failed answer and the host's own below one message, so it
  // can have more rows or fewer above the next turn than the host has.
  describe("over what the host has of its answer", () => {
    const OARS = "The oars are out.";
    const TURNS = "It turns at dusk.";
    const PART = "It tu";
    /** The host's rows of the failed answer, and how they are drawn without and with its name. */
    const answers: Record<string, [host: string[], unnamed: Shown[], named?: Shown[]]> = {
      "none of it": [[], [[OARS, "failed"]]],
      "all of it": [[OARS], [[OARS, "failed"]]],
      "a part of it": [
        ["The oars"],
        [said("The oars"), [OARS, "failed"]],
        [["The oars", "failed"]],
      ],
      "another one": [["We row."], [said("We row."), [OARS, "failed"]], [["We row.", "failed"]]],
      "it in two rows": [
        ["The oars", "are out."],
        [said("The oars"), ["are out.", "failed"]],
      ],
      "another one in two rows": [
        ["We row.", "Hard."],
        [said("We row."), said("Hard."), [OARS, "failed"]],
        [said("We row."), ["Hard.", "failed"]],
      ],
    };
    const turnEnds = ["an error", "a result", "success"] as const;
    const finish = (end: (typeof turnEnds)[number]) =>
      Socket.last.deliver(
        { ...(end === "success" ? success : ends[end]), sessionId: VOYAGE, turnId: "two" },
        { ...idle, turnId: "two" },
      );
    /** How many rows of the next turn the host has while that runs. */
    const stored = { "nothing of it": 0, "its message": 1, "a part of its answer": 2 };
    const each = <T>(from: Record<string, T>) => Object.entries(from);
    for (const [has, [host, unnamed, named = unnamed]] of each(answers))
      for (const name of [false, true])
        for (const before of [0, 1])
          for (const incremental of [true, false])
            for (const [next, count] of each(stored))
              test(`the next turn keeps its message, words and end (the host has ${has}, ${name ? "named" : "no name"}, and ${next}, ${before} replays before it, ${incremental ? "partial" : "whole"})`, async () => {
                const [one, two] = name ? ["one", "two"] : [];
                const base = [
                  ...LOG,
                  row("user", ASK, one),
                  ...host.map((text) => row("assistant", text, one)),
                ];
                const above = [...shown(LOG), said(ASK), ...(name ? named : unnamed)];
                for (const second of [TIDE, ASK])
                  for (const live of ["", "It turns"])
                    for (const receipt of [true, false])
                      for (const end of turnEnds) {
                        // Without a receipt, the message is drawn below the chat, and its answer with
                        // the first word.
                        if (!receipt && !(count && live)) continue;
                        // Another answer to these words can be the one that has said nothing here yet.
                        if (second === ASK && !live && !count && !before && named !== unnamed)
                          if (!name && !has.startsWith("a part")) continue;
                        const variant = JSON.stringify({ second, live, receipt, end });
                        const page = await sending(incremental);
                        page.turn(ASK, "one", { partial: OARS });
                        for (let n = 0; n < before; n++) respond(await page.reconnect(), base);
                        page.send(second, "second");
                        if (receipt) page.starts("two", "second");
                        if (live) page.says("two", live);
                        const asked = row("user", second, two);
                        const part = [asked, row("assistant", PART, two)].slice(0, count);
                        const text = live || (count === 2 ? PART : "");
                        for (let n = 0; n < 2; n++) {
                          await returns(page, [...base, ...part], []);
                          expect(words(page), `${variant}, running ${n + 1}`).toEqual([
                            ...above,
                            said(second),
                            said(text),
                          ]);
                        }
                        page.says("two", TURNS.slice(text.length));
                        finish(end);
                        const ended: Shown[] = [
                          ...above,
                          said(second),
                          [TURNS, end === "success" ? undefined : "failed"],
                        ];
                        expect(words(page), `${variant}, ended`).toEqual(ended);
                        const all = [...base, asked, row("assistant", TURNS, two)];
                        for (let n = 0; n < 3; n++) {
                          respond(await page.reconnect(), all);
                          expect(words(page), `${variant}, replay ${n + 1}`).toEqual(ended);
                        }
                      }
              });

    // Nothing shows whose answer it is. No text and no failure is lost.
    for (const end of ["an error", "a result"] as const)
      test(`draws all when an answer can be of a turn that has said nothing here (${end})`, async () => {
        const page = await sending(false);
        page.turn(ASK, "one", { partial: OARS });
        page.send(ASK, "second");
        page.starts("two", "second");
        const base = [...LOG, row("user", ASK), row("assistant", "We row.")];
        const above: Shown[] = [...shown(LOG), ...lost(ASK, OARS)];
        for (let n = 0; n < 2; n++) {
          await returns(page, base, []);
          expect(words(page)).toEqual([...above, said(ASK), said("We row.")]);
        }
        page.says("two", TURNS);
        finish(end);
        expect(words(page)).toEqual([...above, ...lost(ASK, `We row.${TURNS}`)]);
        for (let n = 0; n < 3; n++) {
          respond(await page.reconnect(), [...base, row("user", ASK), row("assistant", TURNS)]);
          expect(words(page)).toEqual([...above, ...lost(ASK, "We row."), said(ASK), said(TURNS)]);
        }
      });
  });

  // The host gives the answer no name and leaves its tool out, so the drawn row
  // stays, and only that row knows whose it is.
  for (const next of ["next", undefined])
    test(`gives a finished answer no failure of another turn (${next ? "named" : "no name"})`, async () => {
      const page = await sending(false);
      page.send(ASK, "one");
      page.starts("one", "one");
      const tool = { sessionId: VOYAGE, turnId: "one", toolUseId: "row" };
      Socket.last.deliver(
        { ...tool, type: "tool_use_start", toolName: "Read" },
        { ...tool, type: "tool_use_complete", input: {} },
      );
      page.says("one", SAID);
      Socket.last.deliver({ ...success, sessionId: VOYAGE, turnId: "one" });
      respond(await page.reconnect(), [...LOG, ...first]);
      expect(
        messages(page)
          .at(-1)!
          .toolCalls.map(({ id }) => id),
      ).toEqual(["row"]);
      Socket.last.deliver({ ...ends["a result"], sessionId: VOYAGE, turnId: next });
      const above = [...shown(LOG), said(ASK)];
      // Without a name it can only be of the newest answer.
      expect(words(page)).toEqual([
        ...above,
        ...(next ? [said(SAID), ["", "failed"] as Shown] : [[SAID, "failed"] as Shown]),
      ]);
    });

  // Another client's turns: the page has their answers before their messages.
  test("puts what a running answer says on its own row, below an older failure and two more messages", async () => {
    const page = await sending(false);
    page.says("zero", "I'll");
    Socket.last.deliver(page.error("zero"), { ...idle, turnId: "zero" });
    respond(await page.reconnect(), LOG);
    page.says("two", "It tu");
    const asked = [...LOG, row("user", ASK), row("user", TIDE)];
    const above: Shown[] = [...shown(LOG), ["I'll", "failed"], said(ASK), said(TIDE)];
    for (let n = 0; n < 2; n++) {
      await returns(page, asked, [card("row")]);
      expect(words(page)).toEqual([...above, said("It tu")]);
    }
    page.says("two", "rns.");
    expect(words(page)).toEqual([...above, said("It turns.")]);
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...asked, row("assistant", "It turns.")]);
      expect(words(page)).toEqual([...above, said("It turns.")]);
    }
  });

  test("draws a message once above a turn in the words of an older failed one", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: "I'll" });
    page.turn(TIDE, "tide", { answer: "It turns." });
    const held = [
      ...LOG,
      row("user", ASK),
      row("user", TIDE, "tide"),
      row("assistant", "It turns.", "tide"),
    ];
    respond(await page.reconnect(), held);
    page.send(TIDE, "second");
    await returns(page, held, [card("row")]);
    Socket.last.deliver(expired("row"), page.error("two"), { ...idle, turnId: "two" });
    const again = [...held, row("user", TIDE)];
    respond(await page.reconnect(), again);
    page.says("three", "She");
    const asked = [...again, row("user", ASK)];
    const above: Shown[] = [
      ...shown(LOG),
      ...lost(ASK, "I'll"),
      ...shown(asked.slice(LOG.length + 1)),
    ];
    for (let n = 0; n < 2; n++) {
      await returns(page, asked, [], "three");
      expect(words(page)).toEqual([...above, said("She")]);
    }
  });

  test("draws an answer once that the host has in two rows, whatever a replay brought before it", async () => {
    const page = await sending(false);
    page.send(ASK, "one");
    page.starts("one", "one");
    page.says("one", "The oars");
    await returns(page, [...LOG, row("user", ASK)], [card("row", "one")], "one");
    page.says("one", " are out.");
    Socket.last.deliver(page.error("one", "one"), { ...idle, turnId: "one" });
    const host = [
      ...LOG,
      row("user", ASK),
      row("assistant", "The oars"),
      row("assistant", "are out."),
    ];
    const drawn: Shown[] = [...shown(host.slice(0, -1)), ["are out.", "failed"]];
    for (let n = 0; n < 4; n++) {
      respond(await page.reconnect(), host);
      expect(words(page), `replay ${n + 1}`).toEqual(drawn);
    }
  });

  test("draws a running answer once that the host has in two rows, when the same words failed above", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: "The oars are out." });
    page.send(ASK, "second");
    page.starts("two", "second");
    const host = [
      ...LOG,
      row("user", ASK, "one"),
      row("assistant", "The oars", "one"),
      row("user", ASK, "two"),
      row("assistant", "The oars"),
      row("assistant", "are", "two"),
    ];
    const above: Shown[] = [...shown(LOG), said(ASK), ["The oars", "failed"], said(ASK)];
    page.says("two", "The oars are");
    await returns(page, host, [], "two");
    expect(words(page)).toEqual([...above, said("The oars"), said("are")]);
    page.says("two", " out.");
    for (let n = 0; n < 3; n++) {
      await returns(page, host, [], "two");
      const rows = [said("The oars"), said("are out.")];
      expect(words(page), `running ${n + 1}`).toEqual([...above, ...rows]);
    }
  });

  test("keeps a running answer when its message only comes with the one of an answer above it, in the same words", async () => {
    const page = await sending(false);
    page.says("tide", "It");
    await returns(page, LOG, [card("row", "tide")], "tide");
    page.says("tide", " turns.");
    Socket.last.deliver(
      { ...success, sessionId: VOYAGE, turnId: "tide" },
      { ...idle, turnId: "tide" },
    );
    page.turn(ASK, "one", {});
    page.send(TIDE, "second");
    page.says("two", "At");
    const host = [
      ...LOG,
      row("user", TIDE, "tide"),
      row("assistant", "It turns.", "tide"),
      row("user", TIDE, "two"),
    ];
    const above = [...shown(host.slice(0, -1)), ...lost(ASK), said(TIDE)];
    await returns(page, host, [], "two");
    expect(words(page)).toEqual([...above, said("At")]);
    page.says("two", " dusk.");
    for (let n = 0; n < 2; n++) {
      await returns(page, host, [], "two");
      expect(words(page), `running ${n + 1}`).toEqual([...above, said("At dusk.")]);
    }
  });

  test("keeps another client's running answer below its own message, not one sent here in the same words", async () => {
    const page = await sending(false);
    page.send(ASK, "first");
    page.starts("one", "first");
    const once = [...LOG, row("user", ASK)];
    await returns(page, once, [], "one");
    respond(await page.reconnect(), once);
    page.send(ASK, "second");
    Socket.last.deliver(page.error("two"), { ...idle, turnId: "two" });
    page.says("three", "She has");
    const host = [...once, row("user", ASK), row("user", ASK, "three")];
    const above: Shown[] = [...shown(once), ["", "failed"], said(ASK), said(ASK)];
    for (let n = 0; n < 2; n++) {
      await returns(page, host, [card("row", "three")], "three");
      expect(words(page), `running ${n + 1}`).toEqual([...above, said("She has")]);
    }
    page.says("three", " sailed.");
    expect(words(page).at(-1)).toEqual(said("She has sailed."));
  });

  test("keeps the words and the failure in one row when only a card was drawn before the message came", async () => {
    const page = await sending(false);
    const once = [...LOG, row("user", ASK, "zero"), row("assistant", "It turns.", "zero")];
    respond(await page.reconnect(), once);
    page.turn(TIDE, "one", { partial: SAID });
    page.send(ASK, "second");
    await returns(page, once, [card("row")]);
    page.says("two", "She");
    const host = [...once, row("user", ASK)];
    const above = [...shown(once), ...lost(TIDE, SAID), said(ASK)];
    await returns(page, host, []);
    expect(words(page)).toEqual([...above, said("She")]);
    Socket.last.deliver(page.error("two", "second"), { ...idle, turnId: "two" });
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), host);
      expect(words(page), `replay ${n + 1}`).toEqual([...above, ["She", "failed"]]);
    }
  });

  for (const [end, frame] of Object.entries(ends))
    test(`puts a failure on the last words of its turn, below a card from an earlier connection (${end})`, async () => {
      const page = await sending(false);
      page.send(ASK, "second");
      const host = [...LOG, row("user", ASK)];
      await returns(page, host, [card("row")]);
      page.says("two", SAID);
      await returns(page, host, []);
      const drawn: Shown[] = [...shown(host), [SAID, "failed"]];
      Socket.last.deliver(
        { ...frame, sessionId: VOYAGE, turnId: "two" },
        { ...idle, turnId: "two" },
      );
      expect(words(page)).toEqual(drawn);
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), host);
        expect(words(page), `replay ${n + 1}`).toEqual(drawn);
      }
    });

  test("draws an answer once that was drawn with a card before its message came", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: SAID });
    const first = [...LOG, row("user", ASK), row("assistant", "I'll")];
    page.send(ASK, "second");
    await returns(page, first, [card("row")]);
    page.says("two", "It turns.");
    const host = [...first, row("user", ASK), row("assistant", "It turns.")];
    const above: Shown[] = [...shown(first), [SAID, "failed"], said(ASK)];
    for (let n = 0; n < 2; n++) {
      await returns(page, host, [card("row")]);
      expect(words(page), `running ${n + 1}`).toEqual([...above, said("It turns.")]);
    }
  });

  test("keeps a failure without its message above later turns in the same words", async () => {
    const page = await sending(false);
    page.send(ASK, "first");
    page.says("one", SAID);
    Socket.last.deliver(page.error("one"), { ...idle, turnId: "one" });
    respond(await page.reconnect(), LOG);
    const host = [...LOG];
    for (const [id, text] of [
      ["two", "It turns"],
      ["three", "It turns at dusk."],
    ] as const) {
      page.send(ASK, id);
      page.starts(id, id);
      page.says(id, text);
      Socket.last.deliver({ ...success, sessionId: VOYAGE, turnId: id }, { ...idle, turnId: id });
      host.push(row("user", ASK, id), row("assistant", text, id));
    }
    respond(await page.reconnect(), host);
    page.send(ASK, "fourth");
    host.push(row("user", ASK));
    for (let n = 0; n < 2; n++) {
      await returns(page, host, [], "four");
      expect(words(page), `running ${n + 1}`).toEqual([
        ...shown(LOG),
        [SAID, "failed"],
        ...shown(host.slice(LOG.length)),
      ]);
    }
  });

  test("keeps a running turn's words apart from those of one that the host never had", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: SAID });
    page.send(ASK, "second");
    await returns(page, LOG, []);
    page.says("two", "It");
    respond(await page.reconnect(), LOG);
    page.send(ASK, "third");
    const host = [...LOG, row("user", ASK)];
    await returns(page, host, [], "three");
    page.says("three", "She has");
    const failed: Shown = ["She has", "failed"];
    expect(words(page).at(-1)).toEqual(said("She has"));
    Socket.last.deliver(page.error("three", "third"), { ...idle, turnId: "three" });
    expect(words(page).at(-1)).toEqual(failed);
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), host);
      expect(words(page), `replay ${n + 1}`).toEqual([
        ...shown(LOG),
        ...lost(ASK, SAID),
        said(ASK),
        failed,
      ]);
    }
  });

  test("draws two messages, not three, when the second one's answer is what the first one said", async () => {
    const page = await sending(false);
    page.send(ASK, "first");
    page.says("one", "We");
    await returns(page, [...LOG, row("user", ASK)], [], "one");
    page.says("one", " row.");
    Socket.last.deliver(page.error("one", "first"), { ...idle, turnId: "one" });
    page.send(ASK, "second");
    page.starts("two", "second");
    page.says("two", "We");
    const host = [...LOG, row("user", ASK), row("assistant", "We"), row("user", ASK)];
    const above: Shown[] = [...shown(LOG), said(ASK), ["We", "failed"], said(ASK)];
    await returns(page, host, [], "two");
    expect(words(page)).toEqual([...above, said("We")]);
    page.says("two", " row.");
    const all = [...host, row("assistant", "We row.")];
    for (let n = 0; n < 2; n++) {
      await returns(page, all, [], "two");
      expect(words(page), `running ${n + 1}`).toEqual([...above, said("We row.")]);
    }
    Socket.last.deliver(page.error("two", "second"), { ...idle, turnId: "two" });
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), all);
      expect(words(page), `replay ${n + 1}`).toEqual([...above, ["We row.", "failed"]]);
    }
  });

  test("keeps what a third one says that has no receipt, in the words of both before it", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: SAID });
    const host = [...LOG, ...first];
    respond(await page.reconnect(), host);
    page.send(ASK, "two");
    page.says("two", "It turns.");
    Socket.last.deliver({ ...success, sessionId: VOYAGE, turnId: "two" });
    page.send(ASK, "three");
    page.says("three", "She has");
    const both = [...host, row("user", ASK), row("assistant", "It turns.")];
    const above: Shown[] = [...shown(LOG), ...tried, ...shown(both.slice(host.length))];
    for (let n = 0; n < 2; n++) {
      await returns(page, both, [], "three");
      expect(words(page)).toEqual([...above, said("She has")]);
    }
    page.says("three", " six heads.");
    expect(words(page)).toEqual([...above, said("She has six heads.")]);
  });

  test("keeps the running one's message below another client's that comes in between", async () => {
    const page = await sending(false);
    page.turn(ASK, "one", { partial: SAID });
    page.send("Row!", "second");
    page.starts("two", "second");
    const host = [...LOG, ...first, row("user", TIDE)];
    const above: Shown[] = [...shown(LOG), ...tried, said(TIDE), said("Row!")];
    for (const text of ["", "Aye", ", captain."]) {
      if (text) page.says("two", text);
      const before = words(page).at(-1)![0];
      await returns(page, host, []);
      expect(words(page)).toEqual([...above, said(before)]);
    }
  });

  test("takes no older answer to the same words for the running one's", async () => {
    const page = await sending(false);
    page.turn(TIDE, "one", { partial: "The oars are out." });
    const held = [...LOG, row("user", TIDE), row("user", ASK), row("assistant", "Aye.")];
    respond(await page.reconnect(), held);
    page.send(ASK, "second");
    page.starts("two", "second");
    page.says("two", "She has six heads.");
    const host = [...held, row("user", "Row!")];
    for (let n = 0; n < 2; n++) {
      await returns(page, host, []);
      expect(words(page)).toEqual([
        ...shown(LOG),
        ...lost(TIDE, "The oars are out."),
        ...shown(host.slice(LOG.length + 1)),
        said(ASK),
        said("She has six heads."),
      ]);
    }
  });

  for (const whole of [true, false])
    for (const live of ["", "It tu"])
      test(`keeps the running one over a history in chunks (${live || "no text"}, ${whole ? "with" : "without"} its message)`, async () => {
        const page = await sending(false, [...LOG, ...LONG]);
        page.turn(ASK, "one", { partial: "The oars are out." });
        page.send(TIDE, "second");
        page.starts("two", "second");
        if (live) page.says("two", live);
        const host = [...LOG, ...LONG, row("user", ASK), row("assistant", "The oars")];
        const above: Shown[] = [
          ...shown(host).slice(-2),
          ["The oars are out.", "failed"],
          said(TIDE),
        ];
        const part = whole ? [row("user", TIDE)] : [];
        for (let n = 0; n < 2; n++) {
          await returns(page, [...host, ...part], []);
          expect(words(page).slice(-5)).toEqual([...above, said(live)]);
          expect(page.chat().buffers[VOYAGE]!.isStreaming).toBe(true);
        }
        page.says("two", "It turns.".slice(live.length));
        expect(words(page).slice(-5)).toEqual([...above, said("It turns.")]);
        expect(words(page)).toHaveLength(host.length + 3);
      });

  test("draws an older failure once when its message is found between two of the host's", async () => {
    const page = await sending(false);
    const asked = row("user", ASK);
    const held = [...LOG, asked, row("assistant", SAID)];
    const fails = (turnId: string) =>
      Socket.last.deliver({ ...ends["a result"], sessionId: VOYAGE, turnId }, { ...idle, turnId });
    page.send(ASK, "one");
    await returns(page, LOG, [], "one");
    fails("one");
    page.send(ASK, "second");
    page.says("two", "I'll");
    await returns(page, [...LOG, asked], []);
    page.says("two", SAID.slice("I'll".length));
    fails("two");
    page.send(ASK, "three");
    await returns(page, held, [], "three");
    page.says("three", "She has");
    await returns(page, held, [], "three");
    page.says("three", " six heads.");
    const both: Shown[] = [["", "failed"], ...lost(ASK, SAID)];
    const last = [asked, row("assistant", "She has six heads.")];
    await returns(page, [...held, asked], [], "three");
    expect(words(page)).toEqual([...shown(LOG), ...both, ...shown(last)]);
    for (let n = 0; n < 3; n++) {
      respond(await page.reconnect(), [...held, ...last]);
      expect(words(page)).toEqual([...shown(LOG), ...both, ...shown(last)]);
    }
  });

  // The page draws a running answer as one row, and the host can store each of its steps.
  describe("over an answer that the host has in several rows", () => {
    const [ONE, TWO] = ["Keep ", "starboard."];
    const ran = {
      "an error": ends["an error"],
      "a result": ends["a result"],
      success,
    };
    const finish = (end: keyof typeof ran, turnId = "two") =>
      Socket.last.deliver({ ...ran[end], sessionId: VOYAGE, turnId }, { ...idle, turnId });
    const answer = (...texts: string[]) => texts.map((text) => row("assistant", text));
    const mark = (end: keyof typeof ran) => (end === "success" ? undefined : "failed");
    /** The last of the answer's rows has how it ended, and none is there twice. */
    const drawnAs = (texts: string[], end: keyof typeof ran): Shown[] =>
      texts.map((text, i): Shown => [text, i === texts.length - 1 ? mark(end) : undefined]);
    const FAILED: Shown[] = [said("The sail "), ["is ready.", "failed"]];

    for (const second of [TIDE, ASK])
      for (const waits of [true, false])
        for (const named of [true, false])
          for (const folded of [true, false])
            for (const incremental of [true, false])
              for (const end of Object.keys(ran) as (keyof typeof ran)[])
                test(`draws it once, with its end (${second === ASK ? "same words" : "other words"}, ${waits ? "after a card" : "no card"}, the failed one ${named ? "named" : "not named"}, ${folded ? "one row" : "two rows"}, ${incremental ? "partial" : "whole"}, ${end})`, async () => {
                  const page = await sending(incremental);
                  page.send(ASK, "one");
                  page.starts("one", "one");
                  page.says("one", "The sail ");
                  const first = [...LOG, row("user", ASK), ...answer("The sail ")];
                  await returns(page, first, [], "one");
                  page.says("one", "is ready.");
                  Socket.last.deliver(page.error("one", "one"), { ...idle, turnId: "one" });
                  page.send(second, "second");
                  page.starts("two", "second");
                  page.says("two", ONE);
                  const asked = [
                    ...first,
                    row("assistant", "is ready.", named ? "one" : undefined),
                    row("user", second),
                  ];
                  const above = [...shown(LOG), said(ASK), ...FAILED, said(second)];
                  await returns(page, asked, waits ? [card("row")] : []);
                  if (waits) {
                    expect(pending(page)).toEqual([["row", "two"]]);
                    Socket.last.deliver({ ...expired("row"), outcome: "granted" });
                  }
                  expect(pending(page)).toEqual([]);
                  page.says("two", TWO);
                  expect(words(page)).toEqual([...above, said(ONE + TWO)]);
                  const texts = folded ? [ONE + TWO] : [ONE, TWO];
                  const all = [...asked, ...answer(...texts)];
                  for (let n = 0; n < 3; n++) {
                    await returns(page, all, []);
                    expect(words(page), `running ${n + 1}`).toEqual([...above, ...texts.map(said)]);
                    expect(messages(page).at(-1)!.isStreaming).toBe(true);
                  }
                  finish(end);
                  const done = [...above, ...drawnAs(texts, end)];
                  expect(words(page), "ended").toEqual(done);
                  for (let n = 0; n < 3; n++) {
                    respond(await page.reconnect(), all);
                    expect(words(page), `replay ${n + 1}`).toEqual(done);
                  }
                });

    /** The page after a failed message, with the next one running on what it has said. */
    const after = async (incremental: boolean, text: string) => {
      const page = await sending(incremental);
      page.turn(ASK, "one", {});
      page.send(TIDE, "second");
      page.starts("two", "second");
      page.says("two", text);
      const asked = [...LOG, row("user", ASK), row("user", TIDE)];
      const above = [...shown(LOG), ...lost(ASK), said(TIDE)];
      return { page, asked, above };
    };
    for (const incremental of [true, false])
      for (const end of Object.keys(ran) as (keyof typeof ran)[]) {
        const how = `${incremental ? "partial" : "whole"}, ${end}`;
        test(`goes on with it as the host stores each step (${how})`, async () => {
          const { page, asked, above } = await after(incremental, "Heave.");
          const steps = ["Heave.", "Row.", "Rest."];
          for (let n = 1; n <= steps.length; n++) {
            if (n > 1) page.says("two", steps[n - 1]!);
            for (let again = 0; again < 2; again++) {
              await returns(page, [...asked, ...answer(...steps.slice(0, n))], []);
              expect(words(page), `${n} steps`).toEqual([...above, ...steps.slice(0, n).map(said)]);
            }
          }
          page.says("two", " Hard.");
          finish(end);
          const rows = ["Heave.", "Row.", "Rest. Hard."];
          expect(words(page)).toEqual([...above, ...drawnAs(rows, end)]);
          for (let n = 0; n < 3; n++) {
            respond(await page.reconnect(), [...asked, ...answer(...rows)]);
            expect(words(page)).toEqual([...above, ...drawnAs(rows, end)]);
          }
        });

        test(`sets only what is new below the host's steps (${how})`, async () => {
          const { page, asked, above } = await after(incremental, "Heave.Row.");
          page.says("two", " Rest.");
          const host = [...asked, ...answer("Heave.", "Row.")];
          for (let n = 0; n < 2; n++) {
            await returns(page, host, []);
            expect(words(page)).toEqual([...above, said("Heave."), said("Row. Rest.")]);
          }
          page.says("two", " Hard.");
          finish(end);
          expect(words(page)).toEqual([...above, ...drawnAs(["Heave.", "Row. Rest. Hard."], end)]);
          if (end === "success") return;
          for (let n = 0; n < 3; n++) {
            respond(await page.reconnect(), host);
            const rest = drawnAs(["Heave.", "Row.", "Rest. Hard."], end);
            expect(words(page), `replay ${n + 1}`).toEqual([...above, ...rest]);
          }
        });

        test(`keeps the message and words of another turn below what the host has (${how})`, async () => {
          const { page, asked, above } = await after(incremental, "We anchor.");
          const host = [...asked, ...answer("Heave.", "Row.")];
          const rows = [...above, said("Heave."), said("Row."), said(TIDE)];
          for (let n = 0; n < 2; n++) {
            await returns(page, host, []);
            expect(words(page)).toEqual([...rows, said("We anchor.")]);
          }
          finish(end);
          expect(words(page)).toEqual([...rows, ["We anchor.", mark(end)]]);
        });
      }

    test("draws an answer once whose start this page missed", async () => {
      const page = await sending(false);
      const asked = [...LOG, row("user", ASK)];
      page.send(ASK, "one");
      page.starts("one", "one");
      await returns(page, asked, [], "one");
      page.says("one", "are out.");
      Socket.last.deliver(page.error("one", "one"), { ...idle, turnId: "one" });
      const host = [...asked, ...answer("The oars", "are out.")];
      for (let n = 0; n < 4; n++) {
        respond(await page.reconnect(), host);
        expect(words(page), `replay ${n + 1}`).toEqual([
          ...shown(asked),
          said("The oars"),
          ["are out.", "failed"],
        ]);
      }
    });

    test("keeps the end of a failed answer that nothing shows to be the host's", async () => {
      const page = await sending(false);
      page.turn(ASK, "one", { partial: "are out." });
      const host = [...LOG, row("user", ASK), ...answer("The oars", "are out.")];
      for (let n = 0; n < 4; n++) {
        respond(await page.reconnect(), host);
        expect(words(page), `replay ${n + 1}`).toEqual([...shown(host), ["are out.", "failed"]]);
      }
    });

    test("does not draw a message again when the host lacks the answer above it", async () => {
      const page = await sending(false);
      page.turn(ASK, "one", { partial: "The oars are out." });
      const first = [...LOG, row("user", ASK), ...answer("The oars", "are out.")];
      const drawn: Shown[] = [...shown(first.slice(0, -1)), ["are out.", "failed"]];
      respond(await page.reconnect(), first);
      page.turn(ASK, "second", { answer: "Aye." });
      page.send(ASK, "third");
      page.starts("three", "third");
      page.says("three", "Heave.");
      const asked = [...first, row("user", ASK), row("user", ASK)];
      for (let n = 0; n < 3; n++) {
        await returns(page, asked, [], "three");
        expect(words(page)).toEqual([...drawn, said(ASK), said(ASK), said("Heave.")]);
      }
    });

    test("goes on with it below the first steps when an earlier answer starts alike", async () => {
      const page = await sending(false);
      page.turn(ASK, "one", {});
      page.turn(ASK, "two", { answer: "The oars" });
      page.send(ASK, "third");
      page.starts("three", "third");
      page.says("three", "The oars are");
      const before = [
        ...LOG,
        row("user", ASK, "one"),
        row("user", ASK, "two"),
        row("assistant", "The oars", "two"),
        row("user", ASK, "three"),
        row("assistant", "The oars"),
      ];
      const above = [...shown(LOG), ...lost(ASK), said(ASK), said("The oars"), said(ASK)];
      await returns(page, [...before, row("assistant", "are", "three")], [], "three");
      expect(words(page)).toEqual([...above, said("The oars"), said("are")]);
      page.says("three", " out.");
      for (let n = 0; n < 3; n++) {
        await returns(page, [...before, row("assistant", "are", "three")], [], "three");
        expect(words(page)).toEqual([...above, said("The oars"), said("are out.")]);
      }
    });

    test("keeps the host's row and all of a failed answer when another in the same words waits", async () => {
      const page = await sending(false);
      page.begin(ASK, "one");
      page.says("one", "The oars");
      const host = [...LOG, row("user", ASK), ...answer("The oars")];
      await returns(page, host, [], "one");
      page.says("one", " are out.");
      Socket.last.deliver(page.error("one"), { ...idle, turnId: "one" });
      page.begin(ASK, "second");
      page.says("two", "Heave.");
      for (let n = 0; n < 3; n++) {
        await returns(page, host, []);
        expect(words(page)).toEqual([
          ...shown(host),
          ["The oars are out.", "failed"],
          said("Heave."),
        ]);
      }
    });

    for (const steps of [["Heave."], ["Heave.", "Row."]])
      test(`keeps all of a failed answer below ${steps.length} of the host's that can be another's`, async () => {
        const page = await sending(false);
        page.begin(ASK, "one");
        page.says("one", "Heave.Row. Rest.");
        Socket.last.deliver(page.error("one"), { ...idle, turnId: "one" });
        const host = [...LOG, row("user", ASK), ...answer(...steps)];
        for (let n = 0; n < 4; n++) {
          respond(await page.reconnect(), host);
          expect(words(page), `replay ${n + 1}`).toEqual([
            ...shown(host),
            ["Heave.Row. Rest.", "failed"],
          ]);
        }
      });

    for (const text of ["Heave.", "The oars"])
      test(`keeps the next answer (${text}) when two in the same words are above it`, async () => {
        const page = await sending(false);
        page.turn(ASK, "one", { partial: "The oars are out." });
        const held = [...LOG, row("user", ASK), row("user", ASK), ...answer("The", "oars")];
        respond(await page.reconnect(), held);
        const asked = [...held, row("user", ASK)];
        page.says("three", text);
        for (let n = 0; n < 3; n++) {
          await returns(page, asked, [], "three");
          const drawn = words(page);
          expect(drawn.filter(([text]) => text === ASK)).toHaveLength(3);
          expect(drawn).toContainEqual(["The oars are out.", "failed"]);
          expect(drawn.slice(-2)).toEqual([said(ASK), said(text)]);
        }
      });

    // Another message in the same words failed too, and the host has one of them.
    for (const receipt of [true, false])
      test(`keeps the host's row and all of a longer failed answer when two asked the same (${receipt ? "a receipt" : "no receipt"})`, async () => {
        const page = await sending(false);
        if (receipt) page.turn(ASK, "one", { partial: "We row." });
        else {
          page.begin(ASK, "one");
          page.says("one", "We row.");
          Socket.last.deliver(page.error("one"), { ...idle, turnId: "one" });
        }
        page.begin(ASK, "second");
        const asked = [...LOG, row("user", ASK)];
        await returns(page, asked, []);
        page.says("two", "The oars are out.");
        finish("an error");
        const host = [...asked, ...answer("The oars")];
        for (let n = 0; n < 4; n++) {
          respond(await page.reconnect(), host);
          const drawn = words(page).slice(LOG.length);
          const at = drawn.findIndex(([text]) => text === "The oars");
          expect(drawn[at], `replay ${n + 1}`).toEqual(said("The oars"));
          expect(drawn).toContainEqual(["We row.", "failed"]);
          expect(drawn.slice(at + 1)).toContainEqual(["The oars are out.", "failed"]);
        }
      });
  });

  // Until the host has the running turn's message, its words go to the host's last answer.
  describe("whose message comes after its first replay", () => {
    const ROW = "Row!";
    const again = { retryOfTurnId: "two", retrySentAt: 7 };
    const stops = {
      "a result": { ...ends["a result"], ...again },
      "an error": { ...ends["an error"], requestId: undefined },
    };
    const both = ["At ", "dawn."];
    const split = (texts: string[]) => texts.map((text) => row("assistant", text));
    const yes = (is: boolean, text: string) => (is ? [text] : []);
    for (const earlier of [false, true])
      for (const receipt of [false, true])
        for (const approval of [true, false])
          for (const texts of [["With the ", "ebb."], both, ["With the ebb."]])
            for (const held of ["all", "its message", "its first words", "nothing"])
              for (const end of Object.keys(stops) as (keyof typeof stops)[]) {
                const how = [
                  texts.join("|"),
                  `${held} held`,
                  end,
                  ...yes(approval, "an approval"),
                  ...yes(earlier, "an earlier failure"),
                  ...yes(receipt, "a receipt above"),
                ];
                test(`fails below its own message (${how.join(", ")})`, async () => {
                  const log = [...LOG, row("user", ASK), ...split(both)];
                  const page = await sending(false, log);
                  if (earlier) page.turn("Hoist!", "zero", {});
                  page.send(ROW, "first");
                  if (receipt) page.starts("one", "first");
                  page.says("one", "At dawn.");
                  Socket.last.deliver(
                    { ...success, sessionId: VOYAGE, turnId: "one" },
                    { ...idle, turnId: "one" },
                  );
                  page.send(TIDE, "second");
                  page.starts("two", "second");
                  const above = [...log, row("user", ROW), ...split(both)];
                  await returns(page, above, approval ? [card("row")] : []);
                  expect(pending(page).map(([id]) => id)).toEqual(approval ? ["row"] : []);
                  if (approval)
                    Socket.last.deliver({
                      type: "tool_resolution",
                      toolUseId: "row",
                      outcome: "granted",
                      sessionId: VOYAGE,
                      turnId: "two",
                    });
                  page.says("two", texts.join(""));
                  const host = [...above, row("user", TIDE), ...split(texts)];
                  const more = { all: host.length, "its message": 1, "its first words": 2 };
                  const count = held === "nothing" ? 0 : more[held as keyof typeof more];
                  await returns(page, host.slice(0, above.length + count), []);
                  // A replay with all that was drawn leaves no running row.
                  const running = page.chat().buffers[VOYAGE]!.isStreaming;
                  Socket.last.deliver(
                    { ...stops[end], sessionId: VOYAGE, turnId: "two" },
                    { ...idle, turnId: "two" },
                  );
                  const stopped = () =>
                    messages(page).filter((m) => m.failure?.message === "No wind");
                  const place = () => {
                    const rows = messages(page);
                    const at = rows.indexOf(stopped()[0]!);
                    return rows.slice(0, at).findLast((m) => m.role === "user")?.content;
                  };
                  // The connection alone reports an error that has no such row.
                  if (!running && end === "an error") return expect(stopped()).toEqual([]);
                  expect(stopped()).toHaveLength(1);
                  if (count) expect(place()).toBe(TIDE);
                  // Its message is not here yet: the failure is below all that the host has.
                  else {
                    expect(messages(page).at(-1)).toBe(stopped()[0]);
                    expect(stopped()[0]!.fromHistory).toBeUndefined();
                    expect(stopped()[0]!.content).toBe(texts.join(""));
                  }
                  const retry = end === "a result" ? "two" : undefined;
                  for (let n = 0; n < 3; n++) {
                    if (n) expect(stopped()[0]!.retryOfTurnId).toBe(retry);
                    respond(await page.reconnect(), host);
                    const drawn = shown(host);
                    // Without that row the failure can have a line of its own below the answer.
                    const alone = !running && !words(page).at(-1)![0];
                    if (alone) drawn.push(["", "failed"]);
                    else drawn[drawn.length - 1]![1] = "failed";
                    if (earlier) drawn.splice(log.length, 0, said("Hoist!"), ["", "failed"]);
                    expect(words(page), `replay ${n + 1}`).toEqual(drawn);
                    expect(place()).toBe(TIDE);
                    expect(messages(page).filter((m) => m.retryOfTurnId)).toHaveLength(
                      retry ? 1 : 0,
                    );
                  }
                });
              }

    for (const texts of [["With the ", "ebb."], both, ["With the ebb."]])
      for (const waiting of [true, false])
        test(`fails below another client's message (${texts.join("|")}${waiting ? ", an approval" : ""})`, async () => {
          const log = [...LOG, row("user", ROW), ...split(both)];
          const page = await sending(false, log);
          await returns(page, log, waiting ? [card("row")] : []);
          page.says("two", texts.join(""));
          Socket.last.deliver(
            { ...stops["a result"], sessionId: VOYAGE, turnId: "two" },
            { ...idle, turnId: "two" },
          );
          const apart: Shown[] = [...shown(log), [texts.join(""), "failed"]];
          expect(words(page)).toEqual(apart);
          // Without its message the host's last answer is another turn's, also in the same words.
          respond(await page.reconnect(), log);
          expect(words(page)).toEqual(apart);
          const host = [...log, row("user", TIDE), ...split(texts)];
          const drawn = shown(host);
          drawn[drawn.length - 1]![1] = "failed";
          for (let n = 0; n < 3; n++) {
            respond(await page.reconnect(), host);
            expect(words(page), `replay ${n + 1}`).toEqual(drawn);
          }
          // Another answer than the failed one's is not taken for it.
          const other = await sending(false, log);
          await returns(other, log, []);
          other.says("two", "Aye.");
          Socket.last.deliver({ ...stops["a result"], sessionId: VOYAGE, turnId: "two" });
          for (let n = 0; n < 3; n++) {
            respond(await other.reconnect(), host);
            expect(words(other).filter(([text]) => text === "Aye.")).toEqual([["Aye.", "failed"]]);
            expect(words(other).filter(([, failure]) => !failure)).toEqual(shown(host));
          }
        });

    test("is drawn on the one row of another client's answer that says more", async () => {
      const log = [...LOG, row("user", ROW), ...split(both)];
      const page = await sending(false, log);
      await returns(page, log, []);
      page.says("two", "With the ");
      Socket.last.deliver({ ...stops["a result"], sessionId: VOYAGE, turnId: "two" });
      const host = [...log, row("user", TIDE), ...split(["With the ebb."])];
      const drawn = shown(host);
      drawn[drawn.length - 1]![1] = "failed";
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), host);
        expect(words(page), `replay ${n + 1}`).toEqual(drawn);
      }
    });

    const tool = (id: string): SessionHistoryMessage => ({
      ...row("assistant", ""),
      toolCalls: [{ id, name: "Bash", input: { command: id }, output: "ok" }] as never,
    });
    const unlike: Record<string, [said: string, answer: SessionHistoryMessage[]]> = {
      "the same words under another turn's name": [
        "With the ebb.",
        [row("assistant", "With the "), row("assistant", "ebb.", "three")],
      ],
      "no words, as it": ["", [tool("sail"), tool("oars")]],
    };
    for (const [name, [text, answer]] of Object.entries(unlike))
      test(`stays apart from another client's answer with ${name}`, async () => {
        const log = [...LOG, row("user", ROW), ...split(both)];
        const page = await sending(false, log);
        await returns(page, log, []);
        if (text) page.says("two", text);
        Socket.last.deliver({ ...stops["a result"], sessionId: VOYAGE, turnId: "two" });
        for (let n = 0; n < 3; n++) {
          respond(await page.reconnect(), [...log, row("user", TIDE), ...answer]);
          const failures = messages(page).filter((m) => m.failure);
          expect(failures.map((m) => [m.content, m.toolCalls.length])).toEqual([[text, 0]]);
        }
      });

    test("stays when this page sent a message below it", async () => {
      const log = [...LOG, row("user", ROW), ...split(both)];
      const page = await sending(false, log);
      await returns(page, log, []);
      page.says("two", "With the ebb.");
      Socket.last.deliver({ ...stops["a result"], sessionId: VOYAGE, turnId: "two" });
      page.turn(ASK, "third", {});
      const host = [...log, row("user", TIDE), ...split(["With the ", "ebb."])];
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), host);
        expect(words(page)).toContainEqual(["", "failed"]);
        expect(messages(page).filter((m) => m.failure?.message === "No wind")).toHaveLength(1);
      }
    });

    for (const texts of [["With the ", "ebb."], both])
      test(`is drawn once when its message came with the approval (${texts.join("|")})`, async () => {
        const log = [...LOG, row("user", ROW), ...split(both)];
        const page = await sending(false, log);
        page.send(TIDE, "second");
        page.starts("two", "second");
        const host = [...log, row("user", TIDE), ...split(texts)];
        await returns(page, host.slice(0, -texts.length), [card("row")]);
        page.says("two", texts.join(""));
        await returns(page, host, []);
        Socket.last.deliver(
          { ...stops["a result"], sessionId: VOYAGE, turnId: "two" },
          { ...idle, turnId: "two" },
        );
        const drawn = shown(host);
        drawn[drawn.length - 1]![1] = "failed";
        for (let n = 0; n < 3; n++) {
          respond(await page.reconnect(), host);
          expect(words(page), `replay ${n + 1}`).toEqual(drawn);
        }
      });

    test("keeps the failure and the host's row when the two messages are the same words", async () => {
      const log = [...LOG, row("user", ASK), ...split(both)];
      const page = await sending(false, log);
      page.send(ROW, "first");
      page.says("one", "At dawn.");
      Socket.last.deliver(
        { ...success, sessionId: VOYAGE, turnId: "one" },
        { ...idle, turnId: "one" },
      );
      page.send(ROW, "second");
      page.starts("two", "second");
      const above = [...log, row("user", ROW), ...split(both)];
      await returns(page, above, []);
      page.says("two", "With the ebb.");
      await returns(page, above, []);
      Socket.last.deliver({ ...stops["a result"], sessionId: VOYAGE, turnId: "two" });
      for (let n = 0; n < 3; n++) {
        respond(await page.reconnect(), above);
        expect(words(page).slice(0, above.length)).toEqual(shown(above));
        expect(words(page)).toContainEqual(["With the ebb.", "failed"]);
      }
    });
  });

  // Neither replay below lines up with what the page drew, row for row.
  describe("that a replay draws twice, or not at all", () => {
    const ROW = "Row!";
    const steps = ["At ", "dawn."];
    const rows = (texts: string[], turnId?: string) =>
      texts.map((text) => row("assistant", text, turnId));
    const stop = (page: Page, end: keyof typeof ends) =>
      Socket.last.deliver(
        { ...ends[end], sessionId: VOYAGE, turnId: "two" },
        { ...idle, turnId: "two" },
      );
    const asks = (page: Page, text: string) =>
      messages(page).filter((m) => m.role === "user" && m.content === text);
    const stopsWith = ["an error", "a result"] as const;

    for (const end of stopsWith)
      for (const text of ["", "At dawn."])
        for (const held of text ? [0, 1, 2] : [0])
          for (const name of ["two", undefined])
            for (const cards of [[], [card("row")]])
              for (const drops of [1, 2])
                test(`is there once in a chat that was empty (${end}, ${text || "no text"}, ${held} steps held, ${name ?? "no name"}, ${cards.length} cards, ${drops} drops)`, async () => {
                  const page = await sending(false, []);
                  page.send(ROW, "second");
                  page.starts("two", "second");
                  if (text) page.says("two", text);
                  const host = [row("user", ROW, name), ...rows(steps.slice(0, held), name)];
                  for (let n = 0; n < drops; n++) await returns(page, host, cards);
                  const running = page.chat().buffers[VOYAGE]!.isStreaming;
                  stop(page, end);
                  expect(asks(page, ROW)).toHaveLength(1);
                  // The connection alone reports an error of an answer that is all there.
                  const fails = running || end === "a result" ? 1 : 0;
                  for (let n = 0; n < 3; n++) {
                    respond(await page.reconnect(), host);
                    expect(asks(page, ROW), `replay ${n + 1}`).toHaveLength(1);
                    expect(words(page).filter(([, why]) => why)).toHaveLength(fails);
                    expect(words(page)[0]).toEqual(said(ROW));
                  }
                  // The next one goes below it, and changes nothing above.
                  const before = words(page);
                  page.turn(TIDE, "third", { answer: "It turns." });
                  host.push(row("user", TIDE), row("assistant", "It turns."));
                  for (let n = 0; n < 2; n++) {
                    respond(await page.reconnect(), host);
                    expect(words(page)).toEqual([...before, said(TIDE), said("It turns.")]);
                  }
                });

    for (const end of stopsWith)
      for (const same of [false, true])
        for (const parts of [["At dawn."], steps, ["At ", "da", "wn."]])
          for (const partial of ["", "The oars"])
            // Three steps take away what was said before them (#6852).
            for (const when of parts.length > 2 ? ["after"] : ["before", "after"])
              for (const cards of [[], [card("row")]])
                for (const log of [LOG, []])
                  test(`comes back with its failure (${end}, ${same ? "the same words" : "its own words"} below ${parts.length} steps, ${partial || "no text"} said ${when}, ${cards.length} cards, ${log.length} rows)`, async () => {
                    const page = await sending(false, log);
                    page.turn(ROW, "first", { answer: "At dawn." });
                    Socket.last.deliver({ ...idle, turnId: "first" });
                    const text = same ? ROW : TIDE;
                    page.send(text, "second");
                    page.starts("two", "second");
                    if (when === "before" && partial) page.says("two", partial);
                    const above = [...log, row("user", ROW), ...rows(parts)];
                    await returns(page, above, cards);
                    if (when === "after" && partial) page.says("two", partial);
                    stop(page, end);
                    expect(asks(page, text).at(-1)!.requestId).toBe("second");
                    const own: Shown[] = [said(text), [partial, "failed"]];
                    for (let n = 0; n < 3; n++) {
                      respond(await page.reconnect(), above);
                      expect(words(page), `replay ${n + 1}`).toEqual([...shown(above), ...own]);
                    }
                    // The host has its message in the end, and then what it said.
                    const later = [row("user", text), ...(partial ? rows([partial]) : [])];
                    for (const count of [1, later.length])
                      for (let n = 0; n < 2; n++) {
                        respond(await page.reconnect(), [...above, ...later.slice(0, count)]);
                        expect(words(page)).toEqual([...shown(above), ...own]);
                      }
                  });

    for (const end of stopsWith)
      for (const earlier of [0, 1])
        test(`keeps all it said when the host has less (${end} in a new chat, ${earlier} in the same words)`, async () => {
          const page = await sending(false, []);
          const above: SessionHistoryMessage[] = [];
          if (earlier) {
            page.turn(ROW, "first", { answer: "We row." });
            Socket.last.deliver({ ...idle, turnId: "first" });
            above.push(row("user", ROW), row("assistant", "We row."));
          }
          page.send(ROW, "second");
          page.starts("two", "second");
          above.push(row("user", ROW));
          await returns(page, above, []);
          page.says("two", "At dawn.");
          stop(page, end);
          expect(words(page)).toEqual([...shown(above), ["At dawn.", "failed"]]);
          for (let n = 0; n < 3; n++) {
            respond(await page.reconnect(), [...above, row("assistant", "At ")]);
            // Another client's message in these words can have begun its answer so.
            expect(words(page), `replay ${n + 1}`).toEqual([
              ...shown(above),
              said("At "),
              ["At dawn.", "failed"],
            ]);
          }
          for (let n = 0; n < 2; n++) {
            respond(await page.reconnect(), [...above, row("assistant", "At dawn.")]);
            expect(words(page)).toEqual([...shown(above), ["At dawn.", "failed"]]);
          }
        });

    for (const end of stopsWith)
      for (const name of ["one", undefined])
        test(`is there once below an answered one that was drawn twice (${end}, ${name ?? "no name"})`, async () => {
          const page = await sending(false, []);
          page.send(ROW, "first");
          page.starts("one", "first");
          const host = [row("user", ROW, name)];
          // The host names the turn that runs: the second one is not sent yet.
          await returns(page, host, [], "one");
          page.says("one", "We row.");
          Socket.last.deliver({ ...idle, turnId: "one" });
          // The host's copy and the page's own are both there (#6836).
          expect(asks(page, ROW)).toHaveLength(2);
          host.push(row("assistant", "We row.", name));
          page.send(ROW, "second");
          page.starts("two", "second");
          host.push(row("user", ROW), row("assistant", "At "));
          await returns(page, host, []);
          page.says("two", "dawn.");
          stop(page, end);
          for (let n = 0; n < 3; n++) {
            expect(asks(page, ROW), `after ${n} replays`).toHaveLength(2);
            expect(words(page).filter(([, why]) => why)).toHaveLength(1);
            respond(await page.reconnect(), host);
          }
        });

    const tide = { id: "tide", name: "tide.png", previewUrl: "blob:tide" };
    for (const end of stopsWith)
      for (const pictures of [1, 0, 2])
        test(`keeps its picture beside a host's copy with ${pictures} (${end})`, async () => {
          const revoke = spyOn(URL, "revokeObjectURL");
          try {
            const page = await sending(false, []);
            page.send(ROW, "second", [tide] as never);
            page.starts("two", "second");
            const host = [{ ...row("user", ROW), attachmentCount: pictures }];
            await returns(page, host, []);
            stop(page, end);
            for (let n = 0; n < 3; n++) {
              const drawn = asks(page, ROW);
              // With another number of pictures it can be another client's.
              expect(drawn, `after ${n} replays`).toHaveLength(pictures === 1 ? 1 : 2);
              expect(drawn.at(-1)!.attachments?.[0]?.previewUrl).toBe("blob:tide");
              respond(await page.reconnect(), host);
            }
            expect(revoke).not.toHaveBeenCalled();
          } finally {
            revoke.mockRestore();
          }
        });

    test("comes back when a replay left no row that runs", async () => {
      const page = await sending(false);
      page.turn(ROW, "first", { answer: "At dawn." });
      Socket.last.deliver({ ...idle, turnId: "first" });
      page.send(TIDE, "second");
      page.starts("two", "second");
      const above = [...LOG, row("user", ROW), ...rows(["At ", "da", "wn."])];
      respond(await page.reconnect(), above);
      expect(words(page)).toEqual(shown(above));
      Socket.last.deliver({ ...ends["an error"], sessionId: VOYAGE, turnId: "another" });
      expect(words(page)).toEqual(shown(above));
      Socket.last.deliver({ ...ends["an error"], sessionId: VOYAGE, turnId: "two" });
      expect(words(page)).toEqual([...shown(above), ...lost(TIDE)]);
    });

    test("comes back with its picture", async () => {
      const revoke = spyOn(URL, "revokeObjectURL");
      try {
        const page = await sending(false);
        page.turn(ROW, "first", { answer: "At dawn." });
        page.send(TIDE, "second", [
          { id: "tide", name: "tide.png", previewUrl: "blob:tide" },
        ] as never);
        page.starts("two", "second");
        const above = [...LOG, row("user", ROW), ...rows(steps)];
        await returns(page, above, []);
        expect(asks(page, TIDE)).toEqual([]);
        stop(page, "a result");
        expect(asks(page, TIDE)[0]!.attachments![0]!.previewUrl).toBe("blob:tide");
        respond(await page.reconnect(), above);
        expect(revoke).not.toHaveBeenCalled();
      } finally {
        revoke.mockRestore();
      }
    });

    for (const end of stopsWith)
      test(`fails once when the host names only the end of its answer (${end})`, async () => {
        const page = await sending(false, []);
        const texts = ["At dawn. ", "Heave. ", "Ho."];
        const used = ["look", "listen"].map((id) => ({
          id,
          name: "Read",
          input: {},
          output: "",
        }));
        page.send(ROW, "second");
        page.starts("two", "second");
        for (const [i, { id }] of used.entries()) {
          const tool = { sessionId: VOYAGE, turnId: "two", toolUseId: id };
          page.says("two", texts[i]!);
          Socket.last.deliver(
            { ...tool, type: "tool_use_start", toolName: "Read" },
            { ...tool, type: "tool_use_complete", input: {} },
            { ...tool, type: "tool_result", output: "", isError: false },
          );
        }
        const host = [
          row("user", ROW),
          ...texts.map((text, i) => ({
            ...row("assistant", text, i === 2 ? "two" : undefined),
            toolCalls: used.slice(i, i + 1),
          })),
        ] as SessionHistoryMessage[];
        await returns(page, host.slice(0, -1), []);
        page.says("two", texts[2]!);
        stop(page, end);
        const drawn = shown(host);
        drawn[drawn.length - 1]![1] = "failed";
        for (let n = 0; n < 3; n++) {
          respond(await page.reconnect(), host);
          expect(words(page), `replay ${n + 1}`).toEqual(drawn);
        }
      });
  });

  // An approval says no more about the messages than the status that follows it.
  const waits: Record<string, (page: Page) => void> = {
    "only a failed one": (page) => page.turn(ASK, "first", {}),
    "a failed one and one that is lost": (page) => {
      page.turn(ASK, "first", {});
      page.send(TIDE, "second");
    },
    "a failed one, and the same again, lost": (page) => {
      page.turn(ASK, "first", {});
      page.send(ASK, "second");
    },
    "a failed one with its text, and one that is lost": (page) => {
      page.turn(ASK, "first", { partial: "The oars" });
      page.send(TIDE, "second");
    },
    "one that is lost, and a failed one": (page) => {
      page.begin(TIDE, "second");
      page.turn(ASK, "first", {});
    },
    "none that failed": (page) => page.send(TIDE, "second"),
  };
  const held: Record<string, SessionHistoryMessage[]> = {
    nothing: [],
    "the failed one": [row("user", ASK)],
    "the lost one": [row("user", TIDE)],
    both: [row("user", ASK), row("user", TIDE)],
    "both, in the same words": [row("user", ASK), row("user", ASK)],
    "another client's": theirs(),
  };
  for (const [name, send] of Object.entries(waits))
    for (const [what, more] of Object.entries(held))
      test(`draws what the status alone does (${name}; the host has ${what})`, async () => {
        const ran = async (cards: object[]) => {
          const page = await sending(false);
          send(page);
          const seen: Shown[][] = [];
          for (let n = 0; n < 3; n++) {
            await returns(page, [...LOG, ...more], cards);
            seen.push(words(page));
          }
          respond(await page.reconnect(), [...LOG, ...more]);
          return [...seen, words(page)];
        };
        const [asked, alone] = [await ran([card("row")]), await ran([])];
        // The page saw that turn wait, so the message it could be of stays when it ends unseen.
        if (name === "a failed one, and the same again, lost" && what === "the failed one")
          alone[3] = [...shown(LOG), ...lost(ASK), said(ASK)];
        expect(asked).toEqual(alone);
      });

  const LAND = "Where do we land?";
  const CHOICE = "Ithaca or Pylos?";
  const QUESTIONS = [
    {
      question: "Which harbour first?",
      header: "Harbour",
      multiSelect: false,
      options: [
        { label: "Ithaca", description: "Home" },
        { label: "Pylos", description: "Nestor's court" },
      ],
    },
  ];
  const ASK_TOOL = "mcp__brain-ui__ask_user";
  const DEFERRED = JSON.stringify(ASK_DEFERRED_PAYLOAD);
  /** The host's frame for a question whose turn ended, and that still takes an answer. */
  const question = (turnId = "zero") => ({
    type: "ask_user_request",
    requestId: "harbour",
    questions: QUESTIONS,
    sessionId: VOYAGE,
    turnId,
    awaiting: true,
  });
  /** What the host sends between the questions and the status: it does not say what runs. */
  const queue = { type: "session_queue", sessionId: VOYAGE, followUps: [] };
  const landed: SessionHistoryMessage[] = [
    row("user", LAND, "zero"),
    {
      ...row("assistant", CHOICE, "zero"),
      parts: [
        { kind: "text", text: CHOICE },
        { kind: "tool", toolIndex: 0 },
      ],
      toolCalls: [
        { id: "harbour", name: ASK_TOOL, input: { questions: QUESTIONS }, output: DEFERRED },
      ] as never,
    },
  ];
  const questions = (page: Page) => messages(page).flatMap((m) => m.askUserExchanges ?? []);
  const calls = (page: Page) => messages(page).flatMap((m) => m.toolCalls.map(({ id }) => id));
  const succeeds = (turnId: string) =>
    Socket.last.deliver(
      { type: "result", sessionId: VOYAGE, turnId, outcome: "success" },
      { ...idle, turnId },
    );
  const runs = (turnId: string, id: string, name: string, input: object) => [
    { type: "tool_use_start", sessionId: VOYAGE, turnId, toolUseId: id, toolName: name },
    { type: "tool_use_complete", sessionId: VOYAGE, turnId, toolUseId: id, toolName: name, input },
  ];
  const gave = (turnId: string, id: string, output = "ok") => ({
    type: "tool_result",
    sessionId: VOYAGE,
    turnId,
    toolUseId: id,
    output,
    isError: false,
  });
  /** A page that saw a turn ask its question, and end without the answer. */
  async function asking(incremental = false) {
    const page = await sending(incremental);
    page.send(LAND, "zero");
    page.starts("zero", "zero");
    page.says("zero", CHOICE);
    const { awaiting: _later, ...open } = question();
    Socket.last.deliver(
      ...runs("zero", "harbour", ASK_TOOL, { questions: QUESTIONS }),
      open,
      gave("zero", "harbour", DEFERRED),
    );
    succeeds("zero");
    return page;
  }
  /** The host's history in these frames, and the socket that gets them. */
  async function inChunks(page: Page, parts: SessionHistoryMessage[][]) {
    const next = await page.reconnect();
    const frames = parts.map((part, n) => ({
      ...JSON.parse(reply(next, part)[0]!),
      ...(n ? { append: true } : {}),
    }));
    next.deliver(info);
    return { next, frames };
  }
  /** Every way to send `rows` in two frames, or in one. */
  const splits = (rows: SessionHistoryMessage[]) =>
    rows.map((_, n) => (n ? [rows.slice(0, n), rows.slice(n)] : [rows]));
  /** Each row, call and question is there once. */
  const expectOnce = (page: Page, when: string) => {
    const ids = messages(page).map((m) => m.id);
    expect(new Set(ids).size, `one of each row, ${when}`).toBe(ids.length);
    expect(calls(page), `one of each call, ${when}`).toEqual([...new Set(calls(page))]);
    const asked = questions(page).map((e) => e.requestId);
    expect(asked, `one of each question, ${when}`).toEqual([...new Set(asked)]);
  };

  // The host sends an open question of an ended turn before it names the running one.
  for (const [name, send] of Object.entries(waits))
    for (const [what, more] of Object.entries(held))
      for (const times of [1, 2])
        test(`draws what the status alone does after a question of an ended turn (${name}; the host has ${what}; sent ${times}x)`, async () => {
          const ran = async (cards: object[]) => {
            const page = await sending(false);
            send(page);
            const seen: Shown[][] = [];
            for (let n = 0; n < 3; n++) {
              await returns(page, [...LOG, ...more], cards);
              seen.push(words(page));
              expect(questions(page).map((e) => [e.requestId, e.turnId, e.awaiting])).toEqual(
                cards.length ? [["harbour", "t2", true]] : [],
              );
            }
            respond(await page.reconnect(), [...LOG, ...more]);
            return [...seen, words(page)];
          };
          const asks = [...Array.from({ length: times }, () => question("t2")), queue];
          expect(await ran(asks)).toEqual(await ran([]));
        });

  for (const incremental of [true, false])
    for (const partial of ["", "The oars"])
      for (const times of [1, 2])
        test(`is not the running one in the same words when a question comes first (${partial || "no text"}, sent ${times}x, ${incremental ? "partial" : "whole"})`, async () => {
          const page = await asking(incremental);
          const draft = draftOwner(questions(page)[0]!);
          page.turn(ASK, "first", { partial });
          const top = [...shown([...LOG, ...landed]), ...lost(ASK, partial)];
          expect(words(page)).toEqual(top);
          // Another client sends the same words, and that turn runs.
          const host = [...LOG, ...landed, row("user", ASK)];
          for (let n = 0; n < 3; n++) {
            await returns(page, host, [...Array.from({ length: times }, () => question()), queue]);
            expect(words(page), `return ${n + 1}`).toEqual([...top, said(ASK)]);
            expectOnce(page, `return ${n + 1}`);
            const [card] = questions(page);
            expect(card).toMatchObject({ requestId: "harbour", turnId: "zero", awaiting: true });
            expect(draftOwner(card!), "the same draft").toBe(draft);
          }
          page.says("two", "We row.");
          succeeds("two");
          const all = [...top, said(ASK), said("We row.")];
          expect(words(page)).toEqual(all);
          for (let n = 0; n < 3; n++) {
            respond(await page.reconnect(), [...host, row("assistant", "We row.", "two")]);
            expect(words(page), `replay ${n + 1}`).toEqual(all);
            expectOnce(page, `replay ${n + 1}`);
          }
        });

  test("shows the question once the running turn writes, before any status", async () => {
    const page = await asking();
    page.turn(ASK, "first", {});
    const host = [...LOG, ...landed, row("user", ASK)];
    const { next, frames } = await inChunks(page, [host]);
    next.deliver(...frames, question());
    page.says("two", "We row.");
    next.deliver(thinking("two"));
    expect(words(page)).toEqual([
      ...shown([...LOG, ...landed]),
      ...lost(ASK),
      said(ASK),
      said("We row."),
    ]);
    expect(questions(page).map((e) => [e.turnId, e.awaiting])).toEqual([["zero", true]]);
  });

  // The status can fail to come: the host gives the read up, or the connection is lost.
  const broken = { type: "error", code: "SESSION_LOAD_ERROR", message: "Fog", sessionId: VOYAGE };
  for (const [how, more] of Object.entries({
    "the host gives up": [broken],
    "the host gives up, and a turn runs": [broken, thinking("two")],
    "the connection is lost": [],
  }))
    test(`draws a question once when no status follows it (${how})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "first", { partial: "The oars" });
      const all = [...shown(LOG), ...lost(ASK, "The oars")];
      const asked = () => questions(page).map((e) => [e.requestId, e.turnId, e.awaiting]);
      const { next, frames } = await inChunks(page, [LOG]);
      next.deliver(...frames, question("t2"), queue, ...more);
      if (more.length) {
        expect(asked()).toEqual([["harbour", "t2", true]]);
        expect(words(page)).toEqual(all);
      }
      for (let n = 0; n < 2; n++) {
        await returns(page, LOG, [question("t2"), queue]);
        expect(asked(), `return ${n + 1}`).toEqual([["harbour", "t2", true]]);
        expect(words(page), `return ${n + 1}`).toEqual(all);
        expectOnce(page, `return ${n + 1}`);
      }
    });

  // The page draws the running turn's approval apart from what the turn says next.
  const ROWING = {
    ...row("assistant", ""),
    toolCalls: [{ id: "row", name: "Bash", input: { command: "row" }, output: "ok" }] as never,
  };
  const rowed = [...LOG, row("user", TIDE), ROWING, row("assistant", "Heave ")];
  for (const [n, parts] of splits(rowed).entries())
    test(`stays above a reply that history joins to its approval (first frame: ${n || "all"})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "first", {});
      // The connection is lost before the receipt of the next one.
      page.send(TIDE, "second");
      await returns(page, [...LOG, row("user", TIDE)], [card("row")]);
      expect(pending(page)).toEqual([["row", "two"]]);
      Socket.last.deliver(gave("two", "row"));
      page.says("two", "Heave ");
      const top = [...shown(LOG), ...lost(ASK), said(TIDE)];
      for (let again = 0; again < 3; again++) {
        const { next, frames } = await inChunks(page, parts);
        next.deliver(...frames, thinking("two"));
        expect(words(page), `return ${again + 1}`).toEqual([...top, said("Heave ")]);
        expect(calls(page)).toEqual(["row"]);
        expectOnce(page, `return ${again + 1}`);
      }
      page.says("two", "ho.");
      succeeds("two");
      const all = [...top, said("Heave ho.")];
      expect(words(page)).toEqual(all);
      const host = [...rowed.slice(0, -1), row("assistant", "Heave ho.", "two")];
      for (let again = 0; again < 3; again++) {
        respond(await page.reconnect(), host);
        expect(words(page), `replay ${again + 1}`).toEqual(all);
        expectOnce(page, `replay ${again + 1}`);
      }
    });

  // The page missed the end of a turn, and gets the next one's words before the history.
  const OARS = "Are the oars out?";
  const ended = [
    ...LOG,
    row("user", TIDE),
    row("assistant", "Heave ho.", "two"),
    row("user", OARS),
  ];
  for (const [n, parts] of splits(ended).entries())
    test(`stays above a reply that history parts from the next one (first frame: ${n || "all"})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "first", {});
      page.send(TIDE, "second");
      page.starts("two", "second");
      page.says("two", "Heave ");
      const { next, frames } = await inChunks(page, parts);
      page.says("three", "Row");
      next.deliver(...frames, thinking("three"));
      const top = [...shown(LOG), ...lost(ASK), said(TIDE), said("Heave ho."), said(OARS)];
      expect(words(page)).toEqual([...top, said("Row")]);
      expectOnce(page, "after the return");
      page.says("three", " on.");
      succeeds("three");
      const all = [...top, said("Row on.")];
      expect(words(page)).toEqual(all);
      for (let again = 0; again < 3; again++) {
        respond(await page.reconnect(), [...ended, row("assistant", "Row on.", "three")]);
        expect(words(page), `replay ${again + 1}`).toEqual(all);
      }
    });

  // The answered question stands for its turn, whose end the page missed.
  const chosen = JSON.stringify({ answers: { "Which harbour first?": "Ithaca" } });
  const landing: SessionHistoryMessage[] = [
    ...LOG,
    row("user", TIDE),
    {
      ...row("assistant", "Ithaca it is.", "two"),
      parts: [
        { kind: "tool", toolIndex: 0 },
        { kind: "text", text: "Ithaca it is." },
      ],
      toolCalls: [
        { id: "harbour", name: ASK_TOOL, input: { questions: QUESTIONS }, output: chosen },
      ] as never,
    },
    row("user", OARS),
  ];
  for (const [n, parts] of splits(landing).entries())
    test(`stays above an answered question and the next turn's words (first frame: ${n || "all"})`, async () => {
      const page = await sending(false);
      page.turn(ASK, "first", {});
      page.send(TIDE, "second");
      const { awaiting: _later, ...open } = question("two");
      await returns(page, landing.slice(0, LOG.length + 1), [open]);
      Socket.last.deliver(gave("two", "harbour", chosen));
      const { next, frames } = await inChunks(page, parts);
      page.says("three", "Row");
      next.deliver(...frames, thinking("three"));
      const top = [...shown(LOG), ...lost(ASK), said(TIDE), said("Ithaca it is."), said(OARS)];
      const answers = () => questions(page).map((e) => [e.requestId, e.answers]);
      const answered = [["harbour", { "Which harbour first?": "Ithaca" }]];
      expect(words(page)).toEqual([...top, said("Row")]);
      expect(answers()).toEqual(answered);
      page.says("three", " on.");
      succeeds("three");
      for (let again = 0; again < 3; again++) {
        respond(await page.reconnect(), [...landing, row("assistant", "Row on.", "three")]);
        expect(words(page), `replay ${again + 1}`).toEqual([...top, said("Row on.")]);
        expect(answers(), `replay ${again + 1}`).toEqual(answered);
        expectOnce(page, `replay ${again + 1}`);
      }
    });

  // A failed turn is out of the transcript while a replay runs, and the draft waits for its card.
  const before = [...LOG, ...landed];
  for (const [n, parts] of splits(before).entries())
    for (const drops of [1, 2])
      test(`is there again, with the draft of a question, when the connection is lost in a replay (first frame: ${n || "all"}, ${drops} drops)`, async () => {
        const page = await asking();
        const draft = draftOwner(questions(page)[0]!);
        page.turn(ASK, "first", { partial: "The oars" });
        const all = [...shown(before), ...lost(ASK, "The oars")];
        for (let drop = 0; drop < drops; drop++) {
          const { next, frames } = await inChunks(page, parts);
          next.deliver(frames[0]);
        }
        for (let again = 0; again < 3; again++) {
          const { next, frames } = await inChunks(page, parts);
          next.deliver(...frames, question(), queue, idle);
          expect(words(page), `return ${again + 1}`).toEqual(all);
          expectOnce(page, `return ${again + 1}`);
          const [card] = questions(page);
          expect(card).toMatchObject({ requestId: "harbour", turnId: "zero", awaiting: true });
          expect(draftOwner(card!), "the same draft").toBe(draft);
        }
      });

  // The host leaves calls out of a long answer, and says how many.
  const OARSMEN = Array.from({ length: 80 }, (_, n) => `oar-${n}`);
  /** Together more than the host sends of one row. */
  const LONG_OUTPUT = "oar ".repeat(2000);
  const stowed: SessionHistoryMessage[] = [
    row("user", LAND, "zero"),
    {
      ...row("assistant", "All stowed.", "zero"),
      parts: [
        ...OARSMEN.map((_, toolIndex) => ({ kind: "tool", toolIndex }) as const),
        { kind: "text", text: "All stowed." },
      ],
      toolCalls: OARSMEN.map((id) => ({
        id,
        name: "Bash",
        input: { command: id },
        output: LONG_OUTPUT,
      })) as never,
    },
  ];
  for (const watched of [true, false])
    for (const partial of ["", "The oars"])
      for (const count of [1, 2])
        test(`stays below an answer that the host cut (${watched ? "seen live" : "read from history"}, ${partial || "no text"}, ${count} failed)`, async () => {
          const page = await sending(false, watched ? LOG : [...LOG, ...stowed]);
          if (watched) {
            page.send(LAND, "zero");
            page.starts("zero", "zero");
            for (const id of OARSMEN)
              Socket.last.deliver(
                ...runs("zero", id, "Bash", { command: id }),
                gave("zero", id, LONG_OUTPUT),
              );
            page.says("zero", "All stowed.");
            succeeds("zero");
          }
          for (let n = 0; n < count; n++) page.turn(ASK, `try-${n}`, { partial });
          const failures = Array.from({ length: count }, () => lost(ASK, partial)).flat();
          const host = [...LOG, ...stowed];
          const check = (rows: SessionHistoryMessage[], when: string) => {
            const drawn = words(page);
            const [answer] = drawn.splice(LOG.length + 1, 1);
            expect(drawn, when).toEqual([
              ...shown([...LOG, stowed[0]!]),
              ...failures,
              ...shown(rows),
            ]);
            // The page still has the calls that it saw. Else the count is there, once.
            const cut = answer![0].match(/\n…\[\d+ tool calls elided\]/g) ?? [];
            expect(cut, when).toEqual(watched ? [] : ["\n…[16 tool calls elided]"]);
            expect(answer![0].startsWith("All stowed."), when).toBe(true);
            expect(calls(page), when).toEqual(watched ? OARSMEN : OARSMEN.slice(0, 64));
            expectOnce(page, when);
          };
          check([], "before the replays");
          for (const parts of [[host], [host.slice(0, 5), host.slice(5)], [LOG, stowed]]) {
            const { next, frames } = await inChunks(page, parts);
            expect(JSON.stringify(frames)).toContain("…[16 tool calls elided]");
            next.deliver(...frames, idle);
            check([], `in ${parts.length} frames`);
          }
          respond(await page.reconnect(), [...host, ...LATER]);
          check(LATER, "with a later turn");
        });
});
