import { afterEach, describe, expect, test } from "bun:test";
import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.ts";
import type { ComposerSnapshot } from "../src/stores/draft-state.ts";
import { SESSION, snapshotHost } from "./snapshot-host.ts";

// A dropped socket can come back as another login: the page only learns which
// from the new socket's first frame. Until that frame is applied, nothing of
// the earlier login may be sent or saved. Odysseus fixtures only.

class FixtureSocket {
  static last: FixtureSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: ClientMessage[] = [];
  constructor() {
    FixtureSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw) as ClientMessage);
  }
  close() {
    // As a browser does: a closed socket closes once.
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
  messages() {
    return this.sent.filter((f) => f.type === "chat_message");
  }
}

const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
const roots: BrainUiRoot[] = [];
afterEach(() => {
  try {
    for (const r of roots.splice(0)) r.dispose();
  } finally {
    Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
  }
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const WORDS = "Row past the Sirens.";
/** Each fixture login and the account the host names for it. */
const ACCOUNTS: Record<string, string> = {
  odysseus: "account-ithaca",
  "odysseus-again": "account-ithaca",
  penelope: "account-weaver",
};
interface HostOptions {
  chatDeletion?: boolean;
}

function boot() {
  /** Every account has its own drafts on the host. */
  const hosts = new Map<string, ReturnType<typeof snapshotHost>>();
  const hostOf = (account: string) => {
    let host = hosts.get(account);
    if (!host) hosts.set(account, (host = snapshotHost()));
    return host;
  };
  /** Whose cookie the browser holds, and every draft call made with it. */
  let cookie = "odysseus";
  const calls: { cookie: string; call: string }[] = [];
  let hold: Promise<void> | null = null;
  let probes = 0;
  const request = async (url: string, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(url, "http://localhost");
    if (pathname === "/api/vpn-check") {
      probes++;
      return Response.json({ vpn: true, accountKey: ACCOUNTS[cookie] });
    }
    if (pathname === "/api/sessions")
      return Response.json({
        sessions: ACCOUNTS[cookie] === "account-ithaca" ? [{ id: SESSION }] : [],
      });
    if (pathname.startsWith("/api/drafts"))
      calls.push({ cookie, call: `${init?.method ?? "GET"} ${pathname}` });
    const response = await hostOf(ACCOUNTS[cookie]!).request(url, init);
    if (hold && init?.method === "PUT") await hold;
    return response;
  };
  globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket;
  const ui = createBrainUiRoot({
    storage: null,
    request,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(ui);
  ui.stores.connection.getState().setVpnStatus("connected", ACCOUNTS.odysseus!);
  ui.connection.connect();
  const hello = (principalKey: string | undefined, options: HostOptions = {}) => ({
    type: "server_hello",
    protocolRev: 5,
    ...(principalKey ? { principalKey } : {}),
    capabilities: {
      sessionDrafts: true,
      chatRequestAck: true,
      composerFiles: true,
      sessionRecovery: true,
      ...(options.chatDeletion === false ? {} : { chatDeletion: true }),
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
  });
  /** The next socket, opened by the browser; nothing has been received on it yet. */
  async function reconnect(as: string) {
    cookie = as;
    const old = FixtureSocket.last;
    ui.connection.reconnectNow();
    // A dropped socket also comes back by itself, and may be connecting already.
    await until(() => FixtureSocket.last !== old || old?.readyState === 0, "a new socket");
    FixtureSocket.last!.open();
    await settle();
    return FixtureSocket.last!;
  }
  return {
    ui,
    calls,
    hello,
    reconnect,
    probes: () => probes,
    signInElsewhere: (as: string) => (cookie = as),
    drafts: () => ui.stores.drafts.getState(),
    holdSaves() {
      let release!: () => void;
      hold = new Promise<void>((resolve) => (release = resolve));
      return () => {
        hold = null;
        release();
      };
    },
  };
}
type Page = ReturnType<typeof boot>;

const snapshot: ComposerSnapshot = {
  snapshotId: "s-sirens",
  requestId: "r-sirens",
  text: WORDS,
  files: [],
  state: "dispatched",
  createdAt: null,
  dispatch: "due",
  message: { type: "chat_message", text: WORDS, requestId: "r-sirens", source: "typed" },
};

/** Send pressed in a new chat; the socket drops while its save is out, and the save lands. */
async function dueAtReconnect(page: Page, options: HostOptions = {}) {
  const first = FixtureSocket.last!;
  first.open();
  first.deliver(page.hello("odysseus", options));
  await settle();
  const id = page.drafts().fresh;
  const release = page.holdSaves();
  page.drafts().edit(id, null, { text: WORDS });
  page.drafts().createSnapshot(id, null, snapshot, WORDS);
  await until(() => page.calls.some((c) => c.call.startsWith("PUT")), "a save in flight");
  first.close();
  release();
  await settle();
  expect(first.messages(), "the first socket closed before the message was due").toEqual([]);
  return id;
}

const foreign = (page: Page) =>
  page.calls.filter((c) => c.cookie !== "odysseus" && !c.call.startsWith("GET"));

describe("a message due when the socket comes back", () => {
  for (const chatDeletion of [true, false]) {
    const kind = chatDeletion ? "" : ", on a host without chat deletion";

    test(`goes out once for the same login${kind}`, async () => {
      const page = boot();
      await dueAtReconnect(page, { chatDeletion });
      const socket = await page.reconnect("odysseus");
      expect(socket.messages(), "not before the host says who is signed in").toEqual([]);
      socket.deliver(page.hello("odysseus", { chatDeletion }));
      await until(() => socket.messages().length > 0, "the due message");
      await settle();
      expect(socket.messages()).toMatchObject([{ text: WORDS, requestId: "r-sirens" }]);
    });

    for (const next of ["penelope", undefined])
      test(`never goes to another login (${next ?? "unnamed"})${kind}`, async () => {
        const page = boot();
        const id = await dueAtReconnect(page, { chatDeletion });
        const socket = await page.reconnect("penelope");
        socket.deliver(page.hello(next, { chatDeletion }));
        await settle();
        expect(socket.messages()).toEqual([]);
        expect(page.drafts().drafts[id]).toBeUndefined();
        expect(foreign(page)).toEqual([]);
        // The first login again: its message is there, and leaves once.
        socket.close();
        const back = await page.reconnect("odysseus");
        back.deliver(page.hello("odysseus", { chatDeletion }));
        await until(() => back.messages().length > 0, "the due message, on its own login");
        await settle();
        expect(back.messages()).toMatchObject([{ text: WORDS, requestId: "r-sirens" }]);
      });
  }

  test("waits for the account check when the same person signed in again", async () => {
    const page = boot();
    await dueAtReconnect(page);
    const socket = await page.reconnect("odysseus-again");
    expect(socket.messages()).toEqual([]);
    socket.deliver(page.hello("odysseus-again"));
    await until(() => socket.messages().length > 0, "the due message, once the account is known");
    await settle();
    expect(page.probes()).toBeGreaterThan(0);
    expect(socket.messages()).toMatchObject([{ text: WORDS, requestId: "r-sirens" }]);
  });

  test("an unsaved draft of the same person is saved while the page is hidden", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
    const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
    Object.defineProperty(globalThis, "document", { configurable: true, value: tab });
    try {
      const page = boot();
      const first = FixtureSocket.last!;
      first.open();
      first.deliver(page.hello("odysseus"));
      await settle();
      const id = page.drafts().fresh;
      first.close();
      page.signInElsewhere("penelope");
      page.drafts().edit(id, null, { text: WORDS });
      tab.visibilityState = "hidden";
      tab.dispatchEvent(new Event("visibilitychange"));
      page.calls.length = 0;
      const socket = await page.reconnect("odysseus-again");
      socket.deliver(page.hello("odysseus-again"));
      await until(
        () => page.calls.some((c) => c.call === `PUT /api/drafts/${id}`),
        "the save, with the page still hidden",
      );
      expect(page.calls.filter((c) => c.call === "GET /api/drafts")).toEqual([]);
      tab.visibilityState = "visible";
      tab.dispatchEvent(new Event("visibilitychange"));
      await until(
        () => page.calls.some((c) => c.call === "GET /api/drafts"),
        "the list, once the page is shown",
      );
    } finally {
      for (const r of roots.splice(0)) r.dispose();
      if (descriptor) Object.defineProperty(globalThis, "document", descriptor);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });

  test("stays with its login when an account poll answers before the new socket does", async () => {
    const page = boot();
    const id = await dueAtReconnect(page);
    page.signInElsewhere("penelope");
    page.ui.stores.connection.getState().setVpnStatus("connected", ACCOUNTS.penelope!);
    const socket = await page.reconnect("penelope");
    socket.deliver(page.hello("penelope"));
    await settle();
    expect(page.probes(), "the new login's account is asked for").toBeGreaterThan(0);
    expect(socket.messages()).toEqual([]);
    expect(page.drafts().drafts[id], "it is not the new account's work").toBeUndefined();
    expect(foreign(page)).toEqual([]);
    socket.close();
    const back = await page.reconnect("odysseus");
    back.deliver(page.hello("odysseus"));
    await until(() => back.messages().length > 0, "the due message, on its own login");
    expect(back.messages()).toHaveLength(1);
    expect(page.ui.stores.connection.getState().accountKey).toBe(ACCOUNTS.odysseus!);
  });

  test("stays held on a host too old to say who is signed in", async () => {
    const page = boot();
    const id = await dueAtReconnect(page);
    const socket = await page.reconnect("penelope");
    socket.deliver({ type: "status", status: "idle" });
    await settle();
    expect(page.ui.stores.connection.getState().wsStatus, "its first frame connects").toBe(
      "connected",
    );
    expect(socket.messages()).toEqual([]);
    expect(page.drafts().drafts[id]).toBeUndefined();
    expect(foreign(page)).toEqual([]);
    socket.close();
    const back = await page.reconnect("odysseus");
    back.deliver(page.hello("odysseus"));
    await until(() => back.messages().length > 0, "the due message, on its own login");
    expect(back.messages()).toHaveLength(1);
  });
});

test("a page no host has named a login on connects as the socket opens", async () => {
  const page = boot();
  const socket = FixtureSocket.last!;
  socket.open();
  expect(page.ui.stores.connection.getState().wsStatus).toBe("connected");
  socket.deliver(page.hello(undefined));
  socket.close();
  await page.reconnect("odysseus");
  expect(page.ui.stores.connection.getState().wsStatus).toBe("connected");
});

describe("a draft saved while the socket is down", () => {
  async function typedOffline(page: Page) {
    const first = FixtureSocket.last!;
    first.open();
    first.deliver(page.hello("odysseus"));
    first.deliver({ type: "session_info", sessionId: SESSION, isNew: false });
    await settle();
    first.close();
    const ids = [page.drafts().fresh, page.drafts().idFor(SESSION)];
    page.calls.length = 0;
    return (as: string) => {
      page.signInElsewhere(as);
      page.drafts().edit(ids[0]!, null, { text: WORDS });
      page.drafts().edit(ids[1]!, SESSION, { text: "Hold the course." });
      return ids;
    };
  }
  const saved = (page: Page) =>
    page.calls.filter((c) => c.call.startsWith("PUT")).map((c) => c.call.split("/").at(-1)!);

  test("reaches the same account over HTTP", async () => {
    const page = boot();
    const type = await typedOffline(page);
    const ids = type("odysseus");
    await until(() => saved(page).length === 2, "both saves");
    expect(saved(page).sort()).toEqual([...ids].sort() as string[]);
  });

  test("waits when the browser is signed in as another account", async () => {
    const page = boot();
    const type = await typedOffline(page);
    const before = page.probes();
    const ids = type("penelope");
    await until(() => page.probes() > before, "the account check a save makes first");
    await settle();
    expect(page.calls, "neither a read nor a save under the other account").toEqual([]);
    const socket = await page.reconnect("odysseus");
    socket.deliver(page.hello("odysseus"));
    await until(() => new Set(saved(page)).size === 2, "both saves, on their own login");
    expect(new Set(saved(page))).toEqual(new Set(ids));
    expect(page.calls.every((c) => c.cookie === "odysseus")).toBe(true);
  });
});
