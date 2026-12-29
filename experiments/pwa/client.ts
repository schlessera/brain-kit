import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import {
  AppShell,
  ConnectionGate,
  BrainUiProvider,
  ChatPage,
  createBrainUiRoot,
} from "../../packages/ui-react/src/index";
import { SpanPayload } from "../../packages/ui-react/src/components/activity/span-bits";

function start() {
  const root = createBrainUiRoot({
    storagePrefix: "ithaca",
    config: { appName: "Ithaca", assistantName: "Brain" },
  });
  const { chat, connection, activity, sessions, drafts, ui } = root.stores;
  createRoot(document.getElementById("app")!).render(
    h(BrainUiProvider, {
      root,
      children: h(ConnectionGate, { children: h(AppShell, { children: h(ChatPage) }) }),
    }),
  );
  const row = createRoot(document.getElementById("row")!);
  Object.assign(window, {
    state: () => {
      const buffer = chat.getState().buffers.ithaca;
      return {
        connected: connection.getState().wsStatus === "connected",
        count: buffer?.messages.length,
        streaming: buffer?.isStreaming,
        loading: sessions.getState().loading,
        sessions: sessions.getState().sessions.length,
        drafts: Object.values(drafts.getState().drafts).filter((d) => d.text.startsWith("Draft "))
          .length,
        history: Object.keys(activity.getState().spans).filter((id) => id.startsWith("return-"))
          .length,
        tools: Object.values(activity.getState().spans)
          .flatMap((byId) => Object.values(byId))
          .filter((s) => s.kind === "tool" && s.spanId.startsWith("sail-"))
          .map((s) => s.spanId),
      };
    },
    panel: (value: boolean) => ui.getState().setSessionPanelOpen(value),
    readTranscript: (sessionId: string) => {
      const current = chat.getState();
      const session = current.buffers[sessionId];
      return {
        count: session?.messages.length,
        start: session?.historyPage?.startIndex ?? 0,
        settles: current.historySettles[sessionId] ?? 0,
        loading: session?.historyPage?.status === "loading",
      };
    },
    contents: (sessionId: string) =>
      chat
        .getState()
        .buffers[sessionId]?.messages.map((m) => [
          m.content,
          m.toolCalls.map((t) => [t.id, t.output]),
        ]),
    earlier: (sessionId: string) =>
      root.connection.send({
        type: "session_resume",
        sessionId,
        beforeIndex: chat.getState().buffers[sessionId]?.historyPage?.startIndex,
        limit: 100,
      }),
    restore: (sessionId: string, anchor: string) =>
      root.localWork!.restore.setState({ scroll: { sessionId, anchor, offset: 60 } }),
    linkChats: (sessionId: string) =>
      root.stores.handoff
        .getState()
        .addLink(
          sessionId,
          { sessionId: "ship-3", title: "Crossing", afterTurns: 10 },
          { sessionId, title: "Ithaca" },
        ),
    resume: (sessionId = "ithaca") => {
      chat.getState().clearMessages();
      chat.getState().setActiveSession(sessionId);
      root.connection.send({ type: "session_resume", sessionId });
    },
    expand: (spanId: string | null) =>
      row.render(
        spanId ? h(BrainUiProvider, { root, children: h(SpanPayload, { spanId }) }) : null,
      ),
  });
  window.addEventListener("pagehide", () => root.dispose(), { once: true });
}
Object.assign(window, { start });
