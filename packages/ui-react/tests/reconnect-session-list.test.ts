/**
 * The session list across a reconnect (#3231). The same login keeps its rows
 * until the next read answers: a failed or slow read must not empty the pane.
 * A read begun on the earlier connection can no longer change them, a chat the
 * host says is gone leaves at once, and once the page has met chat deletion
 * another login's rows never stay. Real roots and their real stores; only the socket and the host are scripted.
 */
import { afterEach, expect, test } from "bun:test";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";

class FixtureSocket {
  static all: FixtureSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  constructor() {
    FixtureSocket.all.push(this);
  }
  send() {}
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
}

const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
const roots: BrainUiRoot[] = [];
afterEach(() => {
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    FixtureSocket.all = [];
    Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
  }
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const hello = (principalKey: string | null, chatDeletion: boolean) => ({
  type: "server_hello",
  protocolRev: 5,
  ...(principalKey ? { principalKey } : {}),
  capabilities: chatDeletion ? { chatDeletion: true } : {},
});
type Row = { id: string; title: string; handoffFrom?: { sessionId: string; title: string } };
const ithaca: Row = { id: "ithaca", title: "Winds of Aeolus" };
const pylos: Row = {
  id: "pylos",
  title: "Nestor's advice",
  handoffFrom: { sessionId: "ithaca", title: "Winds of Aeolus" },
};
const listing = (rows: Row[], retained: object = {}) =>
  Response.json({ sessions: rows, ...retained });
const down = () => new Response(null, { status: 503 });

async function boot(chatDeletion: boolean, login: string | null = "odysseus") {
  const host = {
    list: (_cursor: string | null): Response | Promise<Response> => listing([ithaca, pylos]),
    history: (id: string): Response | Promise<Response> => Response.json({ id, messages: [] }),
    lists: 0,
  };
  Object.defineProperty(globalThis, "WebSocket", { ...socketDescriptor, value: FixtureSocket });
  const root = createBrainUiRoot({
    storage: null,
    answerStorage: null,
    request: async (url) => {
      const { pathname, searchParams } = new URL(url, "https://example.test");
      if (pathname.endsWith("/sessions")) {
        host.lists++;
        return host.list(searchParams.get("retainedAfter"));
      }
      if (pathname.includes("/sessions/")) return host.history(pathname.split("/").at(-1)!);
      return down();
    },
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  const { sessions, handoff, deletions } = root.stores;
  root.stores.connection.getState().setVpnStatus("connected");
  root.connection.connect();
  const greet = (first: unknown) => {
    const socket = FixtureSocket.all.at(-1)!;
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify(first) } as MessageEvent);
  };
  greet(hello(login, chatDeletion));
  await sessions.getState().refresh();
  await settle();
  const page = {
    root,
    host,
    deletions,
    refresh: () => sessions.getState().refresh(),
    rows: () => sessions.getState().sessions.map((s) => s.id),
    links: () => Object.keys(handoff.getState().from),
    /** What the pane shows: rows, or a placeholder that depends on `loading`. */
    pane: () => {
      const { sessions: rows, loading, warning } = sessions.getState();
      return { rows: rows.map((s) => s.id), loading, warning };
    },
    /** Returns as soon as the first frame was handled, before any answer. */
    reconnect(first: unknown) {
      FixtureSocket.all.at(-1)!.close();
      const count = FixtureSocket.all.length;
      root.connection.reconnectNow();
      expect(FixtureSocket.all.length, "a new socket").toBe(count + 1);
      greet(first);
    },
  };
  expect(page.pane()).toEqual({ rows: ["ithaca", "pylos"], loading: false, warning: null });
  expect(page.links()).toEqual(["pylos"]);
  return page;
}
const RETRY = "Could not refresh sessions. Please retry.";

// `rolled back`: the page met chat deletion, the host it returns to lacks it.
for (const [name, before, after] of [
  ["with chat deletion", true, true],
  ["without chat deletion", false, false],
  ["rolled back", true, false],
  ["upgraded", false, true],
] as const) {
  test(`the same login keeps its rows and links through a failed read, ${name}`, async () => {
    const page = await boot(before);
    page.host.list = down;
    page.reconnect(hello("odysseus", after));
    expect(page.rows(), "at the hello").toEqual(["ithaca", "pylos"]);
    expect(page.links()).toEqual(["pylos"]);
    await settle();
    await page.refresh();
    expect(page.pane()).toEqual({ rows: ["ithaca", "pylos"], loading: false, warning: RETRY });
    expect(page.links()).toEqual(["pylos"]);
    page.host.list = () => listing([pylos]);
    await page.refresh();
    expect(page.pane()).toEqual({ rows: ["pylos"], loading: false, warning: null });
  });
}

/** Every row and link the page shows from now on. The links settle within the
 * hello, one store after another, so `links` starts once it was handled. */
function watch({ root }: Awaited<ReturnType<typeof boot>>) {
  const shown: string[] = [];
  const { sessions, handoff } = root.stores;
  const stops = [sessions.subscribe((s) => shown.push(...s.sessions.map((r) => r.id)))];
  return {
    links: () => void stops.push(handoff.subscribe((s) => shown.push(...Object.keys(s.from)))),
    stop() {
      for (const stop of stops) stop();
      return shown;
    },
  };
}

// A page that has met chat deletion, before the switch or with it.
for (const [name, before, after, first, next] of [
  ["with chat deletion", true, true, "odysseus", "telemachus"],
  ["rolled back", true, false, "odysseus", "telemachus"],
  ["rolled back to a host that names no login", true, false, "odysseus", null],
  ["upgraded", false, true, "odysseus", "telemachus"],
  ["upgraded from a host that named no login", false, true, null, "telemachus"],
] as const) {
  test(`another login's rows never stay, ${name}`, async () => {
    const page = await boot(before, first);
    page.host.list = down;
    const seen = watch(page);
    page.reconnect(hello(next, after));
    expect([page.rows(), page.links()], "AT_THE_HELLO").toEqual([[], []]);
    seen.links();
    await settle();
    await page.refresh();
    expect(seen.stop(), "a failed read brings nothing back").toEqual([]);
    expect(page.pane()).toEqual({ rows: [], loading: false, warning: RETRY });
    page.host.list = () => listing([{ id: "sparta", title: "Menelaus remembers" }]);
    await page.refresh();
    expect(page.pane()).toEqual({ rows: ["sparta"], loading: false, warning: null });
  });

  test(`the new login's list is asked for at once, and no earlier read answers for it, ${name}`, async () => {
    const page = await boot(before, first);
    const slow = Promise.withResolvers<Response>();
    page.host.list = () => slow.promise.then((r) => r.clone());
    void page.refresh();
    await settle();
    const seen = watch(page);
    page.host.list = () => listing([]);
    page.reconnect(hello(next, after));
    expect(page.pane(), "not an empty account yet").toEqual({
      rows: [],
      loading: true,
      warning: null,
    });
    seen.links();
    slow.resolve(listing([ithaca, pylos]));
    await settle();
    expect(page.pane()).toEqual({ rows: [], loading: false, warning: null });
    expect(seen.stop()).toEqual([]);
  });
}

// Not a promise of this page: without chat deletion on either side it keeps
// the earlier login's rows until the next read, as it did before #3231.
test("a page that never met chat deletion replaces another login's rows with its next list only", async () => {
  const page = await boot(false);
  const { lists } = page.host;
  page.host.list = down;
  page.reconnect(hello("telemachus", false));
  await settle();
  expect([page.rows(), page.links()]).toEqual([["ithaca", "pylos"], ["pylos"]]);
  expect(page.host.lists, "the hello asks for no list").toBe(lists);
  page.host.list = () => listing([{ id: "sparta", title: "Menelaus remembers" }]);
  await page.refresh();
  expect([page.rows(), page.links()]).toEqual([["sparta"], []]);
});

test("a reconnect during a slow read keeps the rows, says it is loading, and drops that read's answer", async () => {
  const page = await boot(true);
  const slow = Promise.withResolvers<Response>();
  page.host.list = () => slow.promise.then((r) => r.clone());
  const old = page.refresh();
  await settle();
  const fresh = Promise.withResolvers<Response>();
  page.host.list = () => fresh.promise.then((r) => r.clone());
  page.reconnect(hello("odysseus", true));
  expect(page.pane()).toEqual({ rows: ["ithaca", "pylos"], loading: true, warning: null });
  const names: string[] = [];
  const stop = page.root.stores.sessions.subscribe((s) =>
    names.push(...s.sessions.map((r) => r.title ?? "")),
  );
  slow.resolve(listing([{ id: "ithaca", title: "Read before the drop" }]));
  await old;
  await settle();
  expect(page.pane()).toEqual({ rows: ["ithaca", "pylos"], loading: true, warning: null });
  fresh.resolve(listing([ithaca]));
  await settle();
  stop();
  expect(names).not.toContain("Read before the drop");
  expect(page.pane()).toEqual({ rows: ["ithaca"], loading: false, warning: null });
});

test("a slow read that fails after the reconnect leaves no warning of its own", async () => {
  const page = await boot(true);
  const slow = Promise.withResolvers<Response>();
  page.host.list = () => slow.promise.then((r) => r.clone());
  const old = page.refresh();
  await settle();
  const fresh = Promise.withResolvers<Response>();
  page.host.list = () => fresh.promise.then((r) => r.clone());
  page.reconnect(hello("odysseus", true));
  slow.resolve(down());
  await old;
  await settle();
  expect(page.pane()).toEqual({ rows: ["ithaca", "pylos"], loading: true, warning: null });
  fresh.resolve(down());
  await settle();
  expect(page.pane()).toEqual({ rows: ["ithaca", "pylos"], loading: false, warning: RETRY });
});

test("the later pages of a walk begun before the reconnect change nothing", async () => {
  const page = await boot(true);
  const second = Promise.withResolvers<Response>();
  const retained = (id: string, after?: string) => ({
    retainedConversations: [{ id, created_at: 1 }],
    ...(after ? { retainedAfter: after } : {}),
  });
  page.host.list = (cursor) =>
    cursor ? second.promise.then((r) => r.clone()) : listing([ithaca], retained("oar", "next"));
  const old = page.refresh();
  await settle();
  page.host.list = down;
  page.reconnect(hello("odysseus", true));
  second.resolve(listing([], retained("mast")));
  await old;
  await settle();
  expect(page.pane()).toEqual({ rows: ["ithaca", "pylos"], loading: false, warning: RETRY });
});

test("a chat deleted while the page was away leaves the kept rows without a new list", async () => {
  const page = await boot(true);
  page.host.list = down;
  page.host.history = (id) =>
    id === "ithaca"
      ? Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 })
      : Response.json({ id, messages: [] });
  page.reconnect(hello("odysseus", true));
  await settle();
  expect(page.deletions.known("ithaca")).toBe(true);
  expect(page.rows()).toEqual(["pylos"]);
  expect(page.links(), "no link names it either").toEqual([]);
  page.host.list = () => listing([ithaca, pylos]);
  await page.refresh();
  expect(page.rows(), "nor does an older list").toEqual(["pylos"]);
});

test("a frame before any hello names no login, so no rows stay", async () => {
  const page = await boot(true);
  page.host.list = down;
  page.reconnect({ type: "status", sessionId: "pylos", status: "idle" });
  expect([page.rows(), page.links()]).toEqual([[], []]);
  await settle();
  expect(page.rows()).toEqual([]);
});

test("a disposed page takes no list", async () => {
  const page = await boot(true);
  const slow = Promise.withResolvers<Response>();
  page.host.list = () => slow.promise.then((r) => r.clone());
  page.reconnect(hello("odysseus", true));
  await settle();
  page.root.dispose();
  const { lists } = page.host;
  slow.resolve(listing([{ id: "scylla", title: "Between two cliffs" }]));
  await settle();
  expect(page.rows()).not.toContain("scylla");
  expect(page.host.lists).toBe(lists);
});
