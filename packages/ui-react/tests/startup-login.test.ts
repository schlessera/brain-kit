// What ends a verified login, and which refresh may use the list read at boot
// (#6276). The real root, stores and lock run against a stub socket and fetch.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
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
  sent: { type: string }[] = [];
  constructor() {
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
    this.sent.push(JSON.parse(raw) as { type: string });
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
}

let saved: [string, PropertyDescriptor | undefined][] = [];
let reads: { startup: boolean; login: boolean; signal?: AbortSignal | null }[] = [];
let pages: ((cursor: string | null) => object | Promise<object>) | undefined;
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
  setSystemTime();
  root.dispose();
  for (const [name, before] of saved.reverse())
    if (before) Object.defineProperty(globalThis, name, before);
    else Reflect.deleteProperty(globalThis, name);
  saved = [];
});

const probe = (status: VpnStatus, key?: string) =>
  root.stores.connection.getState().setVpnStatus(status, key);
const titles = () => root.stores.sessions.getState().sessions.map((s) => s.title);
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
  async function firstCheck(between = () => {}) {
    open();
    await refresh();
    reads = [];
    between();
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

  test("the list read at boot answers the first check, and only that one", async () => {
    await firstCheck();
    expect(reads, "NO_SECOND_READ").toEqual([]);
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

  test("a boot list still on its way answers the first check when it arrives", async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await firstCheck(() => {
      pages = async () => {
        await held;
        return { sessions: [{ id: "s1", title }], retainedConversations: [] };
      };
      void refresh();
      setTimeout(answer, 20);
    });
    expect(reads.length, "ONE_READ_FOR_BOTH").toBe(1);
  });

  test("a list read long before the first connection does not answer its check", async () => {
    await firstCheck(() => setSystemTime(Date.now() + 10_001));
    expect(reads.length, "AN_OLD_LIST_ASKS_AGAIN").toBe(1);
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
