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
const removed = () => localStorage.getItem("odysseus-removed") === "1";
const uncertain = () => sessionStorage.getItem("oar-missing") === "1";
let held: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
const net = installFaultNetwork({
  onOpen(socket) {
    socket.deliver({
      type: "server_hello",
      protocolRev: 5,
      principalKey: "odysseus",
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
    if (url.pathname.endsWith("/sessions"))
      return Response.json({ sessions: removed() || uncertain() ? [] : [row] });
    if (url.pathname.endsWith("/sessions/" + id))
      return removed()
        ? Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 })
        : Response.json({ id, messages: [] });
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
      return Response.json({
        operationId: JSON.parse(String(init.body)).operationId,
        status: "removed",
        generation: 2,
        stores: {
          native: "removed",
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
    }
  },
});
const style = document.createElement("style");
style.textContent = kitCss + appCss + "#scene{display:flex;flex-direction:column;height:100dvh}";
document.head.append(style);
const root = createBrainUiRoot({ storagePrefix: "odysseus-tabs", request: net.request });
const { chat, drafts, connection, deletions } = root.stores;
let seen = false;
const observe = (next: unknown, previous: unknown) => {
  if (removed() && next !== previous && JSON.stringify(next).includes(marker)) seen = true;
};
chat.subscribe((next, previous) => {
  observe(next.buffers, previous.buffers);
  observe(next.deliveries, previous.deliveries);
});
drafts.subscribe((next, previous) => observe(next.drafts, previous.drafts));
connection.getState().setVpnStatus("connected", "odysseus");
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
defineScene({
  ready: () =>
    connection.getState().wsStatus === "connected" &&
    deletions.getState().principal === "odysseus" &&
    root.stores.sessions.getState().loaded,
  async holdDraft() {
    await root.localWork!.restoring();
    drafts.getState().edit(drafts.getState().idFor(id), id, { text: marker });
    await root.localWork!.snapshotNow();
    sessionStorage.setItem("oar-missing", "1");
  },
  allow() {
    sessionStorage.removeItem("oar-missing");
  },
  holdPost() {
    held = Promise.withResolvers<Response>();
  },
  refusePost() {
    localStorage.setItem("oar-busy", "1");
    held!.resolve(
      Response.json({ error: "CHAT_DELETION_REFUSED", reason: "busy" }, { status: 409 }),
    );
  },
  check() {
    return deletions.check(deletions.getState().operations[0]!);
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
  click(label: string) {
    const button = [...document.querySelectorAll<HTMLElement>('button,[role="button"]')].find(
      (el) =>
        (el.ariaLabel === label || el.textContent?.trim() === label) && el.getClientRects().length,
    );
    button?.click();
    return !!button;
  },
  reconnect() {
    net.recover();
    root.connection.reconnectNow();
  },
  async evidence() {
    await root.localWork!.restoring();
    const socket = net.socket();
    return {
      marker: text().includes(marker) || JSON.stringify(drafts.getState().drafts).includes(marker),
      draft: drafts.getState().drafts[drafts.getState().idFor(id)]?.text ?? "",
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
      editor: document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")?.value,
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
