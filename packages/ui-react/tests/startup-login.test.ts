// What ends a verified login, and which refresh may use the list read at boot
// (#6276). The real root, stores and lock run against a stub socket and fetch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import type { LocalWork } from "../src/lib/local-work.js";
import type { VpnStatus } from "../src/stores/connection-store.js";
import { until } from "../../../tests/helpers/until.js";
import { snapshotHost } from "./snapshot-host.js";
import { beginStartup, keepsAccount, verifiedLogin } from "../src/ws-client/startup.js";

const ACCOUNT = "odysseus-account";
const LOGIN = "odysseus-login";
const ORIGIN = "http://ithaca.test";

class StubSocket {
  static all: StubSocket[] = [];
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: { type: string; bootstrap?: unknown }[] = [];
  constructor(readonly url: string) {
    StubSocket.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw) as StubSocket["sent"][number]);
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  greet(principalKey = LOGIN) {
    this.deliver({
      type: "server_hello",
      protocolRev: 5,
      capabilities: { helloBootstrap: true, inbox: true },
      principalKey,
    });
  }
}

let saved: [string, PropertyDescriptor | undefined][] = [];
let reads: { startup: boolean; login: boolean; signal?: AbortSignal | null }[] = [];
let pages: ((cursor: string | null) => object | Promise<object>) | undefined;
let histories: Record<string, { status: number; body: object }> = {};
let draftHost: ReturnType<typeof snapshotHost> | undefined;
let saveAnswer: Promise<void> | undefined;
let title: string;
let login: string;
let bootRead: Promise<void> | undefined;
let root: BrainUiRoot;

function stub(name: string, value: unknown) {
  saved.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

beforeEach(() => {
  title = "Winds of Aeolus";
  login = LOGIN;
  reads = [];
  bootRead = undefined;
  pages = undefined;
  histories = {};
  draftHost = undefined;
  saveAnswer = undefined;
  StubSocket.all = [];
  const location = new URL(ORIGIN);
  const events = new EventTarget();
  stub(
    "window",
    Object.assign(events, { location, WebSocket: StubSocket, setTimeout, clearTimeout }),
  );
  stub("location", location);
  stub("WebSocket", StubSocket);
  stub("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), ORIGIN);
    if (draftHost && url.pathname.startsWith("/api/drafts")) {
      const answer = await draftHost.request(String(input), init);
      if (init?.method === "PUT") await saveAnswer;
      answer.headers.set("X-Brain-Principal", login);
      return answer;
    }
    const history = histories[url.pathname.replace("/api/sessions/", "")];
    if (history) return Response.json(history.body, { status: history.status });
    if (url.pathname !== "/api/sessions") return Response.json({ contentRenderers: [] });
    const startup = new Headers(init?.headers).has("x-brain-startup");
    const named = new Headers(init?.headers).has("x-brain-login");
    reads.push({ startup, login: named, signal: init?.signal });
    const answer = Response.json(
      (!startup && (await pages?.(url.searchParams.get("retainedAfter")))) || {
        sessions: [{ id: "s1", title }],
        retainedConversations: [],
      },
      { headers: { "X-Brain-Principal": login } },
    );
    if (startup) await bootRead;
    init?.signal?.throwIfAborted();
    return answer;
  });
  root = createBrainUiRoot({ storage: null });
});
afterEach(() => {
  root.dispose();
  for (const [name, before] of saved.reverse())
    if (before) Object.defineProperty(globalThis, name, before);
    else Reflect.deleteProperty(globalThis, name);
  saved = [];
});

const probe = (status: VpnStatus, key?: string) =>
  root.stores.connection.getState().setVpnStatus(status, key);
const titles = () => root.stores.sessions.getState().sessions.map((s) => s.title);
/** By id: a row without a title compares equal to no row at all. */
const listed = () => root.stores.sessions.getState().sessions.map((s) => s.id);
const refresh = () => root.stores.sessions.getState().refresh();
const task = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The boot probe has named this login, and the page opens in the same task. */
function open() {
  const startup = beginStartup(root, false);
  expect(startup, "STARTUP_BEGAN").toBeDefined();
  startup!.validate(ACCOUNT, LOGIN);
  probe("connected", ACCOUNT);
  return startup!;
}

describe("a verified login through failed probes", () => {
  for (const sequence of [
    ["unreachable"],
    ["forbidden"],
    ["forbidden", "unreachable"],
    ["unreachable", "forbidden"],
    ["forbidden", "unreachable", "forbidden", "unreachable"],
  ] as const)
    test(`${sequence.join(", ")} keeps it, and the list refreshes`, async () => {
      open();
      await refresh();
      for (const status of sequence) probe(status);
      expect(keepsAccount(root, ACCOUNT), "KEPT").toBe(true);
      title = "Sails of Ithaca";
      await refresh();
      expect(titles()).toEqual(["Sails of Ithaca"]);
      expect(root.stores.sessions.getState().warning).toBeNull();
      expect(root.authLock.state.getState().phase).toBe("active");
    });

  test("another account, a success naming none and a 401 do not keep it", async () => {
    open();
    for (const [status, key] of [
      ["connected", "circe-account"],
      ["connected", undefined],
      ["unauthorized", undefined],
    ] as const) {
      probe("forbidden");
      expect(keepsAccount(root, ACCOUNT)).toBe(true);
      probe(status, key);
      expect(keepsAccount(root, ACCOUNT), `${status} ${key}`).toBe(false);
    }
  });

  test("after 403 then no answer, a list for another login locks it under its account", async () => {
    let savedFor: string | null | undefined;
    root.localWork = {
      snapshotNow: async () => {
        savedFor = root.stores.connection.getState().accountKey;
      },
      lock() {},
      resume: async () => true,
      dispose() {},
    } as unknown as LocalWork;
    open();
    await refresh();
    probe("forbidden");
    probe("unreachable");
    login = "circe-login";
    title = "Circe's potions";
    await refresh();
    await task();
    expect(root.authLock.state.getState().phase).toBe("locked");
    expect(titles()).not.toContain("Circe's potions");
    expect(savedFor, "SAVED_FOR_ITS_ACCOUNT").toBe(ACCOUNT);
    expect(verifiedLogin(root)).toBeUndefined();
    root.authLock.dropContext();
    expect(await root.authLock.signedIn("circe-account"), "OTHER_ACCOUNT").toBe(false);
    expect(await root.authLock.signedIn(ACCOUNT), "SAME_ACCOUNT").toBe(true);
  });

  test("a sign-out in another tab locks it without naming the account again", async () => {
    open();
    probe("forbidden");
    probe("unreachable");
    await root.authLock.expire("signed out", true);
    expect(root.authLock.state.getState().phase).toBe("locked");
    expect(root.stores.connection.getState().accountKey).toBeNull();
  });

  test("a page that never signed in still has nothing to lock", async () => {
    probe("forbidden");
    probe("unreachable");
    await root.authLock.expire();
    expect(root.authLock.state.getState().phase).toBe("active");
  });
});

describe("chat deletion on a verified login", () => {
  const hello = (principalKey: string, runningSessionIds: string[] = []) => ({
    type: "server_hello",
    protocolRev: 5,
    principalKey,
    capabilities: {
      chatDeletion: true,
      sessionDrafts: true,
      chatRequestAck: true,
      composerFiles: true,
      sessionRecovery: true,
    },
    attachmentLimits: {
      maxFiles: 10,
      maxFileBytes: 25_000_000,
      maxTotalBytes: 50_000_000,
      poolBytes: 1_073_741_824,
    },
    sessionDraftLimits: {
      maxTextBytes: 65_536,
      maxDraftBytes: 8_388_608,
      maxDrafts: 100,
      maxTotalBytes: 268_435_456,
      maxOutgoingSnapshots: 10,
    },
    runningSessionIds,
  });
  const DUE = "Steer wide of Scylla.";
  const messages = (socket: StubSocket) => socket.sent.filter((f) => f.type === "chat_message");
  const last = () => StubSocket.all.at(-1)!;

  /** The page is open on its boot socket, with a running chat in view and another behind it. */
  async function connected() {
    pages = () => ({ sessions: [{ id: "s1", title }, { id: "s2" }], retainedConversations: [] });
    open();
    root.connection.connect();
    last().open();
    last().deliver(hello(LOGIN));
    const { connection, chat, deletions } = root.stores;
    await until(() => connection.getState().wsStatus === "connected", "the boot socket");
    chat.getState().addUserMessage("s2", "Hold the course.");
    chat.getState().addUserMessage("s1", "Row past the Sirens.");
    chat.getState().setActiveSession("s1");
    await until(() => !deletions.getState().validating.size, "every chat checked");
    expect(StubSocket.all, "ONE_BOOT_SOCKET").toHaveLength(1);
    expect(connection.getState().socketOpens).toBe(1);
  }
  async function replacement() {
    const old = last();
    old.drop();
    await until(() => last() !== old, "a replacement socket");
    last().open();
    return last();
  }

  /** The boot list is read and shown, then the first socket names the login. */
  async function firstCheck(between: () => void | Promise<void> = () => {}) {
    open();
    await refresh();
    reads = [];
    await between();
    root.connection.connect();
    last().open();
    last().deliver(hello(LOGIN));
    await until(
      () => root.stores.connection.getState().wsStatus === "connected",
      "the first connection",
    );
    await settled();
  }
  const settled = () =>
    until(() => !root.stores.deletions.getState().validating.size, "every chat checked");

  const DELETED = { status: 404, body: { error: "SESSION_NOT_FOUND" } };
  /** Another device deletes s2: no frame, and the host stops naming it. */
  function deleteElsewhere() {
    pages = () => ({ sessions: [{ id: "s1", title }], retainedConversations: [] });
    histories.s2 = DELETED;
  }
  const bothChats = () => {
    pages = () => ({ sessions: [{ id: "s1", title }, { id: "s2" }], retainedConversations: [] });
  };
  const draftFor = (key: string, text: string) => {
    const drafts = root.stores.drafts.getState();
    drafts.edit(drafts.idFor(key), key, { text });
  };
  const draftTexts = () =>
    Object.values(root.stores.drafts.getState().drafts)
      .map((d) => d.text)
      .filter(Boolean);

  test("a chat deleted on another device between the boot list and the hello is closed by the first check", async () => {
    bothChats();
    await firstCheck(() => {
      draftFor("s1", "Stop at Pylos.");
      draftFor("s2", DUE);
      deleteElsewhere();
    });
    expect(reads.length, "ONE_FRESH_READ_FOR_EVERY_CHAT").toBe(1);
    expect(root.stores.deletions.known("s2"), "DELETED_CHAT_IS_CLOSED").toBe(true);
    expect(root.stores.deletions.known("s1"), "OTHER_CHAT_IS_KEPT").toBe(false);
    expect(draftTexts(), "ONLY_ITS_LOCAL_WORK_GOES").toEqual(["Stop at Pylos."]);
  });

  test("a chat with no work here, deleted after the boot list and before the hello, leaves no row", async () => {
    bothChats();
    await firstCheck(async () => {
      await refresh();
      reads = [];
      expect(listed(), "SHOWN_UNTIL_THE_HOST_IS_ASKED").toEqual(["s1", "s2"]);
      draftFor("s1", "Stop at Pylos.");
      deleteElsewhere();
    });
    expect(reads.length, "ONE_FRESH_READ_FOR_EVERY_CHAT").toBe(1);
    expect(listed(), "THE_DELETED_CHAT_HAS_NO_ROW").toEqual(["s1"]);
    expect(draftTexts(), "OTHER_WORK_IS_KEPT").toEqual(["Stop at Pylos."]);
  });

  test("a boot list still on its way does not answer the first check either", async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    bothChats();
    await firstCheck(async () => {
      draftFor("s2", DUE);
      // The host read this list before the deletion, and it arrives after the check.
      const before = pages!(null);
      pages = async () => {
        await held;
        return before;
      };
      void refresh();
      await until(() => reads.length === 1, "the late list's request");
      deleteElsewhere();
    });
    answer();
    expect(root.stores.deletions.known("s2"), "DELETED_CHAT_IS_CLOSED").toBe(true);
    expect(draftTexts()).toEqual([]);
    await until(() => !root.stores.sessions.getState().loading, "the late list");
    expect(listed(), "THE_LATE_LIST_DOES_NOT_BRING_IT_BACK").toEqual(["s1"]);
  });

  for (const work of ["no local work", "a draft"] as const)
    test(`an opening list still on its way at the first hello is read again, with ${work}`, async () => {
      const held = Promise.withResolvers<void>();
      bothChats();
      const before = pages!(null);
      let asked = 0;
      pages = async () => {
        if (++asked > 1) return { sessions: [{ id: "s1", title }], retainedConversations: [] };
        await held.promise;
        return before;
      };
      open();
      await task();
      void refresh();
      await until(() => asked === 1, "the opening list's request");
      if (work === "a draft") draftFor("s2", DUE);
      histories.s2 = DELETED;
      root.connection.connect();
      last().open();
      last().deliver(hello(LOGIN));
      await until(
        () => root.stores.connection.getState().wsStatus === "connected",
        "the first connection",
      );
      held.resolve();
      await until(() => !root.stores.sessions.getState().loading, "the lists");
      await settled();
      expect(listed(), "THE_DELETED_CHAT_HAS_NO_ROW").toEqual(["s1"]);
      expect(draftTexts()).toEqual([]);
      // The held list, the one after the hello, and the check when there is work to check.
      expect(asked, "ONE_MORE_LIST").toBe(work === "a draft" ? 3 : 2);
    });

  for (const list of ["finished", "never asked for"] as const)
    test(`the first hello reads no list again when the opening one ${list}`, async () => {
      open();
      await task();
      if (list === "finished") await refresh();
      reads = [];
      root.connection.connect();
      last().open();
      last().deliver(hello(LOGIN));
      await until(
        () => root.stores.connection.getState().wsStatus === "connected",
        "the first connection",
      );
      await settled();
      await task();
      // A finished list is what the check itself reads again.
      expect(reads.length, "NO_EXTRA_LIST").toBe(list === "finished" ? 1 : 0);
    });

  test("Check again reads the host again, however recent the last list is", async () => {
    // The first check learns nothing about s2, so it stays open to a check.
    pages = () => ({ sessions: [{ id: "s1", title }], retainedConversations: [] });
    histories.s2 = { status: 503, body: {} };
    open();
    await refresh();
    draftFor("s2", DUE);
    root.connection.connect();
    last().open();
    last().deliver(hello(LOGIN));
    const { deletions } = root.stores;
    const validating = () => [...deletions.getState().validating];
    await until(() => validating().join() === "s2", "only the unproven chat waits");
    await task();
    // A list that still names it, then the deletion.
    bothChats();
    await refresh();
    deleteElsewhere();
    reads = [];
    await deletions.recheck();
    expect(reads.length, "CHECK_AGAIN_READS").toBe(1);
    expect(deletions.known("s2"), "DELETED_CHAT_IS_CLOSED").toBe(true);
    expect(deletions.known("s1")).toBe(false);
  });

  test("a chat missing from the fresh list is not closed without the host's own answer about it", async () => {
    bothChats();
    open();
    await refresh();
    draftFor("s2", DUE);
    deleteElsewhere();
    histories.s2 = { status: 200, body: { id: "s2", messages: [] } };
    root.connection.connect();
    last().open();
    last().deliver(hello(LOGIN));
    const { deletions } = root.stores;
    await until(() => [...deletions.getState().validating].join() === "s2", "it stays unproven");
    for (let i = 0; i < 5; i++) await task();
    expect(deletions.known("s2"), "MISSING_IS_NOT_DELETED").toBe(false);
    expect(draftTexts()).toEqual([DUE]);
  });

  test("a check after a lost connection waits for its own read", async () => {
    await firstCheck();
    await refresh();
    // A chat closed during the outage sent no frame, so only a new answer counts.
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    pages = async () => {
      await held;
      return { sessions: [{ id: "s1", title }], retainedConversations: [] };
    };
    const socket = await replacement();
    socket.deliver(hello(LOGIN));
    for (let i = 0; i < 5; i++) await task();
    expect(
      [...root.stores.deletions.getState().validating],
      "A_LOST_CONNECTION_ASKS_AGAIN",
    ).toEqual(["s1"]);
    answer();
    await settled();
  });

  test("without the capability, only a list that names this login shows a chat an earlier login kept", async () => {
    const { chat, deletions } = root.stores;
    type Hello = Parameters<typeof deletions.hello>[0];
    deletions.hello(hello("odysseus-earlier") as Hello);
    chat.getState().addUserMessage("s1", "Row past the Sirens.");
    open();
    root.connection.connect();
    last().open();
    // No complete list: a history alone does not say whose chat it is.
    pages = () => ({ sessions: null });
    histories.s1 = { status: 200, body: { id: "s1", messages: [{ role: "user" }] } };
    const { chatDeletion: _, ...older } = hello(LOGIN).capabilities;
    last().deliver({ ...hello(LOGIN), capabilities: older });
    await until(
      () => root.stores.connection.getState().wsStatus === "connected",
      "the first connection",
    );
    await deletions.recheck();
    expect([...deletions.getState().validating], "UNPROVEN_STAYS_HIDDEN").toEqual(["s1"]);
    pages = () => ({ sessions: [{ id: "s1", title }], retainedConversations: [] });
    await deletions.recheck();
    expect([...deletions.getState().validating], "PROVEN_IS_SHOWN").toEqual([]);
    expect(deletions.getState().principal).toBeNull();
    expect(root.authLock.state.getState().phase).toBe("active");
  });

  test("a replacement socket is counted once and checks chats only once it names the login", async () => {
    await connected();
    const { connection, deletions } = root.stores;
    const socket = await replacement();
    expect(connection.getState()).toMatchObject({ socketOpens: 2, awaitingFirstFrame: true });
    expect(connection.getState().wsStatus, "NOT_CONNECTED_YET").not.toBe("connected");
    expect(deletions.getState().validating.size, "NOTHING_CHECKED_YET").toBe(0);
    socket.deliver(hello(LOGIN, ["s1"]));
    expect(connection.getState()).toMatchObject({
      wsStatus: "connected",
      awaitingFirstFrame: false,
      socketOpens: 2,
    });
    expect([...deletions.getState().validating], "THE_RUNNING_CHAT_STAYS_OPEN").toEqual(["s2"]);
    await until(() => !deletions.getState().validating.size, "the other chat checked");
  });

  for (const [who, principalKey, sent] of [
    ["the same login once it is named", LOGIN, 1],
    ["no other login", "circe-login", 0],
  ] as const)
    test(`a message due at the drop goes to ${who}`, async () => {
      draftHost = snapshotHost();
      let answerSave = () => {};
      saveAnswer = new Promise((resolve) => (answerSave = resolve));
      await connected();
      const drafts = () => root.stores.drafts.getState();
      root.stores.chat.getState().setActiveSession(null);
      const id = drafts().fresh;
      drafts().edit(id, null, { text: DUE });
      drafts().createSnapshot(
        id,
        null,
        {
          snapshotId: "s-scylla",
          requestId: "r-scylla",
          text: DUE,
          files: [],
          state: "dispatched",
          createdAt: null,
          dispatch: "due",
          message: { type: "chat_message", text: DUE, requestId: "r-scylla", source: "typed" },
        },
        DUE,
      );
      const first = last();
      await until(() => draftHost!.saves.length > 0, "a save in flight");
      const socket = await replacement();
      answerSave();
      for (let i = 0; i < 5; i++) await task();
      expect([messages(first), messages(socket)], "NOT_BEFORE_THE_LOGIN").toEqual([[], []]);
      socket.deliver(hello(principalKey));
      if (sent) await until(() => messages(socket).length > 0, "the due message");
      else await until(() => root.authLock.state.getState().phase === "locked", "the lock");
      for (let i = 0; i < 5; i++) await task();
      expect(messages(socket)).toHaveLength(sent);
    });

  test("a replacement socket on another login locks the page with its own work still in it", async () => {
    let savedFor: string | null | undefined;
    let texts: string[] = [];
    root.localWork = {
      snapshotNow: async () => {
        savedFor = root.stores.connection.getState().accountKey;
        texts = Object.values(root.stores.drafts.getState().drafts).map((d) => d.text);
      },
      loginChanged() {},
      lock() {},
      dispose() {},
    } as unknown as LocalWork;
    await connected();
    const drafts = root.stores.drafts.getState();
    drafts.edit(drafts.fresh, null, { text: "Stop at Pylos." });
    const socket = await replacement();
    const before = reads.length;
    socket.deliver(hello("circe-login", ["s1"]));
    await until(() => root.authLock.state.getState().phase === "locked", "the lock");
    expect(savedFor, "SAVED_FOR_ITS_ACCOUNT").toBe(ACCOUNT);
    expect(texts, "SAVED_WITH_THE_LOGIN'S_DRAFT").toContain("Stop at Pylos.");
    expect(root.stores.connection.getState().wsStatus).toBe("disconnected");
    expect(
      socket.sent.map((frame) => frame.type),
      "NOTHING_SENT_BUT_THE_GREETING",
    ).toEqual(["client_hello"]);
    expect(socket.readyState).toBe(3);
    expect(reads.length, "NOTHING_READ_AS_THE_OTHER_LOGIN").toBe(before);
  });

  test("the list keeps its lifetime facts and hides a closed chat while every page names the login", async () => {
    open();
    await task();
    root.connection.handleServerMessage({
      type: "chat_retired",
      sessionId: "s2",
      historyOwnerIds: ["sail"],
      generation: 2,
    });
    reads = [];
    pages = (cursor) =>
      cursor
        ? { sessions: [], retainedConversations: [{ id: "oar", created_at: 2, generation: 3 }] }
        : {
            sessions: [{ id: "s1", title, generation: 4 }, { id: "s2" }],
            retainedConversations: [{ id: "sail", created_at: 1, generation: 1 }],
            retainedAfter: "sail",
          };
    await refresh();
    expect(root.stores.sessions.getState().sessions).toMatchObject([
      { id: "s1", generation: 4 },
      { id: "dialogue:oar", generation: 3 },
    ]);
    expect(reads.map((r) => r.login)).toEqual([true, true]);
  });

  test("a list page that never answers is given up at the deadline, and its request ends", async () => {
    open();
    await refresh();
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
    const deadline = new AbortController();
    Object.defineProperty(AbortSignal, "timeout", { ...descriptor, value: () => deadline.signal });
    try {
      reads = [];
      pages = () => new Promise(() => {});
      const stalled = refresh();
      await until(() => reads.length === 1, "the stalled read");
      deadline.abort(new Error("deadline"));
      await stalled;
      expect(root.stores.sessions.getState()).toMatchObject({
        refreshFailed: true,
        loading: false,
      });
      expect(titles(), "THE_LAST_LIST_STAYS").toEqual(["Winds of Aeolus"]);
      expect(reads[0]!.signal?.aborted, "THE_REQUEST_ENDS").toBe(true);
      expect(root.authLock.state.getState().phase).toBe("active");
    } finally {
      Object.defineProperty(AbortSignal, "timeout", descriptor);
    }
  });
});

describe("the list read at boot", () => {
  test("answers a refresh made as the page opens, however long that read takes", async () => {
    const held = Promise.withResolvers<void>();
    bootRead = held.promise;
    open();
    await Promise.resolve();
    const first = refresh();
    await task();
    await task();
    held.resolve();
    await first;
    expect(titles()).toEqual(["Winds of Aeolus"]);
    expect(reads.map((r) => [r.startup, r.signal?.aborted])).toEqual([[true, false]]);
  });

  test("does not answer a later refresh, which reads the host again", async () => {
    open();
    await task();
    title = "Sails of Ithaca";
    await refresh();
    expect(titles()).toEqual(["Sails of Ithaca"]);
    expect(reads.map((r) => [r.startup, r.signal?.aborted ?? false])).toEqual([
      [true, true],
      [false, false],
    ]);
    expect(root.stores.sessions.getState().warning).toBeNull();
  });
});

describe("what a connection asks for in its hello (#6278)", () => {
  const FLAG = "?explicitResume=1";
  const bootstrap = (socket: StubSocket) => socket.sent[0]!.bootstrap;
  const select = (id: string | null) => root.stores.chat.getState().setActiveSession(id);
  // Nothing of the chat is held yet, so it is asked for as a page (#6706).
  const resume = (sessionId: string) => ({
    type: "session_resume",
    sessionId,
    pageId: expect.any(String),
    limit: 100,
  });
  const inbox = ["actions", "queue"].map((view) => ({ type: "inbox_subscribe", view }));

  /** The boot socket has opened and been greeted; `meanwhile`, then the page connects. */
  async function connected(meanwhile: () => void = () => {}) {
    open();
    const boot = StubSocket.all[0]!;
    boot.open();
    boot.greet();
    expect(boot.sent, "NOTHING_BEFORE_THE_PAGE").toEqual([]);
    meanwhile();
    root.connection.connect();
    await task();
    return boot;
  }

  for (const [name, before, after, url, requests] of [
    ["the chat it restores", "s1", "s1", FLAG, [resume("s1")]],
    ["a chat selected since", null, "s1", "", [resume("s1")]],
    ["no chat once it was left", "s1", null, FLAG, undefined],
  ] as const)
    test(`the socket opened at boot is kept, and asks for ${name}`, async () => {
      select(before);
      const boot = await connected(() => select(after));
      expect(StubSocket.all).toHaveLength(1);
      expect(new URL(boot.url).search).toBe(url);
      expect(bootstrap(boot)).toEqual(requests && { principalKey: LOGIN, requests });
      const frames = boot.sent.slice(1).map((frame) => frame.type);
      expect(frames).not.toContain("session_resume");
    });

  test("a later connection asks for the login's subscriptions too, but not for another login's", async () => {
    select("s1");
    const boot = await connected();
    boot.readyState = 3;
    boot.onclose!({ code: 1006, reason: "" } as CloseEvent);
    root.connection.reconnectNow();
    const next = StubSocket.all[1]!;
    next.open();
    expect(bootstrap(next)).toEqual({ principalKey: LOGIN, requests: [resume("s1"), ...inbox] });
    // Nothing of this login's is asked of a host that greets another one.
    next.greet("circe-login");
    expect(next.sent).toHaveLength(1);
  });

  test("nothing is asked for while the account is not settled, or once it is another one", async () => {
    select("s1");
    const startup = beginStartup(root, false)!;
    root.connection.connect();
    const first = StubSocket.all[1]!;
    first.open();
    expect(bootstrap(first), "UNSETTLED").toBeUndefined();
    first.greet();
    first.readyState = 3;
    first.onclose!({ code: 1006, reason: "" } as CloseEvent);
    root.connection.reconnectNow();
    const second = StubSocket.all[2]!;
    second.open();
    expect(bootstrap(second), "GREETED_BUT_UNSETTLED").toBeUndefined();
    // Settled as this login after another one was greeted: its offers are not this one's.
    second.greet("circe-login");
    second.readyState = 3;
    second.onclose!({ code: 1006, reason: "" } as CloseEvent);
    startup.validate(ACCOUNT, LOGIN);
    probe("connected", ACCOUNT);
    root.connection.reconnectNow();
    StubSocket.all[3]!.open();
    expect(bootstrap(StubSocket.all[3]!)).toEqual({
      principalKey: LOGIN,
      requests: [resume("s1")],
    });
  });

  test("a socket opened after the account changed asks for nothing", async () => {
    select("s1");
    const boot = await connected();
    boot.readyState = 3;
    boot.onclose!({ code: 1006, reason: "" } as CloseEvent);
    probe("connected", "circe-account");
    root.connection.reconnectNow();
    StubSocket.all[1]?.open();
    expect(StubSocket.all[1] && bootstrap(StubSocket.all[1])).toBeUndefined();
  });
});
