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
    /** A card's own actions work on the question in view, so open its chat. */
    open: () => chat.getState().setActiveSession(target),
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
    run: (t: Tabs) => {
      t.a.open();
      return t.a.queue.cancel("sail");
    },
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
        t.a.open();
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

/**
 * Tab A submits, its chat's check begins while the answer is being stored, and
 * storing ends inside that check. Tab B has not opened yet.
 */
async function savedDuringCheck(options: { online?: boolean; lock?: Promise<void> } = {}) {
  const answers = createMemoryAnswerStorage();
  await answers.setPrincipalKey(owner);
  const hub = createTabHub();
  const clock = { t: T0 };
  const hold = Promise.withResolvers<void>();
  const first = hub.tab();
  const second = hub.tab();
  const a = page({
    answers: {
      ...answers,
      async put(item) {
        await answers.put(item);
        await hold.promise;
      },
    },
    clock,
    tabs: {
      ...first,
      claim: (id, own) =>
        first.claim(id, () => void (options.lock ? options.lock.then(own) : own())),
    },
  });
  await a.queue.start();
  if (options.online === false) a.disconnect();
  const submitted = a.submit();
  await settle();
  const given = a.card()!;
  expect(given).toMatchObject({ state: "saving", payload });
  const frames = a.sent.length;
  const finish = a.check();
  return {
    answers,
    clock,
    a,
    /** The card's payload before the check, by identity. */
    payload: given.payload,
    finish,
    /** Let storing end, still inside the check. */
    async store() {
      hold.resolve();
      const outcome = await submitted;
      await settle();
      expect(a.sent.length, "a chat being checked sends nothing").toBe(frames);
      return outcome;
    },
    open: async () => {
      const b = page({ answers, clock, tabs: second });
      await b.queue.start();
      await settle();
      return b;
    },
    post: second.post,
    dispose() {
      hold.resolve();
      a.dispose();
      first.dispose();
      second.dispose();
    },
  };
}
const answersIn = (sent: ClientMessage[]) =>
  sent.filter((frame) => frame.type === "ask_user_response").length;

for (const online of [true, false])
  test(`an answer stored during its check goes on once the check passes, online = ${online}`, async () => {
    const t = await savedDuringCheck({ online });
    try {
      expect(await t.store()).toBe("admitted");
      await t.finish("unknown");
      expect(t.a.card(), "an unclear check decides nothing").toMatchObject({ state: "saving" });
      expect(t.a.sent).toEqual([]);
      await t.a.check()();
      expect(t.a.card()?.state).toBe("queued");
      expect(t.a.card()!.payload).toEqual(t.payload);
      if (!online) {
        expect(t.a.sent).toEqual([]);
        t.a.hello();
        await settle();
      }
      expect(t.a.sent.map((m) => m.type)).toEqual(["ask_answer_status"]);
      t.a.receipt("pending");
      await settle();
      expect(answersIn(t.a.sent)).toBe(1);
      t.a.receipt("accepted");
      expect(t.a.card()?.state).toBe("answered");
      expect(answersIn(t.a.sent), "one answer leaves, once").toBe(1);
      expect(t.answers.records.size).toBe(0);
    } finally {
      t.dispose();
    }
  });

test("a lock that arrives after the check still asks before the answer leaves", async () => {
  const lock = Promise.withResolvers<void>();
  const t = await savedDuringCheck({ lock: lock.promise });
  try {
    await t.store();
    await t.finish();
    expect(t.a.sent, "not driven yet").toEqual([]);
    lock.resolve();
    await settle();
    expect(t.a.card()?.state).toBe("queued");
    expect(t.a.sent.map((m) => m.type)).toEqual(["ask_answer_status"]);
    t.a.receipt("pending");
    await settle();
    expect(answersIn(t.a.sent)).toBe(1);
  } finally {
    t.dispose();
  }
});

for (const end of ["login change", "login return", "logout", "cleared", "expired"] as const)
  test(`an answer stored during its check does not stay on Saving: ${end}`, async () => {
    const t = await savedDuringCheck({ online: end !== "expired" });
    try {
      expect(await t.store()).toBe("admitted");
      expect(t.answers.records.size).toBe(1);
      if (end.startsWith("login")) t.a.hello("penelope");
      if (end === "login return") t.a.hello();
      if (end === "logout") await t.a.queue.logout();
      if (end === "cleared") t.post({ type: "cleared" });
      if (end === "expired") {
        t.clock.t += DAY;
        t.a.fire();
      }
      const state = end === "expired" ? "expired" : "signedOut";
      expect(t.a.card(), "its card ends with it").toMatchObject({ state });
      expect(t.a.card()!.payload).toBe(t.payload);
      await t.finish();
      if (end !== "login change") t.a.hello();
      await settle();
      expect(t.a.card()).toMatchObject({ state });
      expect(t.a.queue.held()).toEqual([]);
      expect(answersIn(t.a.sent)).toBe(0);
      expect(t.answers.records.size).toBe(0);
    } finally {
      t.dispose();
    }
  });

for (const state of ["accepted", "closed"] as const)
  test(`a second tab that restores an answer stored during the first tab's check: ${state}`, async () => {
    const t = await savedDuringCheck();
    let b: Awaited<ReturnType<typeof t.open>> | undefined;
    try {
      expect(await t.store()).toBe("admitted");
      b = await t.open();
      expect(b.card()).toMatchObject({ payload });
      const drives = b.queue.held()[0]!.owned ? b : t.a;
      if (drives === b) b.receipt(state);
      await t.finish();
      if (drives === t.a && t.a.card()?.state !== "saving") t.a.receipt(state);
      await settle();
      const end = state === "accepted" ? "answered" : "closed";
      expect(b.card()).toMatchObject({ state: end });
      expect(t.a.card(), "the submitting tab learns it too").toMatchObject({ state: end });
      expect(drives, "the tab that submitted it still drives it").toBe(t.a);
      t.a.disconnect();
      t.a.hello();
      await settle();
      expect(t.a.card()).toMatchObject({ state: end });
      expect(answersIn([...t.a.sent, ...b.sent])).toBe(0);
      expect(t.answers.records.size).toBe(0);
    } finally {
      b?.dispose();
      t.dispose();
    }
  });

test("a second tab takes over an answer whose tab closes during its check", async () => {
  const t = await savedDuringCheck();
  let b: Awaited<ReturnType<typeof t.open>> | undefined;
  try {
    await t.store();
    b = await t.open();
    expect(b.queue.held()).toMatchObject([{ owned: false }]);
    expect(b.sent).toEqual([]);
    t.a.dispose();
    await settle();
    expect(b.queue.held()).toMatchObject([{ owned: true }]);
    b.receipt("pending");
    await settle();
    b.receipt("accepted");
    expect(b.card()).toMatchObject({ state: "answered" });
    expect(answersIn(b.sent)).toBe(1);
    expect(t.answers.records.size).toBe(0);
  } finally {
    b?.dispose();
    t.dispose();
  }
});

for (const when of ["before", "after"] as const)
  test(`a retirement ${when} storing ends takes the answer with it`, async () => {
    const t = await savedDuringCheck();
    try {
      if (when === "after") expect(await t.store()).toBe("admitted");
      t.a.root.connection.handleServerMessage({
        type: "chat_retired",
        sessionId: target,
        historyOwnerIds: [],
        generation: 2,
      });
      if (when === "before") expect(await t.store()).toBe("ignored");
      await t.finish("unknown");
      expect(t.a.root.stores.chat.getState().deliveries).toEqual({});
      expect(JSON.stringify(t.a.root.stores.chat.getState())).not.toContain(marker);
      expect(t.a.queue.held()).toEqual([]);
      expect(t.a.sent).toEqual([]);
      expect(t.answers.records.size).toBe(0);
    } finally {
      t.dispose();
    }
  });

for (const shown of ["another submission", "another unsent answer", "nothing"] as const)
  test(`an answer stored during its check leaves the card alone when it shows ${shown}`, async () => {
    const t = await savedDuringCheck();
    try {
      const { chat } = t.a.root.stores;
      const newer = {
        ...t.a.card()!,
        submissionId: shown === "another submission" ? "newer" : "",
        state: "queued" as const,
        payload: { kind: "ask_user" as const, answers: { course: "Row past" } },
      };
      chat.getState().setDelivery("sail", shown === "nothing" ? null : newer);
      expect(await t.store()).toBe("admitted");
      const left = shown === "nothing" ? undefined : newer;
      if (left) expect(t.a.card()).toBe(left);
      else expect(t.a.card()).toBeUndefined();
      t.a.hello("penelope");
      await t.finish();
      if (left) expect(t.a.card(), "neither does its later end").toBe(left);
      else expect(t.a.card()).toBeUndefined();
      expect(answersIn(t.a.sent)).toBe(0);
    } finally {
      t.dispose();
    }
  });

for (const reason of ["storage", "lock"] as const)
  test(`a save that fails during the check can be tried again: ${reason}`, async () => {
    let fail = true;
    const answers = createMemoryAnswerStorage();
    await answers.setPrincipalKey(owner);
    const tab = createTabHub().tab();
    const gate = Promise.withResolvers<void>();
    const a = page({
      answers: {
        ...answers,
        async put(item) {
          if (fail && reason === "storage") {
            await gate.promise;
            throw new Error("storage full");
          }
          await answers.put(item);
        },
      },
      clock: { t: T0 },
      tabs: {
        ...tab,
        exclusive: async (name, fn) => {
          if (fail && reason === "lock") {
            await gate.promise;
            throw new Error("no lock");
          }
          return tab.exclusive(name, fn);
        },
      },
    });
    try {
      fail = false;
      await a.queue.start();
      await settle();
      fail = true;
      const submitted = a.submit().catch(() => "threw");
      await settle();
      const finish = a.check();
      gate.resolve();
      await settle();
      expect(a.card()?.state, "nothing is offered while the chat is checked").toBe("saving");
      await finish();
      expect(await submitted).toBe("refused");
      expect(a.card()).toMatchObject({ state: "notSaved", payload });
      expect(a.sent).toEqual([]);
      fail = false;
      a.open();
      await a.queue.retry("sail");
      await settle();
      expect(a.card()?.state).toBe("awaiting");
      expect(answersIn(a.sent)).toBe(1);
    } finally {
      a.dispose();
      tab.dispose();
    }
  });

test("Try again during a check leaves the unsent answer on its card, to be sent after the check", async () => {
  let full = true;
  const answers = createMemoryAnswerStorage();
  await answers.setPrincipalKey(owner);
  const tab = createTabHub().tab();
  const a = page({
    answers: {
      ...answers,
      async put(item) {
        if (full) throw new Error("storage full");
        await answers.put(item);
      },
    },
    clock: { t: T0 },
    tabs: tab,
  });
  try {
    await a.queue.start();
    await settle();
    expect(await a.submit()).toBe("refused");
    a.open();
    full = false;
    const refused = a.card();
    expect(refused).toMatchObject({ state: "notSaved", payload });
    const finish = a.check();
    await a.queue.retry("sail");
    await settle();
    expect(a.card(), "RETRY_DURING_CHECK_KEEPS_CARD").toEqual(refused);
    expect(answers.records.size).toBe(0);
    expect(answersIn(a.sent)).toBe(0);
    await finish();
    expect(a.card()).toMatchObject({ state: "notSaved", payload });
    await a.queue.retry("sail");
    await settle();
    expect(a.card()?.state).toBe("awaiting");
    expect(answersIn(a.sent)).toBe(1);
  } finally {
    a.dispose();
    tab.dispose();
  }
});

test("a page closed during the check leaves its stored answer for the next page", async () => {
  const t = await savedDuringCheck();
  let b: Awaited<ReturnType<typeof t.open>> | undefined;
  try {
    await t.store();
    t.a.dispose();
    await t.finish();
    expect(t.a.sent).toEqual([]);
    expect(t.answers.records.size).toBe(1);
    b = await t.open();
    expect(b.queue.held()).toMatchObject([{ owned: true }]);
    expect(b.card()).toMatchObject({ state: "queued", payload });
    expect(b.sent.map((m) => m.type)).toEqual(["ask_answer_status"]);
  } finally {
    b?.dispose();
    t.dispose();
  }
});
