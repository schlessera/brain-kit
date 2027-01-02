/**
 * When a session counts as ready again (#577): only once the host's replay
 * for the selected session has ended on this socket. The client, its stores
 * and its frame handling are real; the socket is scripted. The browser proof
 * is `connection-diagnostics-runtime.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CHAT_DELETION_CAPABILITY,
  HISTORY_PAGING_CAPABILITY,
  PROTOCOL_REV,
  type ClientMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { connectionMetrics } from "../src/lib/connection-metrics.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { connectionLogOf } from "../src/ws-client/connection-log.js";
import { until } from "../../../tests/helpers/until.js";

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
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  deliver(...frames: unknown[]) {
    for (const frame of frames) this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  resumes() {
    return this.sent
      .map((raw) => JSON.parse(raw) as ClientMessage)
      .flatMap((frame) => (frame.type === "session_resume" ? [frame] : []));
  }
}
const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
afterEach(() => {
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
  }
});

const VOYAGE = "odysseus-voyage";
const LOOM = "penelope-loom";
const info = (sessionId = VOYAGE, more = {}) => ({
  type: "session_info",
  sessionId,
  isNew: false,
  ...more,
});
const turns = (answer = "Penelope still weaves by day at Ithaca.") => [
  { role: "user", content: "What news from home?", toolCalls: [] },
  { role: "assistant", content: answer, toolCalls: [] },
];
const history = (sessionId = VOYAGE, more = {}) => ({
  type: "session_history",
  sessionId,
  messages: turns(),
  ...more,
});
const status = (status: string, sessionId: string | undefined = VOYAGE, more = {}) => ({
  type: "status",
  status,
  sessionId,
  ...more,
});
const greeting = { type: "status", status: "idle" };
const WIND = { turnId: "wind-turn" };
/** The host's status at the end of a replay, and one of the running turn's own. */
const loaded = status("idle", VOYAGE, { detail: "Session loaded" });
const running = status("thinking", VOYAGE, { ...WIND, detail: "Session in progress" });
const working = status("tool_executing", VOYAGE, { ...WIND, detail: "Reading the winds" });
/** The host could not read the conversation. It does not say for which request. */
const unread = {
  type: "error",
  code: "SESSION_LOAD_ERROR",
  message: "No tablet",
  sessionId: VOYAGE,
};
/** The host greets with a snapshot instead of an idle while one turn runs. */
const snapshot = info(VOYAGE, WIND);
const result = {
  type: "result",
  sessionId: VOYAGE,
  ...WIND,
  outcome: "success",
  durationMs: 1,
  numTurns: 1,
  isError: false,
};

function open(capabilities = {}, greet: unknown = greeting, login = {}): Socket {
  const socket = Socket.instances.at(-1)!;
  socket.readyState = 1;
  socket.onopen?.();
  const hello = { type: "server_hello", protocolRev: PROTOCOL_REV, capabilities, ...login };
  socket.deliver(hello, greet);
  return socket;
}
/** The voyage in view, replayed and ready. `host` is what every hello says and HTTP answers. */
function ready(
  host: {
    capabilities?: Record<string, boolean>;
    login?: { principalKey: string };
    request?: (url: string) => Promise<Response>;
  } = {},
) {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
    ...(host.request && { request: host.request }),
  });
  roots.push(root);
  const log = connectionLogOf(root);
  const states = () =>
    log.store.getState().events.flatMap((event) => (event.type === "session" ? [event] : []));
  const now = () => log.store.getState().live.session;
  const recovery = () =>
    connectionMetrics(log.store.getState(), performance.now()).outages.at(-1)?.recovery.state;
  root.connection.connect();
  const socket = open(host.capabilities, greeting, host.login);
  expect(now()).toBe("none");
  root.stores.chat.getState().setActiveSession(VOYAGE);
  expect(now()).toBe("resync");
  socket.deliver(info(), history(), status("idle"));
  expect(now()).toBe("ready");
  const reconnect = (greet?: unknown) => {
    Socket.instances.at(-1)!.drop();
    expect(now()).toBe("none");
    root.connection.reconnectNow();
    return open(host.capabilities, greet, host.login);
  };
  return { root, socket, log, now, states, recovery, reconnect };
}

describe("a reconnect of an idle session", () => {
  test("is ready once, at the status that ends its own replay", () => {
    const { reconnect, now, states, recovery } = ready();
    const before = states().filter((event) => event.state === "ready").length;
    const socket = reconnect();
    expect(socket.resumes()).toHaveLength(1);
    // Neither the open socket, the hello, nor the host's greeting is an answer.
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info());
    expect(now()).toBe("resync");
    socket.deliver(history(), history(VOYAGE, { append: true }));
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(status("queued"));
    expect(now()).toBe("resync");
    socket.deliver(status("idle"));
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
    socket.deliver(status("idle"));
    expect(states().filter((event) => event.state === "ready")).toHaveLength(before + 1);
  });

  test("a replay lost with its socket counts for nothing on the next one", () => {
    const { reconnect, now, recovery } = ready();
    reconnect().deliver(info(), history());
    const socket = reconnect();
    socket.deliver(status("idle"));
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info(), history(), status("idle"));
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("a background session's replay does not make the selected one ready", () => {
    const { reconnect, now } = ready();
    const socket = reconnect();
    socket.deliver(info(LOOM), history(LOOM), status("idle", LOOM));
    expect(now()).toBe("resync");
  });

  for (const code of ["SESSION_LOAD_ERROR", "SESSION_NOT_FOUND"])
    test(`${code} for the replay reports no readiness`, () => {
      const { reconnect, now, recovery } = ready();
      const socket = reconnect();
      socket.deliver(info(), { type: "error", code, message: "No tablet", sessionId: VOYAGE });
      expect([now(), recovery()]).toEqual(["none", "unreported"]);
      socket.deliver(status("idle"));
      expect(now()).toBe("none");
    });
});

test("a reconnect in a running turn is ready only after the replay that follows its end", () => {
  const { root, socket, reconnect, now, recovery } = ready();
  const chat = root.stores.chat.getState();
  chat.startAssistantMessage(VOYAGE);
  chat.appendText(VOYAGE, "The wind turns");
  expect(now()).toBe("ready");
  socket.deliver(status("thinking", VOYAGE, { turnId: "wind-turn" }));
  // The host's snapshot of the running turn comes beside the answer to the resume.
  const next = reconnect(snapshot);
  next.deliver(info());
  next.deliver(history(), status("thinking", VOYAGE, { turnId: "wind-turn" }));
  expect(now()).toBe("resync");
  next.deliver(history(), status("thinking", VOYAGE, { turnId: "wind-turn" }));
  expect([now(), recovery()]).toEqual(["resync", "pending"]);
  next.deliver(status("idle", VOYAGE, { turnId: "wind-turn" }));
  expect(next.resumes(), "the turn's end asks for the whole answer").toHaveLength(2);
  expect([now(), recovery()]).toEqual(["resync", "pending"]);
  next.deliver(info(), history(), status("idle"));
  expect([now(), recovery()]).toEqual(["ready", "measured"]);
});

describe("a turn that began while the socket was down", () => {
  /** Whatever ends the turn, and the host's own status after it. */
  const ends: Array<[string, unknown[]]> = [
    ["its result", [result, status("idle", VOYAGE, { ...WIND, hostTurnComplete: true })]],
    ["a cancel", [status("cancelled", VOYAGE, WIND), status("idle", VOYAGE, WIND)]],
  ];
  for (const [end, frames] of ends)
    test(`is ready once, after the replay that follows ${end}`, () => {
      const { reconnect, now, states, recovery } = ready();
      const before = states().filter(({ state }) => state === "ready").length;
      const socket = reconnect(snapshot);
      socket.deliver(info(), history(), running, history(), running);
      expect([now(), recovery()]).toEqual(["resync", "pending"]);
      socket.deliver(working, { type: "text_delta", sessionId: VOYAGE, ...WIND, text: "East" });
      expect([now(), socket.resumes().length]).toEqual(["resync", 1]);
      socket.deliver(...frames);
      expect(socket.resumes(), "the turn's end asks once for the whole answer").toHaveLength(2);
      expect([now(), recovery()]).toEqual(["resync", "pending"]);
      socket.deliver(info(), history(), loaded);
      expect([now(), recovery()]).toEqual(["ready", "measured"]);
      expect(states().filter(({ state }) => state === "ready")).toHaveLength(before + 1);
      expect(socket.resumes()).toHaveLength(2);
    });

  test("a final replay that meets the next turn waits for that one's end too", () => {
    const { reconnect, now } = ready();
    const socket = reconnect(snapshot);
    socket.deliver(info(), history(), running, history(), running, result);
    const next = { turnId: "tide-turn" };
    socket.deliver(info(), history(), status("thinking", VOYAGE, next));
    expect(now()).toBe("resync");
    socket.deliver({ ...result, ...next });
    expect(socket.resumes()).toHaveLength(3);
    socket.deliver(info(), history(), loaded);
    expect(now()).toBe("ready");
  });

  test("a queue report beside a replay does not ask for another", () => {
    const { reconnect, now } = ready();
    const socket = reconnect(snapshot);
    const queue = { type: "session_queue", sessionId: VOYAGE, followUps: [] };
    socket.deliver(info(), history(), queue, running, history(), queue, running, queue);
    expect([now(), socket.resumes().length]).toEqual(["resync", 1]);
  });

  test("losing the socket again drops the replay the turn owed", () => {
    const { reconnect, now } = ready();
    reconnect(snapshot).deliver(info(), history(), running, history(), running);
    const socket = reconnect();
    socket.deliver(info(), history(), loaded);
    expect([now(), socket.resumes().length]).toEqual(["ready", 1]);
  });

  test("a background session's owed replay is not carried to a socket that asked for none", () => {
    const { root, reconnect, now } = ready();
    root.stores.chat.getState().setActiveSession(LOOM);
    reconnect().deliver(
      info(LOOM),
      history(LOOM),
      status("thinking", LOOM, { ...WIND, detail: "Session in progress" }),
    );
    expect(now()).toBe("resync");
    root.stores.chat.getState().setActiveSession(VOYAGE);
    reconnect().deliver(info(), history(), loaded);
    root.stores.chat.getState().setActiveSession(LOOM);
    expect(now()).toBe("none");
  });
});

describe("a turn's own status between the frames of a replay", () => {
  test("does not end the connect snapshot, so the resume still waits for its own", () => {
    const { reconnect, now, states, recovery } = ready();
    const before = states().filter(({ state }) => state === "ready").length;
    const socket = reconnect(snapshot);
    // The turn ends before either read is answered, so both find the host idle.
    socket.deliver(working, info(), working, result, status("idle", VOYAGE, WIND));
    socket.deliver(history(), loaded);
    expect([now(), recovery()], "one of two").toEqual(["resync", "pending"]);
    socket.deliver(history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
    expect(states().filter(({ state }) => state === "ready")).toHaveLength(before + 1);
  });

  test("leaves an empty snapshot to the host's own closing status", () => {
    const { reconnect, now } = ready();
    const socket = reconnect(snapshot);
    socket.deliver(info(), working);
    socket.deliver(running, history(), running, result);
    expect(now()).toBe("resync");
    socket.deliver(info(), history(), loaded);
    expect(now()).toBe("ready");
  });

  test("a turn announced after the greeting is no snapshot", () => {
    const { socket, now } = ready();
    socket.deliver(snapshot, working);
    expect(now()).toBe("ready");
  });

  test("a page given up is ended by its own status, and holds nothing back", () => {
    const { root, now } = ready();
    Socket.instances.at(-1)!.drop();
    root.connection.reconnectNow();
    const socket = open({ [HISTORY_PAGING_CAPABILITY]: true }, info(LOOM, WIND));
    root.stores.chat.getState().setActiveSession(LOOM);
    const { pageId } = socket.resumes().at(-1)!;
    const tail = { ...WIND, detail: "Session in progress" };
    // The snapshot's whole history takes the place of the page.
    socket.deliver(info(LOOM), status("tool_executing", LOOM, WIND));
    socket.deliver(history(LOOM), status("thinking", LOOM, tail));
    socket.deliver(
      history(LOOM, { pageId, mode: "replace", startIndex: 0, totalMessages: 2, chunkIndex: 0 }),
      status("thinking", LOOM, tail),
    );
    expect(now(), "the turn still runs").toBe("resync");
    socket.deliver({ ...result, sessionId: LOOM });
    socket.deliver(info(LOOM), history(LOOM), { ...loaded, sessionId: LOOM });
    expect(now()).toBe("ready");
  });

  test("a failed snapshot does not take the good replay with it", () => {
    const { reconnect, now, recovery } = ready();
    const socket = reconnect(snapshot);
    // The host closes a snapshot it could not read at once; the resume is still being read.
    socket.deliver(info(), unread, loaded);
    expect([now(), recovery()]).toEqual(["none", "unreported"]);
    socket.deliver(history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("a good snapshot does not stand in for a failed replay", () => {
    const { reconnect, now, recovery } = ready();
    const socket = reconnect(snapshot);
    socket.deliver(info(), unread);
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(history(), loaded);
    expect([now(), recovery()]).toEqual(["none", "unreported"]);
  });
});

describe("a replay that failed while the page was drawing an answer", () => {
  function streaming() {
    const page = ready();
    const chat = page.root.stores.chat.getState();
    chat.startAssistantMessage(VOYAGE);
    chat.appendText(VOYAGE, "The wind turns");
    page.socket.deliver(status("thinking", VOYAGE, WIND));
    return page;
  }
  for (const [name, frames] of [
    ["the history read", [info(), unread]],
    ["the conversation's check", [unread]],
    ["the conversation, which is gone", [{ ...unread, code: "SESSION_NOT_FOUND" }]],
  ] as Array<[string, unknown[]]>)
    test(`waits for nothing: ${name}`, () => {
      const { reconnect, now, recovery } = streaming();
      const socket = reconnect();
      expect([now(), recovery()]).toEqual(["resync", "pending"]);
      socket.deliver(...frames);
      expect([now(), recovery()]).toEqual(["none", "unreported"]);
    });

  test("still reads the whole answer when the turn it could not see ends", () => {
    const { reconnect, now, recovery } = streaming();
    const socket = reconnect();
    socket.deliver(info(), unread, working);
    expect(now()).toBe("none");
    socket.deliver(result);
    expect(socket.resumes()).toHaveLength(2);
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("keeps waiting for a turn the host's snapshot says is running", () => {
    const { reconnect, now, recovery } = streaming();
    const socket = reconnect(snapshot);
    socket.deliver(info(), history(), running, unread);
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(result);
    expect(socket.resumes()).toHaveLength(2);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("a load error of another session changes nothing here", () => {
    const { reconnect, now, recovery } = streaming();
    reconnect().deliver(info(), { ...unread, sessionId: LOOM });
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
  });
});

describe("a turn whose error may be the last thing it sends", () => {
  const denied = {
    type: "error",
    code: "WORKER_HOST_UNAVAILABLE",
    message: "No crew",
    sessionId: VOYAGE,
    ...WIND,
  };
  /** A reconnect whose replay found the turn already there. */
  function met() {
    const page = ready();
    const socket = page.reconnect();
    socket.deliver(info(), history(), running);
    expect([page.now(), page.recovery()]).toEqual(["resync", "pending"]);
    return { ...page, socket };
  }

  test("one refused at admission is ready after the read that follows its error", () => {
    const { socket, now, recovery } = met();
    socket.deliver(denied);
    expect(socket.resumes(), "the host is asked what is left").toHaveLength(2);
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
    expect(socket.resumes()).toHaveLength(2);
  });

  test("one refused under an answer still being drawn settles after one more read", () => {
    const { root, reconnect, now, recovery } = ready();
    const chat = root.stores.chat.getState();
    chat.startAssistantMessage(VOYAGE);
    chat.appendText(VOYAGE, "The wind turns");
    const socket = reconnect(snapshot);
    socket.deliver(info(), history(), running, history(), running, denied);
    expect(socket.resumes()).toHaveLength(2);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("one that runs on after a diagnostic still owes the read at its end", () => {
    const { socket, now, recovery } = met();
    socket.deliver(denied, info(), history(), running);
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    expect(socket.resumes()).toHaveLength(2);
    socket.deliver(result);
    expect(socket.resumes()).toHaveLength(3);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("a failed read after the error is unknown, and the turn's end still brings one", () => {
    const { socket, now, recovery } = met();
    socket.deliver(denied, info(), unread);
    expect([now(), recovery()]).toEqual(["none", "unreported"]);
    socket.deliver(result);
    expect(socket.resumes()).toHaveLength(3);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  /** The page sent the turn itself, and lost its socket before the host decided. */
  function sent(words = "") {
    const page = ready();
    const chat = page.root.stores.chat.getState();
    chat.addUserMessage(VOYAGE, "Set sail for Scylla");
    chat.startAssistantMessage(VOYAGE);
    if (words) chat.appendText(VOYAGE, words);
    const socket = page.reconnect(snapshot);
    socket.deliver(info(), history(), running, history(), running);
    const drawn = () =>
      page.root.stores.chat
        .getState()
        .buffers[VOYAGE]!.messages.map((row) => [row.content, row.failure?.message]);
    const old = turns().map((row) => [row.content, undefined]);
    return { ...page, socket, drawn, old };
  }

  for (const failure of [undefined, { errorClass: "worker_host", message: "No crew" }])
    test(`the message it refused stays with its failure (${failure ? "classed" : "bare"})`, () => {
      const { root, socket, now, drawn, old } = sent();
      const ids = () => root.stores.chat.getState().buffers[VOYAGE]!.messages.map((row) => row.id);
      const before = ids();
      socket.deliver({ ...denied, failure });
      const kept = [...old, ["Set sail for Scylla", undefined], ["", "No crew"]];
      expect(drawn()).toEqual(kept);
      socket.deliver(info(), history());
      expect(drawn(), "before the replay is over").toEqual(kept);
      socket.deliver(loaded);
      expect(drawn()).toEqual(kept);
      expect(ids()).toEqual(before);
      expect(now()).toBe("ready");
      expect(socket.resumes()).toHaveLength(2);
      expect(socket.sent.join(), "nothing is sent again").not.toContain("Scylla");
    });

  test("a partial answer and its error stay while the turn runs on, and are drawn once at its end", () => {
    const { socket, drawn, old } = sent("The oars");
    socket.deliver(denied, info(), history(), running);
    const asked = ["Set sail for Scylla", undefined];
    expect(drawn()).toEqual([...old, asked, ["The oars", "No crew"]]);
    socket.deliver({ type: "text_delta", sessionId: VOYAGE, ...WIND, text: " bite." }, result);
    expect(drawn()).toEqual([...old, asked, ["The oars", "No crew"], [" bite.", undefined]]);
    const whole = [
      ...turns(),
      { role: "user", content: "Set sail for Scylla", toolCalls: [] },
      { role: "assistant", content: "The oars bite. Scylla is near.", toolCalls: [], ...WIND },
    ];
    socket.deliver(info(), history(VOYAGE, { messages: whole }), loaded);
    expect(drawn()).toEqual([...old, asked, ["The oars bite. Scylla is near.", "No crew"]]);
  });

  const ASK = { role: "user", content: "Set sail for Scylla", toolCalls: [] };
  const said = (content: string) => ({ role: "assistant", content, toolCalls: [] });
  const again = { ...denied, turnId: "refused-turn" };

  const near = (turnId: string) => ({ ...said("She is near."), turnId });

  for (const partial of ["", "The oars"])
    test(`another client's turn with the same words does not take the failure (${partial || "no answer"})`, () => {
      const { socket, drawn, old } = sent(partial);
      const messages = [...turns(), ASK, near("other-turn")];
      const whole = [
        ...old,
        [ASK.content, undefined],
        [partial, "No crew"],
        [ASK.content, undefined],
        ["She is near.", undefined],
      ];
      socket.deliver(denied, info(), history(VOYAGE, { messages }), loaded);
      expect(drawn()).toEqual(whole);
      for (const cut of [1, 2, 3]) {
        const chunk = { messages: messages.slice(cut), append: true };
        socket.deliver(info(), history(VOYAGE, { messages: messages.slice(0, cut) }));
        socket.deliver(history(VOYAGE, chunk), loaded);
        expect(drawn(), `chunk one has ${cut} rows`).toEqual(whole);
      }
    });

  // The host names a stored answer once its turn ends; until then only the status does.
  for (const partial of ["", "The oars"])
    for (const answer of ["", "She is"])
      test(`another client's running turn with the same words does not take the failure (${partial || "no answer"}, ${answer || "nothing yet"})`, () => {
        const { root, socket, drawn, old } = sent(partial);
        const other = { sessionId: VOYAGE, turnId: "other-turn" };
        const messages = [...turns(), ASK, ...(answer ? [said(answer)] : [])];
        const first = [...old, [ASK.content, undefined], [partial, "No crew"]];
        const running = [
          ...first,
          [ASK.content, undefined],
          ...(answer ? [[answer, undefined]] : []),
        ];
        const ids = () => root.stores.chat.getState().buffers[VOYAGE]!.messages.map(({ id }) => id);
        socket.deliver(denied);
        for (const cut of [0, 1, 2, 3, 4]) {
          socket.deliver(
            info(),
            history(VOYAGE, { messages: messages.slice(0, cut || undefined) }),
          );
          if (cut) socket.deliver(history(VOYAGE, { messages: messages.slice(cut), append: true }));
          socket.deliver(status("thinking", VOYAGE, { ...other, detail: "Session in progress" }));
          expect(drawn(), `chunk one has ${cut || "all"} rows`).toEqual(running);
          expect(new Set(ids()).size, "no two rows share an id").toBe(ids().length);
        }
        socket.deliver({ type: "text_delta", ...other, text: "She is near.".slice(answer.length) });
        socket.deliver({ ...result, ...other });
        const whole = [...first, [ASK.content, undefined], ["She is near.", undefined]];
        // What it says from here on is a row of its own until the replay at its end.
        expect(drawn().slice(0, first.length + 1)).toEqual(whole.slice(0, -1));
        const ended = history(VOYAGE, { messages: [...turns(), ASK, near("other-turn")] });
        for (const _ of [1, 2]) {
          socket.deliver(info(), ended, loaded);
          expect(drawn()).toEqual(whole);
        }
      });

  test("a running turn that reported an error is not another turn than its own", () => {
    const { socket, drawn, old } = sent("The oars");
    socket.deliver(denied);
    const messages = [...turns(), ASK, said("The oars rest")];
    const own = { turnId: "refused-turn", detail: "Session in progress" };
    socket.deliver(info(), history(VOYAGE, { messages }), status("thinking", VOYAGE, own));
    expect(drawn().map(([text]) => text)).toEqual([
      ...old.map(([text]) => text),
      ASK.content,
      "The oars rest",
    ]);
  });

  test("a read that has the message sent again but not its answer keeps the first failure", () => {
    const { root, socket, drawn, old } = sent("The oars");
    socket.deliver(denied, info(), history(), loaded);
    const chat = root.stores.chat.getState();
    chat.addUserMessage(VOYAGE, ASK.content);
    chat.startAssistantMessage(VOYAGE);
    const second = { sessionId: VOYAGE, turnId: "second-turn" };
    socket.deliver(status("thinking", VOYAGE, second), {
      type: "text_delta",
      ...second,
      text: "She is near.",
    });
    socket.deliver({ ...result, ...second });
    const first = [...old, [ASK.content, undefined], ["The oars", "No crew"]];
    const early = history(VOYAGE, { messages: [...turns(), ASK] });
    socket.deliver(info(), early, loaded);
    expect(drawn()).toEqual([...first, [ASK.content, undefined]]);
    // One more is lost before it ends.
    socket.deliver(info(), early);
    const whole = history(VOYAGE, { messages: [...turns(), ASK, near("second-turn")] });
    for (const _ of [1, 2]) {
      socket.deliver(info(), whole, loaded);
      expect(drawn()).toEqual([...first, [ASK.content, undefined], ["She is near.", undefined]]);
    }
    expect(socket.sent.join(), "nothing is sent again").not.toContain("Scylla");
  });

  for (const cut of [2, 3, 4])
    test(`the same message, kept and then refused, is drawn twice when chunk one has ${cut} rows`, () => {
      const { root, socket, drawn, old, reconnect } = sent("The oars");
      const whole = [...turns(), ASK, said("The oars")];
      socket.deliver(denied, info(), history(VOYAGE, { messages: whole }), loaded);
      const chat = root.stores.chat.getState();
      chat.addUserMessage(VOYAGE, ASK.content);
      chat.startAssistantMessage(VOYAGE);
      socket.deliver(again);
      const chunks = () => [
        info(),
        history(VOYAGE, { messages: whole.slice(0, cut) }),
        history(VOYAGE, { messages: whole.slice(cut), append: true }),
        loaded,
      ];
      const asked = [ASK.content, undefined];
      const kept = [...old, asked, ["The oars", "No crew"], asked, ["", "No crew"]];
      socket.deliver(...chunks());
      expect(drawn()).toEqual(kept);
      reconnect().deliver(...chunks());
      expect(drawn()).toEqual(kept);
      expect(socket.sent.join(), "nothing is sent again").not.toContain("Scylla");
    });

  test("the same message, kept without an answer and refused after another turn, is drawn twice", () => {
    const { root, socket, drawn, old, reconnect } = sent();
    socket.deliver(denied);
    const chat = root.stores.chat.getState();
    chat.addUserMessage(VOYAGE, "And the tide?");
    chat.startAssistantMessage(VOYAGE);
    chat.appendText(VOYAGE, "It turns.");
    chat.finishAssistantMessage(VOYAGE);
    chat.addUserMessage(VOYAGE, ASK.content);
    chat.startAssistantMessage(VOYAGE);
    socket.deliver(again);
    const tide = [{ ...ASK, content: "And the tide?" }, said("It turns.")];
    const asked = [ASK.content, undefined];
    const failed = [asked, ["", "No crew"]];
    const between = tide.map((row) => [row.content, undefined]);
    const replay = [info(), history(VOYAGE, { messages: [...turns(), ASK, ...tide] }), loaded];
    socket.deliver(...replay);
    expect(drawn()).toEqual([...old, ...failed, ...between, ...failed]);
    reconnect().deliver(...replay);
    expect(drawn()).toEqual([...old, ...failed, ...between, ...failed]);
  });

  test("the message it refused outlasts the next reconnect, and another session never shows it", () => {
    const { root, socket, drawn, old, reconnect } = sent();
    socket.deliver(denied, info(), history(), loaded);
    const next = reconnect();
    next.deliver(info(), history(), loaded);
    expect(drawn()).toEqual([...old, ["Set sail for Scylla", undefined], ["", "No crew"]]);
    root.stores.chat.getState().setActiveSession(LOOM);
    next.deliver(info(LOOM), history(LOOM), status("idle", LOOM, { detail: "Session loaded" }));
    expect(root.stores.chat.getState().buffers[LOOM]!.messages).toHaveLength(2);
  });

  test("errors that are not this turn's ask for nothing", () => {
    const { socket, now } = met();
    socket.deliver(
      { ...denied, turnId: "tide-turn" },
      { ...denied, sessionId: LOOM },
      { ...denied, turnId: undefined, requestId: "ask-the-tide" },
    );
    expect([now(), socket.resumes().length]).toEqual(["resync", 1]);
  });
});

describe("changing the session", () => {
  test("before the lost one is ready interrupts its recovery, whatever the new one does", () => {
    const { root, reconnect, now, recovery, log } = ready();
    const socket = reconnect();
    root.stores.chat.getState().setActiveSession(LOOM);
    expect(recovery()).toBe("interrupted");
    expect(log.store.getState().events.at(-1)).toMatchObject({ type: "session", switched: true });
    socket.deliver(info(), history(), status("idle"));
    expect(now(), "the voyage's late replay").toBe("resync");
    socket.deliver(info(LOOM), history(LOOM), status("idle", LOOM));
    expect([now(), recovery()]).toEqual(["ready", "interrupted"]);
  });

  test("while the socket is down interrupts it too, and a draft has nothing to be ready", () => {
    const { root, socket, now, recovery } = ready();
    socket.drop();
    root.stores.chat.getState().setActiveSession(null);
    expect(recovery()).toBe("interrupted");
    root.connection.reconnectNow();
    open();
    expect(now()).toBe("none");
  });
});

test("a cold open in pages is ready when the last page is drawn and its status came", () => {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { root, now } = ready();
  Socket.instances.at(-1)!.drop();
  root.connection.reconnectNow();
  const socket = open({ [HISTORY_PAGING_CAPABILITY]: true });
  socket.deliver(info(), history(), status("idle"));
  root.stores.chat.getState().setActiveSession(LOOM);
  const { pageId } = socket.resumes().at(-1)!;
  expect(pageId).toBeString();
  const part = (chunkIndex: number, more = {}) =>
    history(LOOM, {
      pageId,
      mode: "replace",
      startIndex: 0,
      totalMessages: 4,
      hasMore: false,
      chunkIndex,
      ...more,
    });
  socket.deliver(info(LOOM), part(0));
  expect(now()).toBe("resync");
  // A turn elsewhere reports in between; the page is still incomplete.
  socket.deliver(status("thinking", LOOM));
  expect(now()).toBe("resync");
  socket.deliver(part(2, { append: true }));
  expect(now()).toBe("resync");
  socket.deliver(status("idle", LOOM));
  expect(now()).toBe("ready");
});

test("a page the client refuses is replaced, and only its replacement counts", () => {
  const { root, now } = ready();
  Socket.instances.at(-1)!.drop();
  root.connection.reconnectNow();
  const socket = open({ [HISTORY_PAGING_CAPABILITY]: true });
  root.stores.chat.getState().setActiveSession(LOOM);
  const asked = socket.resumes().length;
  const { pageId } = socket.resumes().at(-1)!;
  socket.deliver(
    info(LOOM),
    history(LOOM, { pageId, mode: "replace", startIndex: 7, totalMessages: 2, chunkIndex: 7 }),
  );
  expect(socket.resumes()).toHaveLength(asked + 1);
  // Its status ends nothing, and the restoration asks once more on an idle host.
  socket.deliver(status("idle", LOOM));
  expect(socket.resumes()).toHaveLength(asked + 2);
  expect(now()).toBe("resync");
  socket.deliver(info(LOOM), info(LOOM), history(LOOM), status("idle", LOOM));
  expect(now(), "one of the two replays is still due").toBe("resync");
  socket.deliver(history(LOOM), status("idle", LOOM));
  expect(now()).toBe("ready");
});

test("a lock ends the session's readiness and the recovery it was in", async () => {
  const { root, reconnect, now, recovery } = ready();
  reconnect().deliver(info());
  await root.authLock.expire("Odysseus signed out", true);
  expect(now()).toBe("none");
  // The gate does this once the protected page is gone.
  root.authLock.dropContext();
  expect([now(), recovery()]).toEqual(["none", "interrupted"]);
});

describe("a resume in the connection's hello (#6278)", () => {
  const login = { principalKey: "odysseus" };
  const greets = {
    type: "server_hello",
    protocolRev: PROTOCOL_REV,
    capabilities: { helloBootstrap: true, [HISTORY_PAGING_CAPABILITY]: true },
    ...login,
  };
  /** Back on a host whose hello answers this page's requests; `meanwhile` runs before it greets. */
  function returning(meanwhile: (root: BrainUiRoot) => void = () => {}) {
    const page = ready();
    page.socket.deliver(greets);
    page.socket.drop();
    page.root.connection.reconnectNow();
    const socket = Socket.instances.at(-1)!;
    socket.readyState = 1;
    socket.onopen?.();
    const hello = JSON.parse(socket.sent[0]!) as { bootstrap?: { requests: ClientMessage[] } };
    meanwhile(page.root);
    socket.deliver(greets);
    const inHello = hello.bootstrap!.requests.flatMap((one) =>
      one.type === "session_resume" ? [one] : [],
    );
    return { ...page, socket, inHello };
  }

  test("is one read, answered once", () => {
    const { socket, inHello, now, recovery } = returning();
    expect([inHello.length, socket.resumes().length]).toEqual([1, 0]);
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("a chat left and opened again before the greeting still waits for that one read", () => {
    const { socket, now } = returning((root) => {
      const { setActiveSession } = root.stores.chat.getState();
      setActiveSession(null);
      setActiveSession(VOYAGE);
      root.connection.send({ type: "session_resume", sessionId: VOYAGE });
    });
    expect(socket.resumes()).toHaveLength(0);
    expect(now()).toBe("resync");
    socket.deliver(info(), history(), loaded);
    expect(now()).toBe("ready");
  });

  test("a read asked for once the host has greeted is another one", () => {
    const { root, socket, now } = returning();
    root.connection.send({ type: "session_resume", sessionId: VOYAGE });
    expect(socket.resumes()).toHaveLength(1);
    socket.deliver(info(), history(), loaded);
    expect(now(), "one of two").toBe("resync");
    socket.deliver(info(), history(), loaded);
    expect(now()).toBe("ready");
  });

  test("the running turn's name without a history of its own does not end the read", () => {
    const { socket, now, recovery } = returning();
    // Asked to send no history of its own, the host only names the turn that runs.
    socket.deliver(snapshot, running);
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info(), history(), running);
    expect(now(), "the turn still runs").toBe("resync");
    socket.deliver(result);
    expect(socket.resumes()).toHaveLength(1);
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("an opening page asked for in the hello is waited for", () => {
    const page = ready();
    page.socket.deliver(greets);
    page.socket.drop();
    page.root.stores.chat.getState().setActiveSession(LOOM);
    page.root.connection.reconnectNow();
    const socket = Socket.instances.at(-1)!;
    socket.readyState = 1;
    socket.onopen?.();
    const { bootstrap } = JSON.parse(socket.sent[0]!);
    const { pageId } = bootstrap.requests[0];
    expect(pageId).toBeString();
    socket.deliver(greets);
    expect(page.now()).toBe("resync");
    const opening = { pageId, mode: "replace", startIndex: 0, totalMessages: 2, hasMore: false };
    socket.deliver(info(LOOM), history(LOOM, { ...opening, chunkIndex: 0 }));
    expect(page.now()).toBe("resync");
    socket.deliver(status("idle", LOOM));
    expect(page.now()).toBe("ready");
  });
});

test("a chat missed while the socket was gone is ready once it was opened and read", async () => {
  const { root, reconnect, now } = ready();
  root.stores.chat.getState().setMessages(LOOM, []);
  const socket = reconnect();
  socket.deliver(info(), history(), loaded);
  expect(now()).toBe("ready");
  root.stores.chat.getState().setActiveSession(LOOM);
  await Promise.resolve();
  expect(socket.resumes().map((one) => one.sessionId)).toEqual([VOYAGE, LOOM]);
  expect(now()).toBe("resync");
  socket.deliver(info(LOOM), history(LOOM), { ...loaded, sessionId: LOOM });
  expect(now()).toBe("ready");
});

describe("a replay withheld while the host is asked whether its chat was deleted", () => {
  /** A reconnect whose whole replay came before the host's list of chats did. */
  function withheld(greet?: unknown, ...first: unknown[]) {
    const lists: Array<(response: Response) => void> = [];
    const page = ready({
      capabilities: { [CHAT_DELETION_CAPABILITY]: true },
      login: { principalKey: "odysseus" },
      request: (url) =>
        new URL(url, "https://ithaca-harbour.example").pathname.endsWith("/sessions")
          ? new Promise((resolve) => lists.push(resolve))
          : Promise.resolve(new Response(null, { status: 503 })),
    });
    /** The list arrives. A chat that is not in it is neither live nor deleted: its read fails. */
    const list = async (...ids: string[]) => {
      await until(() => lists.length > 0, "the list is asked for");
      const sessions = ids.map((id) => ({ id }));
      for (const answer of lists.splice(0)) answer(Response.json({ sessions }));
    };
    const socket = page.reconnect(greet);
    socket.deliver(...first, info(), history(), loaded);
    expect(page.root.stores.deletions.getState().validating.has(VOYAGE)).toBe(true);
    expect([page.now(), page.recovery()]).toEqual(["resync", "pending"]);
    return { ...page, socket, list };
  }

  test("is ready once the chat is found and the replay is drawn", async () => {
    const { socket, list, now, recovery } = withheld();
    await list(VOYAGE);
    await until(() => now() !== "resync", "the replay is drawn");
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
    expect(socket.resumes()).toHaveLength(1);
  });

  test("is over when it is thrown away, and a later whole one makes the chat ready", async () => {
    const { root, socket, list, now, recovery } = withheld();
    await list();
    await until(() => now() !== "resync", "the thrown-away replay is no longer waited for");
    expect([now(), recovery()]).toEqual(["none", "unreported"]);
    const checked = root.stores.deletions.recheck();
    await list(VOYAGE);
    await checked;
    expect(now(), "a live chat is not yet a drawn one").toBe("none");
    root.connection.send({ type: "session_resume", sessionId: VOYAGE });
    expect(now()).toBe("resync");
    socket.deliver(info(), history(), loaded);
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("another chat's turn that starts meanwhile is not taken for the connect snapshot", async () => {
    const { root, socket, list, now } = withheld(snapshot, history(), loaded);
    // The snapshot came first, but is applied later than this.
    socket.deliver(info(LOOM, { turnId: "loom-turn" }));
    await list(VOYAGE);
    await until(() => now() !== "resync", "the withheld snapshot and replay are drawn");
    expect(now()).toBe("ready");
    root.stores.chat.getState().setActiveSession(LOOM);
    expect(now()).toBe("resync");
    socket.deliver(info(LOOM), history(LOOM), { ...loaded, sessionId: LOOM });
    expect(now(), "one read is all that the other chat waits for").toBe("ready");
  });
});
