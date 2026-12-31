/**
 * A page that met a host which deletes chats, then comes back to one that does
 * not (#3231): a rolled-back host. Its hello must still end the check that
 * hides the page's chats, but such a host can list every account's chats, so
 * only the login a chat was kept for may see it again. Real roots and their
 * real stores; only the socket and the host's answers are scripted.
 */
import { afterEach, expect, test } from "bun:test";
import type { LocalWork } from "../src/lib/local-work.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";

const target = "ithaca";
const other = "pylos";
const voice = "dialogue:oar";
const marker = "Odysseus ties the mast";

class FixtureSocket {
  static all: FixtureSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: { type: string }[] = [];
  constructor() {
    FixtureSocket.all.push(this);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw) as { type: string });
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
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

function deviceStorage(entries: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(entries));
  return {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    clear: () => data.clear(),
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
    getItem: (k) => data.get(k) ?? null,
  };
}

const hello = (principalKey: string | null, chatDeletion = false) => ({
  type: "server_hello",
  protocolRev: 5,
  ...(principalKey ? { principalKey } : {}),
  capabilities: chatDeletion ? { chatDeletion: true } : {},
});
const listing = (ids: string[]) =>
  Response.json({
    sessions: ids.filter((id) => !id.startsWith("dialogue:")).map((id) => ({ id })),
    retainedConversations: ids
      .filter((id) => id.startsWith("dialogue:"))
      .map((id) => ({ id: id.slice(9), created_at: 1 })),
  });

/** A page signed in as Odysseus on a host that deletes chats, showing one of them. */
function boot(storage: Storage | null = null, greet: unknown = hello("odysseus", true)) {
  const requests: string[] = [];
  const host = {
    /** What the host lists, whoever asks: an older one does not tell accounts apart. */
    list: (): Response | Promise<Response> => listing([target, other]),
    history: (id: string): Response | Promise<Response> => Response.json({ id, messages: [] }),
  };
  Object.defineProperty(globalThis, "WebSocket", {
    ...socketDescriptor,
    value: FixtureSocket,
  });
  const root = createBrainUiRoot({
    storage,
    ...(storage ? { storagePrefix: "harbour" } : {}),
    answerStorage: null,
    request: async (url, init) => {
      const { pathname } = new URL(url, "https://example.test");
      requests.push(`${init?.method ?? "GET"} ${pathname}`);
      if (pathname.endsWith("/sessions")) return host.list();
      if (pathname.includes("/sessions/")) return host.history(pathname.split("/").at(-1)!);
      return new Response(null, { status: 503 });
    },
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  const { chat, deletions, drafts } = root.stores;
  root.stores.connection.getState().setVpnStatus("connected");
  root.connection.connect();
  const open = () => {
    const socket = FixtureSocket.all.at(-1)!;
    socket.open();
    return socket;
  };
  let socket = open();
  if (greet) socket.deliver(greet);
  chat.getState().setActiveSession(target);
  chat.getState().addUserMessage(target, marker);
  drafts.getState().edit(drafts.getState().idFor(target), target, { text: marker });
  const down = () => socket.close();
  /** The browser's next socket, before its first frame. */
  const up = () => {
    const count = FixtureSocket.all.length;
    root.connection.reconnectNow();
    expect(FixtureSocket.all.length, "a new socket").toBeGreaterThan(count);
    return (socket = open());
  };
  return {
    root,
    host,
    requests,
    down,
    up,
    /** The socket a new sign-in opened by itself, before its first frame. */
    signedInSocket: () => (socket = open()),
    async reconnect(first: unknown) {
      down();
      up().deliver(first);
      await settle();
    },
    async say(frame: unknown) {
      socket.deliver(frame);
      await settle();
    },
    sent: () => FixtureSocket.all.flatMap((s) => s.sent),
    hidden: (key = target) => deletions.getState().validating.has(key),
    previous: (key = target) => deletions.getState().previousLogin.has(key),
    deletionCalls: () => requests.filter((r) => r.includes("/chat-deletions")),
    /** The transcript stays in memory. The draft goes with its login, as on every host. */
    kept(draft = true) {
      expect(chat.getState().buffers[target]?.messages.length).toBe(1);
      expect(Object.values(drafts.getState().drafts).map((d) => d.text)).toEqual(
        draft ? [marker] : [],
      );
    },
  };
}

for (const stored of [false, true])
  test(`the same login sees its live chat again on a host that no longer deletes chats, storage ${stored}`, async () => {
    const page = boot(stored ? deviceStorage() : null);
    await settle();
    expect(page.hidden()).toBe(false);
    await page.reconnect(hello("odysseus"));
    expect(page.hidden(), "the host still lists the chat").toBe(false);
    expect(page.previous()).toBe(false);
    page.kept();
    expect(page.deletionCalls(), "a host without the capability is asked nothing").toEqual([]);
    expect(page.root.stores.deletions.getState().principal).toBeNull();
    // Every later reconnect checks again and ends the same way.
    await page.reconnect(hello("odysseus"));
    expect(page.hidden()).toBe(false);
  });

test("a chat missing from the older host's list is found by its own history", async () => {
  const page = boot();
  await settle();
  page.host.list = () => listing([other]);
  page.host.history = (id) => Response.json({ id, messages: [{ role: "user", content: marker }] });
  await page.reconnect(hello("odysseus"));
  expect(page.hidden()).toBe(false);
  page.kept();
});

test("a kept voice chat is found among the older host's conversations", async () => {
  const page = boot();
  await settle();
  page.root.stores.trackers.getState().track(voice);
  page.host.list = () => listing([target, voice]);
  await page.reconnect(hello("odysseus"));
  expect([page.hidden(), page.hidden(voice)]).toEqual([false, false]);
});

for (const stored of [false, true])
  test(`failed reads keep the chat hidden, and Check again asks the older host, storage ${stored}`, async () => {
    const page = boot(stored ? deviceStorage() : null);
    await settle();
    page.host.list = () => new Response(null, { status: 503 });
    page.host.history = () => new Response(null, { status: 503 });
    await page.reconnect(hello("odysseus"));
    expect(page.hidden(), "a failed read proves nothing").toBe(true);
    page.kept();
    const before = page.requests.length;
    await page.root.stores.deletions.recheck();
    expect(page.requests.length, "Check again reads").toBeGreaterThan(before);
    expect(page.hidden()).toBe(true);
    page.host.list = () => listing([target]);
    await page.root.stores.deletions.recheck();
    expect(page.hidden()).toBe(false);
    expect(page.previous()).toBe(false);
  });

for (const evidence of ["list", "history"] as const)
  for (const next of ["telemachus", null])
    test(`another login never sees the kept chat, ${evidence} names it, login ${next}`, async () => {
      const page = boot();
      await settle();
      if (evidence === "history") {
        page.host.list = () => listing([]);
        page.host.history = (id) =>
          Response.json({ id, messages: [{ role: "user", content: marker }] });
      }
      await page.reconnect(hello(next));
      expect(page.hidden(), "a host that lists every account's chats proves nothing").toBe(true);
      expect(page.previous()).toBe(true);
      await page.root.stores.deletions.recheck();
      expect(page.hidden(), "nor does Check again").toBe(true);
      await page.reconnect(hello(next));
      expect(page.hidden(), "nor a second reconnect").toBe(true);
      page.kept(false);
      const { deletions } = page.root.stores;
      const own = "scylla";
      page.host.list = () => listing([target, own]);
      await deletions.validate([own]);
      expect(page.hidden(own), "a chat of this login is not held back").toBe(false);
      // The login it was kept for returns, still without the capability.
      await page.reconnect(hello("odysseus"));
      expect([page.hidden(), page.previous()]).toEqual([false, false]);
      page.kept();
      expect(page.deletionCalls()).toEqual([]);
    });

test("a chat kept through several logins still belongs to the first", async () => {
  const page = boot();
  await settle();
  await page.reconnect(hello("telemachus"));
  await page.reconnect(hello(null));
  await page.reconnect(hello("penelope"));
  expect(page.hidden()).toBe(true);
  await page.reconnect(hello("telemachus"));
  expect(page.hidden()).toBe(true);
  await page.reconnect(hello("odysseus"));
  expect(page.hidden()).toBe(false);
});

for (const stored of [false, true])
  test(`a login change between two hellos of an older host hides the chat, storage ${stored}`, async () => {
    // With storage, the page itself opened after the rollback.
    const page = stored
      ? boot(deviceStorage({ "harbour:chat-deletion-supported": "1" }), hello("odysseus"))
      : boot();
    await settle();
    if (!stored) await page.reconnect(hello("odysseus"));
    expect(page.hidden()).toBe(false);
    const epoch = page.root.stores.deletions.getState().loginEpoch;
    await page.say(hello("telemachus"));
    expect([page.hidden(), page.previous()]).toEqual([true, true]);
    expect(page.root.stores.deletions.getState().loginEpoch).toBe(epoch + 1);
  });

test("the capability returning decides for whichever login has it", async () => {
  const page = boot();
  await settle();
  await page.reconnect(hello("telemachus"));
  expect(page.hidden()).toBe(true);
  // The host tells accounts apart again. An empty history is what it says of a foreign chat.
  page.host.list = () => listing([]);
  await page.reconnect(hello("telemachus", true));
  expect(page.hidden(), "not on Telemachus's list").toBe(true);
  page.host.list = () => listing([target]);
  await page.reconnect(hello("odysseus", true));
  expect([page.hidden(), page.previous()]).toEqual([false, false]);
  page.kept();
});

test("a check answered while no socket names the login cannot show the chat, and the next hello repeats it", async () => {
  const page = boot();
  await settle();
  await page.reconnect(hello("telemachus"));
  await page.reconnect(hello("telemachus", true));
  // Telemachus's own host lists the chat: it is shared with this login after all.
  expect(page.hidden()).toBe(false);
  page.host.list = () => new Response(null, { status: 503 });
  await page.reconnect(hello("telemachus", true));
  expect(page.hidden()).toBe(true);
  page.down();
  page.host.list = () => listing([target]);
  await page.root.stores.deletions.recheck();
  expect(page.hidden(), "nobody has said who is signed in now").toBe(true);
  page.up().deliver(hello("telemachus", true));
  await settle();
  expect(page.hidden()).toBe(false);
});

test("an uncertain chat is not shown on a socket that turns out to be another login's", async () => {
  const page = boot();
  await settle();
  page.host.list = () => new Response(null, { status: 503 });
  await page.reconnect(hello("odysseus", true));
  expect(page.hidden()).toBe(true);
  page.down();
  page.host.list = () => listing([target]);
  const shown: boolean[] = [];
  const stop = page.root.stores.deletions.subscribe(() => shown.push(!page.hidden()));
  await page.root.stores.deletions.recheck();
  page.up().deliver(hello("telemachus"));
  await settle();
  stop();
  expect(shown).not.toContain(true);
});

test("a list asked for by the earlier login cannot answer for the next one", async () => {
  const page = boot();
  await settle();
  const late = Promise.withResolvers<Response>();
  page.host.list = () => late.promise;
  await page.reconnect(hello("odysseus"));
  expect(page.hidden()).toBe(true);
  page.host.list = () => new Response(null, { status: 503 });
  await page.reconnect(hello("telemachus"));
  late.resolve(listing([target]));
  await settle();
  expect(page.hidden()).toBe(true);
  page.kept(false);
});

for (const login of ["odysseus", "telemachus", null])
  test(`a chat the older host says is gone closes for good, login ${login}`, async () => {
    const page = boot();
    await settle();
    page.host.list = () => listing([]);
    page.host.history = () => Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
    await page.reconnect(hello(login));
    const { deletions, chat, drafts } = page.root.stores;
    expect(deletions.known(target)).toBe(true);
    expect(chat.getState().buffers[target]).toBeUndefined();
    expect(Object.values(drafts.getState().drafts)).toEqual([]);
    // A list from before the deletion does not bring it back.
    page.host.list = () => listing([target]);
    await page.reconnect(hello("odysseus"));
    await deletions.recheck();
    expect(deletions.known(target)).toBe(true);
    expect(chat.getState().buffers[target]).toBeUndefined();
  });

const operationId = "00000000-0000-4000-8000-000000000001";
const operationKey = `harbour:chat-deletions:v1:odysseus:${operationId}`;
const operation = JSON.stringify({
  operationId,
  requestedAt: Date.UTC(2026, 6, 12),
  device: "this device",
  target: { sessionId: target },
  expected: { backendId: "fixture", generation: 1 },
});

test("an unanswered deletion stays hidden and unasked on the older host", async () => {
  const storage = deviceStorage();
  const page = boot(storage);
  await settle();
  storage.setItem(operationKey, operation);
  const { deletions } = page.root.stores;
  for (const login of ["odysseus", "telemachus", "odysseus"]) {
    await page.reconnect(hello(login));
    await deletions.recheck();
    expect(deletions.hidden(target), login).toBe(true);
    expect(page.hidden(), login).toBe(true);
    expect(deletions.getState().operations.map((op) => op.operationId)).toEqual(
      login === "odysseus" ? [operationId] : [],
    );
  }
  expect(page.deletionCalls()).toEqual([]);
  expect(storage.getItem(operationKey)).not.toBeNull();
});

test("the rows a login keeps on the older host leave out a chat with a stored deletion", async () => {
  const storage = deviceStorage();
  const page = boot(storage);
  const { sessions, handoff } = page.root.stores;
  page.host.list = () =>
    Response.json({
      sessions: [{ id: target }, { id: other, handoffFrom: { sessionId: target, title: marker } }],
    });
  await sessions.getState().refresh();
  await settle();
  const rows = () => sessions.getState().sessions.map((s) => s.id);
  expect(rows()).toEqual([target, other]);
  expect(handoff.getState().from[other]?.sessionId).toBe(target);
  // Another login asked for it in another tab. Its handle is not shown here.
  storage.setItem(operationKey.replace("odysseus", "telemachus"), operation);
  page.host.list = () => new Response(null, { status: 503 });
  page.host.history = () => new Response(null, { status: 503 });
  await page.reconnect(hello("odysseus"));
  expect(rows()).toEqual([other]);
  expect(handoff.getState().from, "nor is it named as another chat's source").toEqual({});
});

test("a stored deletion alone tells the page its host could delete chats", async () => {
  const page = boot(deviceStorage({ [operationKey]: operation }), hello("odysseus"));
  await settle();
  const { deletions } = page.root.stores;
  expect(deletions.getState().operations.map((op) => op.operationId)).toEqual([operationId]);
  await page.say(hello("telemachus"));
  expect(deletions.getState().operations, "the next login sees no handle").toEqual([]);
  expect(deletions.hidden(target)).toBe(true);
  expect(page.deletionCalls()).toEqual([]);
});

test("a host too old to greet names no login", async () => {
  const page = boot();
  await settle();
  // Any first frame other than a hello says there will be none.
  await page.reconnect({ type: "status", sessionId: other, status: "idle" });
  expect([page.hidden(), page.previous()]).toEqual([true, true]);
  expect(page.root.stores.deletions.getState().principal).toBeNull();
  await page.reconnect(hello("odysseus"));
  expect(page.hidden()).toBe(false);
});

test("a chat begun without a named login is not shown to a later unnamed one", async () => {
  const page = boot();
  await settle();
  await page.reconnect(hello(null));
  const begun = "scylla";
  page.root.stores.trackers.getState().track(begun);
  page.host.list = () => listing([target, begun]);
  await page.reconnect(hello("odysseus"));
  expect([page.hidden(), page.hidden(begun)]).toEqual([false, true]);
  await page.reconnect(hello(null));
  expect([page.hidden(), page.hidden(begun)], "two unnamed logins can differ").toEqual([
    true,
    true,
  ]);
});

test("a page opened on the older host shows its restored chat to the first login it names", async () => {
  const page = boot(deviceStorage({ "harbour:chat-deletion-supported": "1" }), null);
  await page.root.stores.deletions.validate([target]);
  await page.say(hello("odysseus"));
  expect([page.hidden(), page.previous()]).toEqual([false, false]);
  expect(page.root.stores.deletions.getState().loginEpoch).toBe(0);
  page.kept();
});

test("a page that never met deletion is not checked at all", async () => {
  const page = boot(null, hello("odysseus"));
  await settle();
  const before = page.requests.filter((r) => r.includes("/sessions")).length;
  await page.reconnect(hello("telemachus"));
  expect(page.hidden()).toBe(false);
  expect(page.requests.filter((r) => r.includes("/sessions"))).toHaveLength(before);
});

for (const first of ["odysseus", null])
  test(`a login change on the hello that brings chat deletion hides the earlier login's chat, first ${first}`, async () => {
    const page = boot(null, hello(first));
    await settle();
    const { deletions, sessions } = page.root.stores;
    await sessions.getState().refresh();
    page.host.list = () => new Response(null, { status: 503 });
    page.host.history = () => new Response(null, { status: 503 });
    await page.reconnect(hello("telemachus", true));
    expect([page.hidden(), page.previous()], "KEPT_FOR_THE_EARLIER_LOGIN").toEqual([true, true]);
    expect(deletions.getState().loginEpoch).toBe(1);
    expect(sessions.getState().sessions).toEqual([]);
    page.host.list = () => listing([other]);
    await deletions.recheck();
    expect(page.hidden(), "nor on Telemachus's own list").toBe(true);
    page.host.list = () => listing([target]);
    await page.reconnect(hello("odysseus", true));
    expect([page.hidden(), page.previous()]).toEqual([false, false]);
  });

test("the same login on the hello that brings chat deletion is no switch", async () => {
  const page = boot(null, hello("odysseus"));
  await settle();
  const { deletions } = page.root.stores;
  const covered: boolean[] = [];
  const stop = deletions.subscribe(() => covered.push(page.previous()));
  await page.reconnect(hello("odysseus", true));
  stop();
  expect(covered, "a cover would unmount the composer in use").not.toContain(true);
  expect(page.hidden()).toBe(false);
  expect(deletions.getState().loginEpoch).toBe(0);
  page.kept();
});

test("signing out during the older host's check leaves the chat hidden for the next login", async () => {
  const page = boot();
  await settle();
  const late = Promise.withResolvers<Response>();
  page.host.list = () => late.promise;
  await page.reconnect(hello("odysseus"));
  const { deletions } = page.root.stores;
  deletions.drop();
  late.resolve(listing([target]));
  await settle();
  expect(page.hidden(), "the check ended with its login").toBe(true);
  page.host.list = () => listing([target]);
  await deletions.recheck();
  expect(page.hidden(), "nobody has signed in yet").toBe(true);
  deletions.hello(hello("telemachus") as Parameters<typeof deletions.hello>[0]);
  await settle();
  expect(page.hidden()).toBe(true);
  expect(deletions.awaitingHello()).toBe(false);
  deletions.hello(hello("odysseus") as Parameters<typeof deletions.hello>[0]);
  await settle();
  expect(page.hidden()).toBe(false);
});

test("a page disposed during the older host's check ignores its answer", async () => {
  const page = boot();
  await settle();
  const late = Promise.withResolvers<Response>();
  page.host.list = () => late.promise;
  await page.reconnect(hello("odysseus"));
  page.root.dispose();
  const sent = page.sent().length;
  late.resolve(listing([target]));
  await settle();
  expect(page.hidden()).toBe(true);
  expect(page.sent()).toHaveLength(sent);
});

/** Locks the page, then signs the same account in again: a new login each time. */
async function signInAgain(page: ReturnType<typeof boot>, restores = true) {
  const { root } = page;
  root.stores.connection.getState().setVpnStatus("connected", "ithaca-household");
  root.localWork = {
    ...{ snapshotNow: async () => {}, lock() {}, loginChanged() {}, dispose() {} },
    // What the device kept is checked, then put back into the view.
    resume: async () => {
      if (!restores) return true;
      await root.stores.deletions.validate([target], "restore");
      root.stores.chat.getState().setActiveSession(target);
      return true;
    },
  } as unknown as LocalWork;
  await root.authLock.expire();
  root.authLock.dropContext();
  expect(root.stores.chat.getState().activeSessionId, "the lock drops the view").toBeNull();
  expect(await root.authLock.signedIn("ithaca-household"), "SIGNED_IN_AGAIN").toBe(true);
  await settle();
}

for (const capable of [true, false])
  test(`the chat a new sign-in restores is not taken for the earlier login's, chat deletion ${capable}`, async () => {
    const page = boot();
    await settle();
    if (!capable) await page.reconnect(hello("odysseus"));
    const { deletions } = page.root.stores;
    const epoch = deletions.getState().loginEpoch;
    await signInAgain(page);
    expect(page.hidden(), "checked while it was restored").toBe(false);
    const covered: boolean[] = [];
    const stop = deletions.subscribe(() => covered.push(page.previous()));
    page.signedInSocket().deliver(hello("odysseus-again", capable));
    await settle();
    stop();
    expect(covered, "a cover would unmount the restored composer").not.toContain(true);
    expect(page.hidden()).toBe(false);
    expect(deletions.getState().loginEpoch).toBe(capable ? epoch : 0);
    // From here on a different login is a switch again.
    await page.reconnect(hello("telemachus"));
    expect([page.hidden(), page.previous()]).toEqual([true, true]);
  });

test("a chat held for an earlier login is this sign-in's once the device restores it", async () => {
  const page = boot();
  await settle();
  await page.reconnect(hello("telemachus"));
  expect([page.hidden(), page.previous()], "kept for Odysseus").toEqual([true, true]);
  await signInAgain(page);
  page.signedInSocket().deliver(hello("odysseus-again"));
  await settle();
  expect([page.hidden(), page.previous()]).toEqual([false, false]);
});

/** What the page lists before the new sign-in's first frame, and after it. */
const listed = (page: ReturnType<typeof boot>) =>
  page.root.stores.sessions.getState().sessions.map((s) => s.id);

/** An unanswered deletion of `target`, then the lock and the same account's return. */
async function lockWhileUnanswered(
  storage = deviceStorage(),
  before?: (page: Page) => void,
  restores = false,
) {
  const page = boot(storage);
  await settle();
  const { deletions, sessions } = page.root.stores;
  await sessions.getState().refresh();
  expect(listed(page)).toEqual([target, other]);
  before?.(page);
  const { principal } = deletions.getState();
  const answer = await deletions.submit({
    session: sessions.getState().sessions[0]!,
    owner: "Odysseus",
    login: "this device",
    principal: principal!,
    expected: { backendId: "fixture", generation: 1 },
  });
  expect(answer, "the 503 answers nothing").toBe("checking");
  expect(deletions.hidden(target)).toBe(true);
  await signInAgain(page, restores);
  return page;
}
type Page = ReturnType<typeof boot>;

for (const login of ["odysseus", "odysseus-again"])
  test(`an unanswered deletion stays out of use through the lock, back as ${login}`, async () => {
    const page = await lockWhileUnanswered();
    const { deletions, sessions } = page.root.stores;
    const calls = page.deletionCalls().length;
    // The list needs no socket, so it answers before a hello names the login.
    await sessions.getState().refresh();
    expect(deletions.hidden(target), "HIDDEN_BEFORE_THE_HELLO").toBe(true);
    expect(listed(page), "the other chat is untouched").toEqual([other]);
    expect(page.deletionCalls().length, "nothing is asked for an unnamed login").toBe(calls);
    const list = Promise.withResolvers<Response>();
    page.host.list = () => list.promise.then((r) => r.clone());
    page.signedInSocket().deliver(hello(login, true));
    await settle();
    expect(listed(page), "no row returns before this login's own list").toEqual([other]);
    list.resolve(listing([target, other]));
    await settle();
    const own = login === "odysseus";
    expect(deletions.hidden(target)).toBe(own);
    expect(listed(page)).toEqual(own ? [other] : [target, other]);
    expect(deletions.getState().operations).toHaveLength(own ? 1 : 0);
    expect(
      page.deletionCalls().slice(calls).join(),
      "only its own login asks, and only reads",
    ).toBe(own ? `GET /api/chat-deletions/${deletions.getState().operations[0]!.operationId}` : "");
    expect(page.previous()).toBe(false);
  });

test("a list asked for before the new login's hello cannot return the chat", async () => {
  const page = await lockWhileUnanswered();
  const { deletions, sessions } = page.root.stores;
  const early = Promise.withResolvers<Response>();
  const late = Promise.withResolvers<Response>();
  const answers = [early, late];
  page.host.list = () => (answers.shift() ?? late).promise.then((r) => r.clone());
  void sessions.getState().refresh();
  await settle();
  page.signedInSocket().deliver(hello("odysseus-again", true));
  await settle();
  early.resolve(listing([target, other]));
  await settle();
  expect(listed(page), "EARLIER_LIST").not.toContain(target);
  late.resolve(listing([other]));
  await settle();
  expect(listed(page)).toEqual([other]);
  expect(deletions.getState().operations).toEqual([]);
});

test("every name of the chat stays hidden through the lock", async () => {
  const page = await lockWhileUnanswered(deviceStorage(), (p) =>
    p.root.stores.deletions.bind(target, voice),
  );
  const { deletions } = page.root.stores;
  expect([deletions.hidden(target), deletions.hidden(voice), deletions.hidden(other)]).toEqual([
    true,
    true,
    false,
  ]);
});

test("a restored view of the chat stays masked until the new login's own list answers", async () => {
  const page = await lockWhileUnanswered(deviceStorage(), undefined, true);
  const { deletions } = page.root.stores;
  expect(page.hidden(), "a list before the hello proves nothing").toBe(true);
  page.host.list = () => new Response(null, { status: 503 });
  page.host.history = () => new Response(null, { status: 503 });
  page.signedInSocket().deliver(hello("odysseus-again", true));
  await settle();
  expect(page.hidden(), "nor does a failed read after it").toBe(true);
  page.host.list = () => listing([target, other]);
  await deletions.recheck();
  expect([page.hidden(), page.previous()]).toEqual([false, false]);
});

test("a second lock before any hello still hides the chat", async () => {
  const page = await lockWhileUnanswered();
  await signInAgain(page, false);
  await page.root.stores.sessions.getState().refresh();
  expect(listed(page)).toEqual([other]);
});

test("a deletion another tab stored while this page was locked is hidden from the start", async () => {
  const storage = deviceStorage();
  const page = boot(storage);
  await settle();
  storage.setItem(operationKey, operation);
  await signInAgain(page, false);
  await page.root.stores.sessions.getState().refresh();
  expect(page.root.stores.deletions.hidden(target)).toBe(true);
  expect(listed(page)).toEqual([other]);
});
