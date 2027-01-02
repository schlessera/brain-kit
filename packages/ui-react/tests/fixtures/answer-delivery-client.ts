// The public ChatPage on a persistent root (IndexedDB answer queue, Web
// Locks across tabs), for tests/answer-delivery-runtime.test.ts (#910).
import { answerTakeoverControl } from "./answer-takeover-control";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { BrainUiProvider, ChatPage, createBrainUiRoot } from "@schlessera/brain-ui-react";
import { createIndexedDbAnswerStorage } from "../../src/lib/answer-delivery/storage";

// A completed startup read can arrive after the host's hello. Hold only its
// result, not the real IndexedDB read/write or the socket, to order that race.
const holdPrincipalRead = new URL(location.href).searchParams.has("holdPrincipalRead");
const storage = createIndexedDbAnswerStorage("odysseus-answers:answers");
let releasePrincipalRead!: () => void;
const principalReadGate = new Promise<void>((resolve) => { releasePrincipalRead = resolve; });
let principalReadWaiting = false;
let storedPrincipal: string | null | undefined;
let principalReads = 0;
let laterPrincipalRead = false;
const answerStorage = holdPrincipalRead ? {
  ...storage,
  async getPrincipalKey() {
    // Only the first read is the startup read. A hello leads to later ones.
    const startup = principalReads++ === 0;
    const key = await storage.getPrincipalKey();
    if (startup) {
      storedPrincipal = key;
      principalReadWaiting = true;
    } else if (key !== null) laterPrincipalRead = true;
    await principalReadGate;
    return key;
  },
} : storage;

const takeover = answerTakeoverControl(answerStorage);
const root = createBrainUiRoot({
  storagePrefix: "odysseus-answers",
  answerStorage: takeover?.answerStorage ?? answerStorage,
  ...(takeover ? { answerTabs: takeover.answerTabs } : {}),
  config: { appName: "Odysseus’s notebook", assistantName: "Brain" },
});
takeover?.bind(root);
// Keep only fixture identities/state, never transcript or answer content.
const transitions: Array<Record<string, unknown>> = [];
const unsubscribeDelivery = root.stores.chat.subscribe((state, previous) => {
  if (state.deliveries === previous.deliveries) return;
  transitions.push({ type: "delivery", states: Object.values(state.deliveries).map(({ requestId, submissionId, state, mirror }) =>
    ({ requestId, submissionId, state, mirror })) });
});
const unsubscribeBroadcast = root.answerTabs?.subscribe((message) => {
  transitions.push({ type: "broadcast", message: message.type,
    ...(message.type === "item" ? { requestId: message.item.requestId, submissionId: message.item.submissionId } : {}),
    ...(message.type === "delivery" ? { requestId: message.delivery.requestId, state: message.delivery.state } : {}),
  });
});
const mount = document.getElementById("app");
if (!mount) throw new Error("Answer delivery fixture mount is missing");
createRoot(mount).render(createElement(BrainUiProvider, { root, children: createElement(ChatPage) }));
Object.assign(window, {
  __answers: {
    takeover: takeover?.api,
    connected: () => root.stores.connection.getState().wsStatus === "connected",
    deliveries: () => root.stores.chat.getState().deliveries,
    // Counts across every buffer, a replayed foreign session's included: only
    // for waiting on that replay. A case's own count reads its session.
    cards: () =>
      Object.values(root.stores.chat.getState().buffers)
        .flatMap((b) => b.messages)
        .flatMap((m) => m.askUserExchanges ?? []).length,
    // Every session buffer the page holds, with its ask exchanges: a page can
    // hold another session's buffer from the host's connect replay (#3834).
    sessionCardRequestIds: () =>
      Object.fromEntries(
        Object.entries(root.stores.chat.getState().buffers).map(([sessionId, buffer]) => [
          sessionId,
          buffer.messages.flatMap((m) => m.askUserExchanges ?? []).map((e) => e.requestId),
        ]),
      ),
    historySettles: () => {
      const { activeSessionId: id, historySettles } = root.stores.chat.getState();
      return id ? historySettles[id] ?? 0 : 0;
    },
    historyLoads: () => {
      const { activeSessionId: id, historyLoads } = root.stores.chat.getState();
      return id ? historyLoads[id] ?? 0 : 0;
    },
    resume: () => {
      const { activeSessionId: sessionId, historyLoads } = root.stores.chat.getState();
      if (!sessionId || !root.connection.send({ type: "session_resume", sessionId }))
        throw new Error("Could not resume the active chat");
      return historyLoads[sessionId] ?? 0;
    },
    // The Chat destination pressed from the keyboard while Chat is shown.
    pressChat: () => root.stores.ui.getState().pressDestination("chat", { keyboard: true }),
    activeAskOnTool: () => {
      const { activeSessionId: id, buffers } = root.stores.chat.getState();
      const chat = id ? buffers[id] : undefined;
      const ask = chat?.askUser;
      return !!ask && chat?.messages.some((m) =>
        m.askUserExchanges?.includes(ask) && m.toolCalls.some((t) => t.id === ask.requestId));
    },
    activeAsk: () => {
      const { activeSessionId: id, buffers } = root.stores.chat.getState();
      return id ? buffers[id]?.askUser?.requestId : undefined;
    },
    activeCardRequestIds: () => {
      const state = root.stores.chat.getState();
      const buffer = state.activeSessionId ? state.buffers[state.activeSessionId] : state.draft;
      return (buffer?.messages ?? []).flatMap((m) => m.askUserExchanges ?? []).map((e) => e.requestId);
    },
    // Check the row independently of the turn echoed by the card itself.
    activeCardRows: () => {
      const { activeSessionId, buffers } = root.stores.chat.getState();
      const rows = activeSessionId ? buffers[activeSessionId]?.messages : undefined;
      return (rows ?? []).flatMap((m) =>
        (m.askUserExchanges ?? []).map(() => m.turnId ?? m.streamTurnId ?? null));
    },
    // Each reply: its turn, its tools' results, and whose failure and Retry it shows.
    activeReplies: () => {
      const { activeSessionId, buffers } = root.stores.chat.getState();
      const rows = activeSessionId ? buffers[activeSessionId]?.messages : undefined;
      return (rows ?? []).filter((m) => m.role === "assistant").map((m) => ({
        turn: m.turnId ?? m.streamTurnId ?? null,
        tools: m.toolCalls.map((t) => t.output ?? t.status),
        asks: m.askUserExchanges?.length ?? 0,
        failed: !!m.failure,
        ...(m.retryOfTurnId ? { retry: m.retryOfTurnId } : {}),
      }));
    },
    // The turn each of those cards answers to, null while the host has not raised it.
    activeCardTurns: () => {
      const state = root.stores.chat.getState();
      const buffer = state.activeSessionId ? state.buffers[state.activeSessionId] : state.draft;
      return (buffer?.messages ?? []).flatMap((m) => m.askUserExchanges ?? []).map((e) => e.turnId ?? null);
    },
    rosterKnown: () => Object.keys(root.stores.provider.getState().backends).length > 0,
    held: () => root.answers.held(),
    activeSession: () => root.stores.chat.getState().activeSessionId,
    principalReadWaiting: () => principalReadWaiting,
    // A read after the hello has seen the login that the hello recorded.
    laterPrincipalRead: () => laterPrincipalRead,
    storedPrincipal: () => storedPrincipal,
    async finishPrincipalRead() {
      releasePrincipalRead();
      await root.answers.start();
    },
    async snapshot() {
      return {
        connected: root.stores.connection.getState().wsStatus === "connected",
        deliveries: Object.values(root.stores.chat.getState().deliveries).map(({ requestId, submissionId, state, mirror }) =>
          ({ requestId, submissionId, state, mirror })),
        held: root.answers.held().map(({ requestId, submissionId, principalKey, owned, sent }) =>
          ({ requestId, submissionId, principalKey, owned, sent })),
        activeSession: root.stores.chat.getState().activeSessionId,
        persisted: (await storage.load()).map((item) => {
          const { requestId, submissionId, principalKey, sent } = item as Record<string, unknown>;
          return { requestId, submissionId, principalKey, sent };
        }),
        storedPrincipal: await storage.getPrincipalKey(),
        locks: await navigator.locks.query(),
        transitions,
      };
    },
  },
});
window.addEventListener("pagehide", () => {
  unsubscribeDelivery();
  unsubscribeBroadcast?.();
  root.dispose();
}, { once: true });
