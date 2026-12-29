// What ends a verified login, and which refresh may use the list read at boot
// (#6276). The real root, stores and lock run against a stub socket and fetch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import type { LocalWork } from "../src/lib/local-work.js";
import type { VpnStatus } from "../src/stores/connection-store.js";
import { beginStartup, keepsAccount, verifiedLogin } from "../src/ws-client/startup.js";

const ACCOUNT = "odysseus-account";
const LOGIN = "odysseus-login";
const ORIGIN = "http://ithaca.test";

class StubSocket {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  open() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  greet(principalKey = LOGIN) {
    const hello = {
      type: "server_hello",
      protocolRev: 5,
      capabilities: { helloBootstrap: true, inbox: true },
      principalKey,
    };
    this.onmessage?.({ data: JSON.stringify(hello) } as MessageEvent);
  }
}
let sockets: StubSocket[] = [];

let saved: [string, PropertyDescriptor | undefined][] = [];
let reads: { startup: boolean; signal?: AbortSignal | null }[] = [];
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
  sockets = [];
  bootRead = undefined;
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
    if (url.pathname !== "/api/sessions") return Response.json({ contentRenderers: [] });
    const startup = new Headers(init?.headers).has("x-brain-startup");
    reads.push({ startup, signal: init?.signal });
    const answer = Response.json(
      { sessions: [{ id: "s1", title }], retainedConversations: [] },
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
  const bootstrap = (socket: StubSocket) => JSON.parse(socket.sent[0]!).bootstrap;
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
    const boot = sockets[0]!;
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
      expect(sockets).toHaveLength(1);
      expect(new URL(boot.url).search).toBe(url);
      expect(bootstrap(boot)).toEqual(requests && { principalKey: LOGIN, requests });
      const frames = boot.sent.slice(1).map((raw) => JSON.parse(raw).type);
      expect(frames).not.toContain("session_resume");
    });

  test("a later connection asks for the login's subscriptions too, but not for another login's", async () => {
    select("s1");
    const boot = await connected();
    boot.readyState = 3;
    boot.onclose!({ code: 1006, reason: "" } as CloseEvent);
    root.connection.reconnectNow();
    const next = sockets[1]!;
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
    const first = sockets[1]!;
    first.open();
    expect(bootstrap(first), "UNSETTLED").toBeUndefined();
    first.greet();
    first.readyState = 3;
    first.onclose!({ code: 1006, reason: "" } as CloseEvent);
    root.connection.reconnectNow();
    const second = sockets[2]!;
    second.open();
    expect(bootstrap(second), "GREETED_BUT_UNSETTLED").toBeUndefined();
    // Settled as this login after another one was greeted: its offers are not this one's.
    second.greet("circe-login");
    second.readyState = 3;
    second.onclose!({ code: 1006, reason: "" } as CloseEvent);
    startup.validate(ACCOUNT, LOGIN);
    probe("connected", ACCOUNT);
    root.connection.reconnectNow();
    sockets[3]!.open();
    expect(bootstrap(sockets[3]!)).toEqual({ principalKey: LOGIN, requests: [resume("s1")] });
  });

  test("a socket opened after the account changed asks for nothing", async () => {
    select("s1");
    const boot = await connected();
    boot.readyState = 3;
    boot.onclose!({ code: 1006, reason: "" } as CloseEvent);
    probe("connected", "circe-account");
    root.connection.reconnectNow();
    sockets[1]?.open();
    expect(sockets[1] && bootstrap(sockets[1])).toBeUndefined();
  });
});
