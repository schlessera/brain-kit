/**
 * The answer queue while a chat's lifetime check is outstanding (#3231). The
 * check hides the chat and introduces nothing into it, but the card it already
 * holds must still learn how its own submission ended: nothing repeats that
 * later. Two real roots and their real deletion stores share one storage and
 * one tab hub; only the socket and the host's session reads are scripted.
 */
import { expect, test } from "bun:test";
import type { ClientMessage, ServerAskAnswerReceipt } from "@schlessera/brain-ui-sdk/protocol";
import { createAnswerDelivery } from "../src/lib/answer-delivery/manager.js";
import {
  createMemoryAnswerStorage,
  type AnswerStorage,
} from "../src/lib/answer-delivery/storage.js";
import type { TabCoordinator, TabMessage } from "../src/lib/answer-delivery/tabs.js";
import { createBrainUiRoot } from "../src/root.js";
import { createTabHub } from "./tab-hub.js";

const target = "ithaca";
const owner = "odysseus";
const marker = "Odysseus ties the mast";
const payload = { kind: "ask_user", answers: { course: marker } } as const;
const T0 = Date.UTC(2026, 6, 12, 7, 41);
const DAY = 24 * 60 * 60 * 1000;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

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

function page(options: {
  answers: AnswerStorage;
  tabs: TabCoordinator;
  clock: { t: number };
  /** false: no hello yet, on a device that knows its host can delete chats. */
  hello?: boolean;
}) {
  let login = owner;
  let ready = options.hello !== false;
  let read: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  const root = createBrainUiRoot({
    storage: deviceStorage({ "harbour:chat-deletion-supported": "1" }),
    storagePrefix: "harbour",
    answerStorage: null,
    request: async (url) => {
      if (url.includes("/sessions?")) {
        if (read) return read.promise;
        return Response.json({ sessions: [{ id: target }] });
      }
      return new Response(null, { status: 503 });
    },
  });
  const { chat, deletions } = root.stores;
  const sent: ClientMessage[] = [];
  const timers: Array<{ at: number; fn: () => void; done: boolean }> = [];
  const queue = createAnswerDelivery({
    chat,
    deletions,
    storage: options.answers,
    tabs: options.tabs,
    activePrincipal: () => (ready ? login : undefined),
    transport: {
      principalKey: () => (ready ? login : null),
      ready: () => ready,
      supportsReceipts: () => ready,
      send(frame) {
        if (ready) sent.push(frame);
        return ready;
      },
      checkLiveness() {},
    },
    now: () => options.clock.t,
    setTimer(fn, ms) {
      const timer = { at: options.clock.t + ms, fn, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => void ((timer as { done: boolean }).done = true),
  });
  // The page's own hooks drive this queue: a passed check, and a retirement.
  Object.assign(root.connection.answers, { validated: queue.validated, retire: queue.retire });
  const hello = (principalKey = owner) => {
    login = principalKey;
    ready = true;
    root.connection.handleServerMessage({
      type: "server_hello",
      protocolRev: 5,
      principalKey,
      capabilities: { chatDeletion: true, askReceipts: true },
    });
    queue.connected();
  };
  if (ready) hello();
  return {
    root,
    queue,
    sent,
    hello,
    card: () => chat.getState().deliveries.sail,
    checking: () => deletions.getState().validating.has(target),
    disconnect() {
      ready = false;
      queue.disconnected();
    },
    /** Hold the host's session list, so this page's check stays outstanding. */
    check() {
      const held = Promise.withResolvers<Response>();
      read = held;
      const done = deletions.validate([target]);
      expect(deletions.getState().validating.has(target)).toBe(true);
      return async (verdict: "live" | "unknown" = "live") => {
        held.resolve(
          verdict === "live"
            ? Response.json({ sessions: [{ id: target }] })
            : new Response(null, { status: 503 }),
        );
        read = undefined;
        await done;
        await settle();
      };
    },
    submit: () =>
      queue.submit({
        sessionId: target,
        requestId: "sail",
        turnId: "voyage",
        payload: { ...payload },
      }),
    receipt: (state: ServerAskAnswerReceipt["state"], more: Partial<ServerAskAnswerReceipt> = {}) =>
      queue.receipt({
        type: "ask_answer_receipt",
        requestId: "sail",
        submissionId: chat.getState().deliveries.sail!.submissionId,
        state,
        ...more,
      }),
    fire() {
      for (const timer of [...timers])
        if (!timer.done && timer.at <= options.clock.t) {
          timer.done = true;
          timer.fn();
        }
    },
    dispose() {
      queue.dispose();
      root.dispose();
    },
  };
}

/** Tab A owns one submitted answer and tab B mirrors it. */
async function twoTabs(options: { online?: boolean; hold?: (m: TabMessage) => boolean } = {}) {
  const answers = createMemoryAnswerStorage();
  await answers.setPrincipalKey(owner);
  const hub = createTabHub();
  const clock = { t: T0 };
  const first = hub.tab();
  const second = hub.tab();
  const late: TabMessage[] = [];
  const a = page({
    answers,
    clock,
    tabs: {
      ...first,
      post: (m) => (options.hold?.(m) ? void late.push(m) : first.post(m)),
    },
  });
  const b = page({ answers, clock, tabs: second });
  await a.queue.start();
  await b.queue.start();
  if (options.online === false) a.disconnect();
  expect(await a.submit()).toBe("admitted");
  await settle();
  expect(b.card()).toMatchObject({ mirror: true, payload });
  return {
    answers,
    clock,
    a,
    b,
    /** Post on the owner's channel, past anything held back. */
    post: first.post,
    /** Deliver what the owner's broadcast still held back. */
    release: () => late.splice(0).forEach((m) => first.post(m)),
    dispose() {
      a.dispose();
      b.dispose();
      first.dispose();
      second.dispose();
    },
  };
}
type Tabs = Awaited<ReturnType<typeof twoTabs>>;

const OUTCOMES = {
  answered: {
    online: true,
    run: async (t: Tabs) => t.a.receipt("accepted"),
    card: { state: "answered", settledAt: T0 },
  },
  closed: {
    online: true,
    run: async (t: Tabs) => t.a.receipt("closed", { reason: "ended" }),
    card: { state: "closed", reason: "ended", settledAt: T0 },
  },
  cancelled: {
    online: false,
    run: (t: Tabs) => t.a.queue.cancel("sail"),
    card: { state: "cancelled", settledAt: T0 },
  },
  expired: {
    online: false,
    run: async (t: Tabs) => {
      t.clock.t += DAY;
      t.a.fire();
    },
    card: { state: "expired", settledAt: T0 + DAY },
  },
};

for (const [name, outcome] of Object.entries(OUTCOMES))
  for (const takeover of ["before", "after"] as const)
    test(`a mirror learns "${name}" during its own check, broadcast ${takeover} its takeover`, async () => {
      const t = await twoTabs({
        online: outcome.online,
        hold: (m) => takeover === "after" && m.type === "removed",
      });
      try {
        const before = t.b.card()!;
        const frames = t.b.sent.length;
        const finish = t.b.check();
        await outcome.run(t);
        await settle();
        t.release();
        await finish();
        expect(t.b.checking()).toBe(false);
        expect(t.b.card(), "the final card survives the check").toMatchObject({
          ...outcome.card,
          submissionId: before.submissionId,
          mirror: true,
        });
        expect(t.b.card()!.payload, "its own payload, never the message's").toBe(before.payload);
        const shown = t.b.card();
        t.b.disconnect();
        t.b.hello();
        await settle();
        expect(t.b.card(), "a reconnect leaves it settled").toEqual(shown);
        expect(t.b.sent.length, "a mirror never sends").toBe(frames);
        expect(t.b.queue.held()).toEqual([]);
        expect(t.answers.records.size).toBe(0);
      } finally {
        t.dispose();
      }
    });

for (const verdict of ["unknown", "retired"] as const)
  test(`an outcome cannot release or restore a chat whose check ends ${verdict}`, async () => {
    const t = await twoTabs({ hold: (m) => m.type === "removed" });
    try {
      const finish = t.b.check();
      t.a.receipt("accepted");
      await settle();
      if (verdict === "retired") {
        t.b.root.connection.handleServerMessage({
          type: "chat_retired",
          sessionId: target,
          historyOwnerIds: [],
          generation: 2,
        });
        expect(t.b.card()).toBeUndefined();
      }
      t.release();
      await finish("unknown");
      expect(t.b.checking()).toBe(verdict === "unknown");
      if (verdict === "retired") {
        expect(t.b.root.stores.chat.getState().deliveries, "no retired payload returns").toEqual(
          {},
        );
        expect(JSON.stringify(t.b.root.stores.chat.getState())).not.toContain(marker);
      } else expect(t.b.card()).toMatchObject({ state: "answered", mirror: true });
      expect(t.b.sent).toEqual([]);
    } finally {
      t.dispose();
    }
  });

for (const boundary of [
  "no card",
  "replacement",
  "other session",
  "foreign request",
  "login change",
  "login return",
  "logout",
  "cleared",
  "disposed",
] as const)
  for (const type of ["removed", "delivery"] as const)
    test(`a ${type} message during a check stops at its boundary: ${boundary}`, async () => {
      const t = await twoTabs({ hold: (m) => m.type === "removed" });
      try {
        const { chat } = t.b.root.stores;
        const finish = t.b.check();
        const old = t.b.card()!;
        if (boundary === "no card") chat.getState().setDelivery("sail", null);
        if (boundary === "replacement")
          chat.getState().setDelivery("sail", { ...old, submissionId: "newer", state: "queued" });
        if (boundary === "other session")
          chat.getState().setDelivery("sail", { ...old, sessionId: "pylos" });
        if (boundary.startsWith("login")) t.b.hello("penelope");
        if (boundary === "login return") t.b.hello();
        if (boundary === "logout") await t.b.queue.logout(false);
        if (boundary === "disposed") t.b.queue.dispose();
        if (boundary === "cleared") t.post({ type: "cleared" });
        const before = t.b.card();
        const sent = t.b.sent.length;
        t.post({
          type,
          submissionId: old.submissionId,
          requestId: boundary === "foreign request" ? "oar" : "sail",
          delivery: {
            ...old,
            requestId: boundary === "foreign request" ? "oar" : "sail",
            state: "answered",
            settledAt: T0,
          },
        });
        expect(t.b.card(), "a stale outcome changes nothing").toEqual(before!);
        expect(chat.getState().deliveries.oar).toBeUndefined();
        await finish();
        expect(t.b.card()).toEqual(before!);
        expect(t.b.sent.length).toBe(sent);
      } finally {
        t.dispose();
      }
    });

for (const state of ["expired", "cancelled"] as const)
  test(`the owner's own answer, ${state} during its check, keeps its outcome`, async () => {
    let release: (() => void) | undefined;
    const t = await twoTabs({ online: false });
    const remove = t.answers.remove;
    try {
      const before = t.a.card()!;
      let cancelling: Promise<void> | undefined;
      if (state === "cancelled") {
        const gate = new Promise<void>((resolve) => (release = resolve));
        t.answers.remove = async (id) => {
          await gate;
          await remove(id);
        };
        cancelling = t.a.queue.cancel("sail");
      }
      const finish = t.a.check();
      if (state === "expired") {
        t.clock.t += DAY;
        t.a.fire();
      }
      release?.();
      await cancelling;
      await finish();
      expect(t.a.card(), state).toMatchObject({ state, submissionId: before.submissionId });
      expect(t.a.card()!.mirror).toBeUndefined();
      expect(t.a.card()!.payload).toBe(before.payload);
      expect(t.a.queue.held()).toEqual([]);
      expect(t.answers.records.size).toBe(0);
      expect(t.a.sent).toEqual([]);
      t.a.hello();
      expect(
        t.a.sent.map((m) => m.type),
        "only a cancellation asks whether Edit is offered",
      ).toEqual(state === "cancelled" ? ["ask_answer_status"] : []);
    } finally {
      release?.();
      t.answers.remove = remove;
      t.dispose();
    }
  });

test("an answer sent during a mirror's check is not left as unsent and cancellable", async () => {
  const t = await twoTabs({ online: false });
  try {
    expect(t.b.card()?.state).toBe("queued");
    const finish = t.b.check();
    t.a.hello();
    t.a.receipt("pending");
    await settle();
    expect(t.a.card()?.state).toBe("awaiting");
    await finish();
    expect(t.b.card()).toMatchObject({ state: "awaiting", mirror: true, payload });
    expect(t.b.queue.held(), "the mirror also knows it left").toMatchObject([
      { sent: true, owned: false },
    ]);
    expect(t.b.sent).toEqual([]);
  } finally {
    t.dispose();
  }
});

for (const held of [false, true])
  test(`a page still waiting for its first hello learns the outcome, broadcast late = ${held}`, async () => {
    const answers = createMemoryAnswerStorage();
    await answers.setPrincipalKey(owner);
    const hub = createTabHub();
    const clock = { t: T0 };
    const first = hub.tab();
    const second = hub.tab();
    const late: TabMessage[] = [];
    const a = page({
      answers,
      clock,
      tabs: {
        ...first,
        post: (m) => (held && m.type === "removed" ? void late.push(m) : first.post(m)),
      },
    });
    const b = page({ answers, clock, tabs: second, hello: false });
    try {
      await a.queue.start();
      await a.submit();
      await settle();
      await b.queue.start();
      expect(b.root.stores.deletions.awaitingHello()).toBe(true);
      const before = b.card();
      expect(before, "the host listed the chat before any socket opened").toMatchObject({
        mirror: true,
      });
      a.receipt("accepted");
      await settle();
      for (const m of late) first.post(m);
      b.hello();
      await settle();
      expect(b.card()).toMatchObject({ state: "answered", mirror: true });
      expect(b.card()!.payload).toBe(before!.payload);
      expect(b.queue.held()).toEqual([]);
      expect(b.sent).toEqual([]);
    } finally {
      a.dispose();
      b.dispose();
    }
  });

test("a takeover during an offline check offers its controls once the check passes", async () => {
  const t = await twoTabs({ online: false });
  try {
    t.b.disconnect();
    const finish = t.b.check();
    t.a.queue.dispose();
    await settle();
    expect(t.b.queue.held()).toMatchObject([{ owned: true }]);
    await finish();
    expect(t.b.card()).toMatchObject({ state: "queued" });
    expect(t.b.card()!.mirror).toBeUndefined();
    expect(t.b.sent).toEqual([]);
  } finally {
    t.dispose();
  }
});

test("a replaced card is not overwritten when its older submission expires during a check", async () => {
  const t = await twoTabs({ online: false });
  try {
    const { chat } = t.a.root.stores;
    const finish = t.a.check();
    const newer = { ...t.a.card()!, submissionId: "newer" };
    chat.getState().setDelivery("sail", newer);
    t.clock.t += DAY;
    t.a.fire();
    await finish();
    expect(t.a.card()).toBe(newer);
    expect(t.a.sent).toEqual([]);
  } finally {
    t.dispose();
  }
});

test("an offline answer whose lock arrives during its check does not stay on Saving", async () => {
  const answers = createMemoryAnswerStorage();
  await answers.setPrincipalKey(owner);
  const tab = createTabHub().tab();
  const lock = Promise.withResolvers<void>();
  const a = page({
    answers,
    clock: { t: T0 },
    tabs: { ...tab, claim: (id, own) => tab.claim(id, () => void lock.promise.then(own)) },
  });
  try {
    await a.queue.start();
    a.disconnect();
    expect(await a.submit()).toBe("admitted");
    const finish = a.check();
    lock.resolve();
    await settle();
    expect(a.queue.held()).toMatchObject([{ owned: true }]);
    expect(a.card()?.state).toBe("saving");
    await finish();
    expect(a.card()?.state, "it is saved, waits, and can be cancelled").toBe("queued");
    expect(a.sent).toEqual([]);
  } finally {
    a.dispose();
    tab.dispose();
  }
});
