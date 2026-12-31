import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { createBrainUiRoot } from "../../../../src/root.js";
import { BrainUiProvider } from "../../../../src/root-context.js";
import { ChatPage } from "../../../../src/components/chat/chat-page.js";
import { installFaultNetwork } from "../fault-network.ts";
import { defineScene } from "../define-scene.ts";
import kitCss from "../../../../../ui-kit/dist/styles.css?raw";
import appCss from "../../../../dist/styles.css?raw";

// Disposable top-level pages. Only the transport is scripted. Work, answers,
// cross-tab storage events and reload all use the browser's real facilities.
const id = "ithaca";
const marker = "Odysseus hides the oar";
const row = {
  id,
  title: marker,
  backendId: "fixture",
  createdAt: Date.UTC(2026, 6, 12),
  lastActiveAt: Date.UTC(2026, 6, 12),
  numTurns: 1,
  totalCostUsd: 0,
};
// Browser globals this page may replace, as the browser defined them.
const globals = (
  [
    [Storage.prototype, "getItem"],
    [Storage.prototype, "setItem"],
    [Storage.prototype, "removeItem"],
    [LockManager.prototype, "request"],
    [BroadcastChannel.prototype, "postMessage"],
    [AbortSignal, "timeout"],
  ] as const
).map(([target, key]) => ({ target, key, own: Object.getOwnPropertyDescriptor(target, key) }));
const same = (a?: PropertyDescriptor, b?: PropertyDescriptor) =>
  !a || !b
    ? a === b
    : (["value", "get", "set", "writable", "enumerable", "configurable"] as const).every((field) =>
        Object.is(a[field], b[field]),
      );
/** Named by what is still replaced, so an empty list means all are back. */
const replacedGlobals = () =>
  globals
    .filter(({ target, key, own }) => !same(own, Object.getOwnPropertyDescriptor(target, key)))
    .map(({ key }) => key);
const replaced = new Set<() => void>();
/** Replace one property until the returned function puts its own descriptor back. */
function replace<T extends object, K extends keyof T>(target: T, key: K, value: T[K]) {
  const own = Object.getOwnPropertyDescriptor(target, key);
  const restore = () => {
    if (!replaced.delete(restore)) return;
    if (own) Object.defineProperty(target, key, own);
    else Reflect.deleteProperty(target, key);
  };
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    enumerable: own?.enumerable ?? true,
    value,
  });
  replaced.add(restore);
  return restore;
}
/** Newest first: a property replaced twice ends as it began. */
function restoreAll() {
  for (const restore of [...replaced].reverse()) restore();
  return replacedGlobals();
}
// Storage reaches another tab late, and its events later still. `lagStorage`
// fixes that order: this page reads a deletion's marker and request as the
// last event told it. Withheld events wait, as in a busy tab, and are handled
// by `catchUp`, when this page also reads what the browser really stored.
const markers = ":retired-chat:v1:";
const requests = ":chat-deletions:v1:";
let written = 0;
const waiting: StorageEvent[] = [];
let lagged: ((event: StorageEvent) => void) | undefined;
let catchUp = () => {};
function lagStorage(withhold: boolean) {
  const { getItem, setItem, removeItem } = Storage.prototype;
  const lags = (key: string | null) => !!key && (key.includes(markers) || key.includes(requests));
  const told = new Map(Object.entries(localStorage).filter(([key]) => lags(key)));
  const restores = [
    replace(Storage.prototype, "getItem", function (this: Storage, key) {
      return lags(key) ? (told.get(key) ?? null) : getItem.call(this, key);
    }),
    replace(Storage.prototype, "setItem", function (this: Storage, key, value) {
      if (key.includes(markers)) written++;
      if (lags(key)) told.set(key, value);
      setItem.call(this, key, value);
    }),
    replace(Storage.prototype, "removeItem", function (this: Storage, key) {
      told.delete(key);
      removeItem.call(this, key);
    }),
  ];
  lagged = (event) => {
    if (!lags(event.key)) return;
    if (withhold) {
      waiting.push(event);
      event.stopImmediatePropagation();
    } else if (event.newValue === null) told.delete(event.key!);
    else told.set(event.key!, event.newValue);
  };
  catchUp = () => {
    lagged = undefined;
    for (const restore of restores) restore();
    for (const { key, oldValue, newValue, storageArea } of waiting.splice(0))
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue, storageArea }));
  };
}
// Registered before the root's own listener.
window.addEventListener("storage", (event) => lagged?.(event));
const login = sessionStorage.getItem("oar-login") ?? "odysseus";
let listing: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
let validation: Promise<void> | undefined;
let checkEnded = false;
let stale: (() => void) | undefined;
const removed = () => localStorage.getItem("odysseus-removed") === "1";
// A pre-deletion backup: the host lists the chat and answers its text again.
const restored = () => localStorage.getItem("oar-restored") === "1";
const uncertain = () => sessionStorage.getItem("oar-missing") === "1";
let held: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
let reading: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
const answer = (operationId: string, native: "partial" | "removed") =>
  Response.json({
    operationId,
    status: native,
    generation: 2,
    stores: {
      native,
      tasks: "removed",
      dialogue: "removed",
      drafts: "removed",
      projections: "removed",
    },
    retained: [
      "independent_content",
      "effects_and_audit",
      "provider_copies",
      "backups",
      "offline_devices",
    ],
  });
const net = installFaultNetwork({
  onOpen(socket) {
    socket.deliver({
      type: "server_hello",
      protocolRev: 5,
      principalKey: login,
      capabilities: { chatDeletion: true, askReceipts: true },
    });
    if (!removed() && !uncertain())
      socket.deliver({
        type: "session_history",
        sessionId: id,
        messages: [{ role: "user", content: marker, toolCalls: [] }],
      });
  },
  routes(url, init) {
    if (url.pathname.endsWith("/auth/principals"))
      return Response.json({
        principals: [{ kind: "owner", label: "Odysseus", is_own: true, id: "odysseus" }],
      });
    if (url.pathname.endsWith("/sessions") && listing) {
      const read = listing;
      listing = undefined;
      return read.promise;
    }
    if (url.pathname.endsWith("/sessions"))
      return Response.json({ sessions: removed() || uncertain() ? [] : [row] });
    if (url.pathname.endsWith("/sessions/" + id))
      return removed()
        ? Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 })
        : Response.json({
            id,
            messages: restored() ? [{ role: "user", content: marker, toolCalls: [] }] : [],
          });
    if (url.pathname.includes("/chat-deletions/") && reading) return reading.promise;
    if (url.pathname.includes("/chat-deletions/"))
      return localStorage.getItem("oar-busy")
        ? Response.json(
            { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
            { status: 404 },
          )
        : new Response(null, { status: 503 });
    if (url.pathname.endsWith("/chat-deletions")) {
      if (held) return held.promise;
      localStorage.setItem("odysseus-removed", "1");
      return answer(JSON.parse(String(init.body)).operationId, "removed");
    }
  },
});
const style = document.createElement("style");
style.textContent = kitCss + appCss + "#scene{display:flex;flex-direction:column;height:100dvh}";
document.head.append(style);
const root = createBrainUiRoot({ storagePrefix: "odysseus-tabs", request: net.request });
const { chat, drafts, connection, deletions } = root.stores;
let seen = false;
let storing = false;
let stored: Promise<string> | undefined;
let finishStoring: (() => Promise<string>) | undefined;
let letRowGo = () => {};
const observe = (next: unknown, previous: unknown) => {
  if (removed() && next !== previous && JSON.stringify(next).includes(marker)) seen = true;
};
chat.subscribe((next, previous) => {
  observe(next.buffers, previous.buffers);
  observe(next.deliveries, previous.deliveries);
});
drafts.subscribe((next, previous) => observe(next.drafts, previous.drafts));
connection.getState().setVpnStatus("connected", login);
if (!removed()) chat.getState().setActiveSession(id);
const app = createRoot(document.getElementById("scene")!);
flushSync(() =>
  app.render(
    <BrainUiProvider root={root}>
      <ChatPage />
    </BrainUiProvider>,
  ),
);
const text = () => document.body.textContent ?? "";
let observed: StorageEvent | undefined;
window.addEventListener("storage", (event) => {
  if (event.key?.includes(":chat-deletions:v1:") && event.newValue) observed = event;
});
const late = "Penelope sees the sail";
// Leaving interrupts any hold. The next page in this tab reads what was left.
window.addEventListener("pagehide", () => {
  sessionStorage.setItem("oar-left-replaced", JSON.stringify(restoreAll()));
});
defineScene({
  replacedGlobals,
  restoreAll,
  leftReplaced: () => JSON.parse(sessionStorage.getItem("oar-left-replaced") ?? "null"),
  /** `replace` on a property that is read-only, computed or not there at all. */
  replaceControls() {
    const sail = { inherited: "white" };
    const ship = Object.create(sail, {
      fixed: { value: "oar", writable: false, enumerable: false, configurable: true },
      computed: { get: () => "mast", enumerable: true, configurable: true },
    }) as Record<"fixed" | "computed" | "inherited", string>;
    const before = Object.getOwnPropertyDescriptors(ship);
    const keys = ["fixed", "computed", "inherited"] as const;
    const restores = keys.map((key) => replace(ship, key, "held"));
    const held = keys.map((key) => ship[key]);
    for (const restore of restores) restore();
    // A second call must not undo a later owner's value.
    ship.inherited = "black";
    for (const restore of restores) restore();
    const later = ship.inherited;
    Reflect.deleteProperty(ship, "inherited");
    const after = Object.getOwnPropertyDescriptors(ship);
    return {
      held,
      later,
      back: keys.map((key) => same(before[key], after[key])),
      own: Object.keys(after),
    };
  },
  otherAccount() {
    sessionStorage.setItem("oar-login", "telemachus");
  },
  async preparePeer() {
    await root.localWork!.restoring();
    drafts.getState().edit(drafts.getState().idFor(id), id, { text: marker });
    await root.localWork!.snapshotNow();
  },
  holdValidation() {
    const read = Promise.withResolvers<Response>();
    listing = read;
    // Opening another page can outlast this read's ten seconds. Its own tests
    // drive that deadline, so freeze only the clock this check starts now. A
    // login change still cancels it.
    const restore = replace(AbortSignal, "timeout", (ms) => {
      if (ms !== 10_000) throw new Error("Unexpected check deadline");
      return new AbortController().signal;
    });
    try {
      checkEnded = false;
      validation = deletions.validate([id]).finally(() => {
        checkEnded = true;
      });
    } finally {
      restore();
    }
    stale = () => read.resolve(Response.json({ sessions: [row] }));
  },
  /** The host is restored from a backup made before the deletion. */
  restoreHost() {
    localStorage.setItem("oar-restored", "1");
    localStorage.removeItem("odysseus-removed");
  },
  /** A complete list read here, or one asked for now and answered later. */
  async readList() {
    await root.stores.sessions.getState().refresh();
    const { loaded, refreshFailed } = root.stores.sessions.getState();
    return loaded && !refreshFailed;
  },
  holdList() {
    const read = Promise.withResolvers<Response>();
    listing = read;
    validation = root.stores.sessions.getState().refresh();
    stale = () => read.resolve(Response.json({ sessions: [row] }));
    return !listing;
  },
  lagStorage,
  markersWritten: () => written,
  /** What other tabs' writes still have to tell this one. */
  waiting: () => waiting.map((event) => event.newValue),
  catchUp: () => catchUp(),
  requests: () => Object.keys(localStorage).filter((key) => key.includes(requests)).length,
  /** This tab's own check leaves now. The host answers it before the cleanup ends. */
  holdRead() {
    reading = Promise.withResolvers<Response>();
    void deletions.check(deletions.getState().operations[0]!);
  },
  answerRead() {
    reading!.resolve(answer(deletions.getState().operations[0]!.operationId, "partial"));
    reading = undefined;
  },
  finishPost() {
    localStorage.setItem("odysseus-removed", "1");
    held!.resolve(answer(deletions.getState().operations[0]!.operationId, "removed"));
  },
  openDetails() {
    const button = document.querySelector<HTMLElement>(".bk-status-indicator-btn");
    button?.click();
    return !!button;
  },
  fences: () =>
    Object.entries(localStorage)
      .filter(([key]) => key.includes(markers))
      .map(([key, value]) => [key.split(":").at(-1), value]),
  async releaseValidation() {
    stale?.();
    await validation;
  },
  /** True without `releaseValidation` only when the check's list was cancelled. */
  checkEnded: () => checkEnded,
  /** The next hello on this page's own socket belongs to another login. */
  otherLogin() {
    net.socket()!.deliver({
      type: "server_hello",
      protocolRev: 5,
      principalKey: "telemachus",
      capabilities: { chatDeletion: true, askReceipts: true },
    });
  },
  check() {
    return deletions.check(deletions.getState().operations[0]!);
  },
  async snapshot() {
    await root.localWork!.snapshotNow();
  },
  lateOperation() {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: observed!.key,
        newValue: observed!.newValue,
        storageArea: localStorage,
      }),
    );
  },
  editWhileClosed() {
    drafts.getState().edit(drafts.getState().idFor(id), id, { text: "Late change" });
    return root.connection.send({ type: "chat_message", sessionId: id, text: "Late change" });
  },
  lateFrame() {
    net.socket()!.deliver({
      type: "session_history",
      sessionId: id,
      messages: [{ role: "user", content: late, toolCalls: [] }],
    });
  },
  reopen() {
    chat.getState().setActiveSession(id);
  },

  ready: () =>
    connection.getState().wsStatus === "connected" &&
    deletions.getState().principal === login &&
    root.stores.sessions.getState().loaded,
  async holdReview() {
    await root.localWork!.restoring();
    drafts.getState().edit(drafts.getState().idFor(id), id, { text: marker });
    // A take can finish while the composer is unmounted. A mounted
    // composer immediately consumes the review and appends it to the draft.
    flushSync(() => app.render(null));
    root.stores.voice.getState().setReviewText("Wait for the sail");
    await root.localWork!.snapshotNow();
    sessionStorage.setItem("oar-missing", "1");
  },
  async holdDraft() {
    await root.localWork!.restoring();
    drafts.getState().edit(drafts.getState().idFor(id), id, { text: marker });
    const field = document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    field.focus();
    field.setSelectionRange(2, 7);
    await root.localWork!.snapshotNow();
    sessionStorage.setItem("oar-missing", "1");
  },
  allow() {
    sessionStorage.removeItem("oar-missing");
  },
  holdPost() {
    held = Promise.withResolvers<Response>();
    // The refusal must arrive before the POST deadline, even when loading
    // a second page takes longer than ten seconds. Freeze only that clock.
    // The separate request and body tests drive it through 9,999 and 10,000 ms.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const restore = replace(AbortSignal, "timeout", (ms) => {
      if (!deletions.getState().operations.length) return timeout(ms);
      restore();
      if (ms !== 10_000) throw new Error("Unexpected POST deadline");
      return new AbortController().signal;
    });
  },
  retire() {
    net
      .socket()!
      .deliver({ type: "chat_retired", sessionId: id, historyOwnerIds: [], generation: 2 });
  },
  partial() {
    if (!deletions.getState().operations[0]?.asking) throw new Error("POST no longer pending");
    held!.resolve(answer(deletions.getState().operations[0]!.operationId, "partial"));
  },
  refusePost() {
    if (!deletions.getState().operations[0]?.asking) throw new Error("POST no longer pending");
    localStorage.setItem("oar-busy", "1");
    held!.resolve(
      Response.json({ error: "CHAT_DELETION_REFUSED", reason: "busy" }, { status: 409 }),
    );
  },
  async stage(unclear = false) {
    if (unclear) sessionStorage.setItem("oar-missing", "1");
    await root.localWork!.restoring();
    drafts.getState().edit(drafts.getState().idFor(id), id, { text: marker });
    await root.localWork!.snapshotNow();
    net.drop();
    return root.connection.answers.submit({
      sessionId: id,
      requestId: "sail",
      turnId: "voyage",
      payload: { kind: "ask_user", answers: { course: marker } },
    });
  },
  /** Both pages show one question. Only the page that answers it owns it. */
  ask() {
    chat.getState().startAssistantMessage(id, "voyage");
    net.socket()!.deliver({
      type: "ask_user_request",
      sessionId: id,
      requestId: "sail",
      turnId: "voyage",
      questions: [
        {
          question: "Which harbour first?",
          header: "Harbour",
          multiSelect: false,
          options: [
            { label: "Ithaca", description: "Home" },
            { label: "Pylos", description: "Nestor" },
          ],
        },
      ],
    });
  },
  answer: () =>
    root.connection.answers.submit({
      sessionId: id,
      requestId: "sail",
      turnId: "voyage",
      payload: { kind: "ask_user", answers: { "Which harbour first?": "Ithaca" } },
    }),
  /** Submit, and keep the answer in storage's hands after IndexedDB took it. */
  answerHeld() {
    const store = root.answerStorage!;
    const write = store.put;
    const hold = Promise.withResolvers<void>();
    const restore = replace(store, "put", async (item) => {
      await write(item);
      storing = true;
      await hold.promise;
    });
    stored = root.connection.answers.submit({
      sessionId: id,
      requestId: "sail",
      turnId: "voyage",
      payload: { kind: "ask_user", answers: { "Which harbour first?": "Ithaca" } },
    });
    finishStoring = () => {
      restore();
      hold.resolve();
      return stored!;
    };
  },
  storing: () => storing,
  /** Settling frees the answer's lock and removes its row at once, so another
   * tab can get the lock before the row or word of its removal is gone. It then
   * takes over and asks the host. This fixes which comes first. */
  settleOrder(order: "row first" | "lock first") {
    const store = root.answerStorage!;
    const { remove } = store;
    const gone = Promise.withResolvers<void>();
    if (order === "row first") {
      const restoreRemove = replace(store, "remove", async (id) => {
        try {
          await remove(id);
        } finally {
          // A failed removal must not keep the lock from the next tab.
          gone.resolve();
        }
      });
      const request = LockManager.prototype.request as (
        this: LockManager,
        name: string,
        ...rest: unknown[]
      ) => Promise<unknown>;
      const restoreRequest = replace(LockManager.prototype, "request", function (
        this: LockManager,
        name: string,
        ...rest: unknown[]
      ) {
        const held = rest.pop() as (lock: Lock | null) => unknown;
        return request.call(this, name, ...rest, async (lock: Lock | null) => {
          try {
            return await held(lock);
          } finally {
            const answer = chat.getState().deliveries.sail?.submissionId;
            if (answer && name.endsWith(":" + answer)) {
              await gone.promise;
              restoreRemove();
              restoreRequest();
            }
          }
        });
      } as typeof LockManager.prototype.request);
      return;
    }
    const restoreRemove = replace(store, "remove", async (id) => {
      await gone.promise;
      await remove(id);
    });
    const { postMessage } = BroadcastChannel.prototype;
    const restorePost = replace(
      BroadcastChannel.prototype,
      "postMessage",
      function (this: BroadcastChannel, message: { type?: string }) {
        if (message.type === "removed")
          void gone.promise.then(() => postMessage.call(this, message));
        else postMessage.call(this, message);
      },
    );
    letRowGo = () => {
      restoreRemove();
      restorePost();
      gone.resolve();
    };
  },
  letRowGo: () => letRowGo(),
  finishStoring: () => finishStoring!(),
  receipt(state: "accepted" | "closed") {
    net.socket()!.deliver({
      type: "ask_answer_receipt",
      requestId: "sail",
      submissionId: chat.getState().deliveries.sail!.submissionId,
      state,
      ...(state === "closed" ? { reason: "ended" } : {}),
    });
  },
  /** Answers this page drives, not only mirrors. */
  owned: () => root.connection.answers.held().filter((answer) => answer.owned).length,
  connected: () => connection.getState().wsStatus === "connected",
  /** On every socket this page opened. */
  answersSent: () => net.sockets.flatMap((s) => s.frames("ask_user_response")).length,
  /** The question's card as this page draws it, and what this page holds. */
  async card() {
    const el = document.querySelector<HTMLElement>("[data-answer-delivery]");
    return {
      drawn: el?.dataset.answerDelivery,
      heading: el?.querySelector("h4")?.textContent,
      masked: !!el?.closest("[inert]"),
      state: chat.getState().deliveries.sail?.state,
      mirror: chat.getState().deliveries.sail?.mirror,
      validating: deletions.getState().validating.has(id),
      held: root.connection.answers.held().length,
      stored: (await root.answerStorage!.load()).length,
      frames: net.frames.filter((frame) => /"ask_(answer|user)/.test(String(frame.data))).length,
    };
  },
  click(label: string) {
    const button = [...document.querySelectorAll<HTMLElement>('button,[role="button"]')].find(
      (el) =>
        (el.ariaLabel === label || el.textContent?.trim() === label) && el.getClientRects().length,
    );
    button?.click();
    return !!button;
  },
  /** On a new socket. An open one would ignore `reconnectNow`. */
  reconnect() {
    const before = net.sockets.length;
    net.drop();
    net.recover();
    root.connection.reconnectNow();
    if (net.sockets.length !== before + 1) throw new Error("No new socket");
  },
  async evidence() {
    await root.localWork!.restoring();
    const socket = net.socket();
    return {
      marker: text().includes(marker) || JSON.stringify(drafts.getState().drafts).includes(marker),
      draft: drafts.getState().drafts[drafts.getState().idFor(id)]?.text ?? "",
      account: connection.getState().accountKey,
      observed: !!observed,
      review: root.stores.voice.getState().reviewText,
      selection:
        document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.selectionStart,
      resumes: socket?.frames("session_resume").length,
      late: chat.getState().buffers[id]?.messages.some((m) => m.content === late) ?? false,
      old: chat.getState().buffers[id]?.messages.some((m) => m.content === marker) ?? false,
      handles: deletions.getState().operations.length,
      outcome: deletions.getState().operations[0]?.receipt?.status,
      native: deletions.getState().operations[0]?.receipt?.stores.native,
      reads: net.requests.filter((r) => r.url.includes("/chat-deletions/")).length,
      validating: deletions.getState().validating.has(id),
      blocked: deletions.blocked(id),
      listed: root.stores.sessions.getState().sessions.some((row) => row.id === id),
      visible: document.body.innerHTML.includes(marker),
      checking: deletions.getState().operations[0]?.asking,
      submitted: net.requests.filter(
        (r) => r.method === "POST" && r.url.endsWith("/chat-deletions"),
      ).length,
      answer: !!chat.getState().deliveries.sail,
      statuses: socket?.frames("ask_answer_status").length,
      answers: socket?.frames("ask_user_response").length,
      editor: document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.value,
      republished: seen,
      closed: text().includes("This chat was deleted"),
      local: text().includes("Chat deleted from this brain"),
      queued: JSON.stringify(await root.answerStorage!.load()).includes(marker),
      resumed: !!socket?.sent.some((frame) => String(frame.data).includes(marker)),
      started: net.sockets.flatMap((s) => s.frames("conversation_start")).length,
      sent: socket?.frames("chat_message").length,
      composer: !!document.querySelector("[data-composer]"),
    };
  },
});
