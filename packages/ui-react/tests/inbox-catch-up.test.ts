/**
 * Inbox catch-up (#6278): a page that continues a view from what it holds ends
 * where one that reads a whole snapshot ends. The shipped store, stream and
 * socket handlers answer two pages with the same past: one declares
 * `inboxCatchUp`, one does not.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type {
  ClientInboxSubscribe,
  InboxActionItem,
  InboxCatchUp,
  InboxView,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { createStaticBackendRegistry } from "../../ui-server/src/agent/backend.js";
import { createUiDb } from "../../ui-server/src/db/client.js";
import { createPrincipal } from "../../ui-server/src/db/principals.js";
import { createInboxStore as createHostStore } from "../../ui-server/src/inbox/store.js";
import { createInboxStream } from "../../ui-server/src/inbox/stream.js";
import { createWsHandlers } from "../../ui-server/src/ws/connection.js";
import { WsHost } from "../../ui-server/src/ws/host.js";
import { createSessionCatalog } from "../../ui-server/src/ws/session-catalog.js";
import { makeFakeBackend } from "../../ui-server/tests/helpers/fake-backend.js";
import { createInboxStore } from "../src/stores/inbox-state.js";

const NOW = Date.UTC(2026, 6, 12, 9);
let db: Database;
let store: ReturnType<typeof createHostStore>;
let stream: ReturnType<typeof createInboxStream>;
let host: WsHost;

function boot() {
  stream = createInboxStream(store, db);
  const backend = makeFakeBackend({ id: "fake" });
  host = new WsHost({
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    inbox: stream,
  });
}
function shutdown() {
  host.close();
  stream.close();
}
beforeEach(() => {
  db = createUiDb(":memory:");
  store = createHostStore(db, { now: () => NOW });
  boot();
});
afterEach(() => {
  shutdown();
  db.close();
});

const odysseus = () =>
  createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 });

/** One device: its mirror survives its sockets. */
function page(principal: ReturnType<typeof odysseus>, catchUp: boolean) {
  const inbox = createInboxStore();
  let frames: ServerMessage[] = [];
  let socket: ReturnType<typeof createWsHandlers> | null = null;
  let ws: { raw: object; send(data: string): void; close(): void };
  /** Chunks past this many are lost with the socket. */
  let room = Infinity;
  const post = (msg: object) =>
    socket!.onMessage(new MessageEvent("message", { data: JSON.stringify(msg) }), ws);
  const subscribe = (view: InboxView, fresh = false) =>
    post({
      type: "inbox_subscribe",
      view,
      ...(catchUp && !fresh ? inbox.getState().continuation(view) : {}),
    } satisfies ClientInboxSubscribe);
  return {
    inbox,
    subscribe,
    /** Connect and subscribe; `between` runs after the first view is answered. */
    async connect(between: () => unknown = () => {}, frameRoom = Infinity) {
      frames = [];
      room = frameRoom;
      ws = {
        raw: {},
        close() {},
        send(data) {
          const parsed = parseServerMessage(data);
          if (!parsed.ok) throw new Error(parsed.error);
          const { message } = parsed;
          if (!message.type.startsWith("inbox_") || room-- <= 0) return;
          frames.push(message);
          const state = inbox.getState();
          if (message.type === "inbox_snapshot") state.applySnapshot(message);
          else if (message.type === "inbox_delta") state.applyDelta(message);
          else if (message.type === "inbox_catch_up" && !state.applyCatchUp(message))
            subscribe(message.view, true);
        },
      };
      socket = createWsHandlers(host, principal);
      inbox.getState().setSupported(true);
      post({
        type: "client_hello",
        protocolRev: 5,
        capabilities: catchUp ? { inboxCatchUp: true } : {},
      });
      subscribe("actions");
      // Each frame is dispatched in a task of its own.
      await Bun.sleep(0);
      await between();
      subscribe("queue");
      await Bun.sleep(0);
      stream.pump();
      return frames.map((frame) => frame.type);
    },
    /** Only `frames` more arrive. */
    lose(frames: number) {
      room = frames;
    },
    drop() {
      socket!.onClose({ code: 1006, reason: "" } as CloseEvent, ws);
      inbox.getState().connectionLost();
    },
    shown() {
      const { items, threads, inFlight, outcomes, changes, views, online } = inbox.getState();
      return { items, threads, inFlight, outcomes, changes, views, online };
    },
  };
}
/** Both kinds of page, with the same principal and the same past. */
function pages() {
  const principal = odysseus();
  const both = [page(principal, true), page(principal, false)] as const;
  return {
    continued: both[0],
    whole: both[1],
    async each(run: (p: (typeof both)[number]) => unknown) {
      for (const p of both) await run(p);
    },
    same() {
      expect(both[0].shown()).toEqual(both[1].shown());
      expect(both[0].shown().online).toBe(true);
    },
  };
}

const ingest = (id: string) =>
  store.ingest({
    threadId: `thread-${id}`,
    itemId: `item-${id}`,
    dedupKey: `dedup-${id}`,
    stagingId: `staging-${id}`,
    source: "share",
    stakes: 2,
    expiresAt: NOW + 86_400_000,
  });
const decide = (id: string, threadId: string, detail = "Keep a reversible copy.") =>
  store.commit([
    {
      kind: "item",
      item: {
        id,
        threadId,
        dedupKey: `dedup-${id}`,
        queue: "actions",
        type: "approve",
        status: "pending",
        version: 1,
        createdAt: NOW,
        updatedAt: NOW,
        expiresAt: NOW + 86_400_000,
        payload: { title: "Pay the harbour fee?", detail },
        options: [{ id: "dismiss", label: "Dismiss", effect: { kind: "dismiss" } }],
      } satisfies InboxActionItem,
    },
  ]);
const settle = (itemId: string, to: "dismissed" | "snoozed" | "dropped") =>
  store.commit([
    {
      kind: "transition",
      itemId,
      expectedVersion: 1,
      to,
      ...(to === "snoozed" ? { waitUntil: NOW + 1000 } : {}),
    },
  ]);
function seed() {
  for (const id of ["ithaca", "pylos", "sparta"]) ingest(id);
  for (const id of ["fee", "sail", "oar", "wax"]) decide(id, "thread-ithaca");
}

test("without a change both views complete at once, and nothing is sent again", async () => {
  seed();
  const { continued, each, same } = pages();
  await each((p) => p.connect());
  await each((p) => p.drop());
  expect(continued.shown().online).toBe(false);
  await each((p) => p.connect());
  expect(await continued.connect()).toEqual(["inbox_catch_up", "inbox_catch_up"]);
  same();
});

test("changes of every kind, and decisions left unconfirmed, end as a whole snapshot ends", async () => {
  seed();
  const { continued, whole, each, same } = pages();
  await each((p) => p.connect());
  // A delta first: the cursor moves with it.
  store.openReviewThread("thread-review");
  decide("mast", "thread-pylos");
  stream.pump();
  const { cursor } = store.snapshot();
  expect(continued.inbox.getState().continuation("actions")!.sinceCursor).toBe(cursor);
  await each((p) => {
    for (const id of ["fee", "sail", "oar"])
      p.inbox.getState().beginDecision(id, { kind: "dismiss", label: "Dismiss", receipt: "Done" });
    p.drop();
  });
  settle("fee", "dismissed");
  settle("sail", "snoozed");
  settle("wax", "dismissed");
  store.commit([{ kind: "remove_item", itemId: "wax", expectedVersion: 2 }]);
  settle("mast", "dismissed");
  store.commit([{ kind: "remove_item", itemId: "mast", expectedVersion: 2 }]);
  store.commit([{ kind: "remove_thread", threadId: "thread-review" }]);
  ingest("scylla");
  decide("late", "thread-scylla");
  expect(await continued.connect()).toEqual(["inbox_catch_up", "inbox_catch_up"]);
  expect(await whole.connect()).toEqual(["inbox_snapshot", "inbox_snapshot"]);
  same();
  const { outcomes, items } = continued.shown();
  expect(outcomes).toMatchObject({
    fee: { kind: "receipt", afterReconnect: true },
    oar: { kind: "not-received" },
    wax: { kind: "gone" },
    mast: { kind: "gone" },
  });
  expect(Object.keys(items)).toContain("late");
  // Live again: the next change arrives once.
  ingest("aeolus");
  stream.pump();
  same();
});

test("a sequence only the other view was told of is known to both", async () => {
  seed();
  const { each, same } = pages();
  await each((p) => p.connect());
  settle("item-pylos", "dropped");
  // The later change moves the actions view's cursor past the queue's.
  settle("fee", "dismissed");
  stream.pump();
  await each((p) => p.drop());
  await each((p) => p.connect());
  same();
});

test("a write between the two views' answers, and one after both, reach the page once", async () => {
  seed();
  const { continued, whole, each, same } = pages();
  await each((p) => p.connect());
  await each((p) => p.drop());
  ingest("circe");
  // Both pages have asked for one view when the write lands.
  let waiting = 2;
  let written = () => {};
  const both = new Promise<void>((resolve) => (written = resolve));
  const between = () => {
    if (--waiting === 0) {
      decide("moly", "thread-circe");
      ingest("hermes");
      written();
    }
    return both;
  };
  const [frames] = await Promise.all([continued.connect(between), whole.connect(between)]);
  expect(frames.slice(0, 2)).toEqual(["inbox_catch_up", "inbox_catch_up"]);
  expect(Object.keys(continued.shown().items)).toContain("moly");
  same();
  settle("moly", "dismissed");
  stream.pump();
  same();
});

test("chunks publish nothing before the last, and one lost in between is asked for again", async () => {
  seed();
  const { continued, each, same } = pages();
  await each((p) => p.connect());
  await each((p) => p.drop());
  for (let i = 0; i < 12; i++) decide(`scroll-${i}`, "thread-ithaca", "π".repeat(60_000));
  const before = continued.shown().items;
  expect(await continued.connect(undefined, 1)).toEqual(["inbox_catch_up"]);
  expect(continued.shown()).toMatchObject({ items: before, online: false });
  continued.drop();
  const frames = await continued.connect();
  expect(frames.length).toBeGreaterThan(3);
  expect(new Set(frames)).toEqual(new Set(["inbox_catch_up"]));
  await each((p) => p !== continued && p.connect());
  same();
});

test("a snapshot whose last chunk was lost is no baseline", async () => {
  seed();
  for (let i = 0; i < 12; i++) decide(`scroll-${i}`, "thread-ithaca", "π".repeat(60_000));
  const { continued, whole, same } = pages();
  expect(await continued.connect(undefined, 1)).toEqual(["inbox_snapshot"]);
  expect(continued.inbox.getState().continuation("actions")).toBeUndefined();
  continued.drop();
  expect(new Set(await continued.connect())).toEqual(new Set(["inbox_snapshot"]));
  await whole.connect();
  same();
  // Nor does the whole one before it stand in for it.
  continued.subscribe("queue", true);
  await Bun.sleep(0);
  expect(continued.inbox.getState().continuation("actions")).toBeDefined();
  continued.lose(1);
  continued.subscribe("actions", true);
  await Bun.sleep(0);
  expect(continued.inbox.getState().continuation("actions")).toBeUndefined();
});

for (const [name, away] of Object.entries({
  "the host restarted": () => {
    shutdown();
    boot();
  },
  "more changed than a catch-up carries": () => {
    for (let i = 0; i < 260; i++) ingest(`wave-${i}`);
  },
}))
  test(`a whole snapshot answers when ${name}`, async () => {
    seed();
    const { each, same } = pages();
    await each((p) => p.connect());
    await each((p) => p.drop());
    away();
    settle("fee", "dismissed");
    await each(async (p) =>
      expect(new Set(await p.connect())).toEqual(new Set(["inbox_snapshot"])),
    );
    same();
  });

test("another login, a filter, a cursor past the log and an undeclared one get a snapshot", async () => {
  seed();
  const { continued } = pages();
  await continued.connect();
  const held = continued.inbox.getState().continuation("actions")!;
  const asked = async (msg: object, principal = odysseus(), capable = true) => {
    const types: string[] = [];
    const ws = {
      raw: {},
      close() {},
      send: (data: string) => {
        const { type, baseline } = JSON.parse(data);
        if (type.startsWith("inbox_")) types.push(baseline ? `${type}+baseline` : type);
      },
    };
    const socket = createWsHandlers(host, principal);
    const post = (frame: object) =>
      socket.onMessage(new MessageEvent("message", { data: JSON.stringify(frame) }), ws);
    post({ type: "client_hello", protocolRev: 5, capabilities: { inboxCatchUp: capable } });
    post({ type: "inbox_subscribe", view: "actions", ...msg });
    await Bun.sleep(0);
    return types;
  };
  expect(await asked(held)).toEqual(["inbox_snapshot+baseline"]);
  const own = odysseus();
  const reader = page(own, true);
  await reader.connect();
  const mine = reader.inbox.getState().continuation("actions")!;
  expect(await asked(mine, own)).toEqual(["inbox_catch_up"]);
  expect(await asked({ ...mine, threadId: "thread-ithaca" }, own)).toEqual(["inbox_snapshot"]);
  expect(await asked({ ...mine, sinceCursor: 10_000 }, own)).toEqual(["inbox_snapshot+baseline"]);
  expect(await asked({ sinceCursor: mine.sinceCursor }, own)).toEqual(["inbox_snapshot+baseline"]);
  expect(await asked({ ...mine, view: "queue" }, own)).toEqual(["inbox_snapshot+baseline"]);
  expect(await asked(mine, own, false)).toEqual(["inbox_snapshot"]);
});

test("a catch-up this page cannot place changes nothing and is refused", async () => {
  seed();
  const { continued } = pages();
  const frame: InboxCatchUp = {
    type: "inbox_catch_up",
    view: "actions",
    sinceCursor: 0,
    changes: [],
    highWaterSeq: {},
    cursor: 99,
    complete: true,
  };
  const state = () => continued.inbox.getState();
  expect(state().applyCatchUp(frame), "NOTHING_HELD").toBe(false);
  await continued.connect();
  const { sinceCursor } = state().continuation("actions")!;
  expect(state().applyCatchUp({ ...frame, sinceCursor: sinceCursor + 1 }), "A_GAP").toBe(false);
  expect(state().applyCatchUp({ ...frame, append: true }), "NO_FIRST_CHUNK").toBe(false);
  expect(state().continuation("actions")!.sinceCursor).toBe(sinceCursor);
  state().clear();
  expect(state().continuation("actions"), "ACCOUNT_CLEARED").toBeUndefined();
});
