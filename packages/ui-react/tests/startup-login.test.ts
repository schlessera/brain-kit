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
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  close() {}
}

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
