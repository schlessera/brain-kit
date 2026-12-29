/**
 * A failed turn that only this page has, over a history that arrives in part
 * (#577, #6277): the page places it against the host's whole history, so it
 * ends as it does over a full replay. The host half is the real
 * `sendSessionHistory`; the socket is a double.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  INCREMENTAL_HISTORY_CAPABILITY,
  PROTOCOL_REV,
  type ClientSessionResume,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { sendSessionHistory } from "../../ui-server/src/ws/history.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import type { DraftSend } from "../src/stores/draft-state.js";
import { connectionLogOf } from "../src/ws-client/connection-log.js";
import { followDigests, type PageDigests } from "./fixtures/page-digests.js";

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
let digests: PageDigests;
beforeEach(() => {
  digests = followDigests();
});
afterEach(async () => {
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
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
    capabilities: incremental ? { [INCREMENTAL_HISTORY_CAPABILITY]: true } : {},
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
    undefined,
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
async function sailing(incremental: boolean) {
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
  respond(socket, LOG);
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
