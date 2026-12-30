import { createRoot } from "react-dom/client";
import { useEffect } from "react";
import { ActivityPage, AppShell, BrainUiProvider, ChatPage, GraphPage, createBrainUiRoot, useServiceWorkerUpdates, useUIStore } from "../../src/index.ts";
import { trackerViews } from "../../src/stores/tracker-state.ts";
import { claudeToolPack } from "../../src/components/chat/renderers/claude-tools.tsx";
import { questionProbe } from "./question-call-client";
import { anyStagedTracks } from "../../src/lib/draft-tracks.ts";

// The whole app, as a hosting shell composes it (#953): AppShell with Chat,
// Actions and Graph, on one root with a stable storage prefix, so a reload
// is the same root coming back. The test drives it only through what is on
// screen; this probe reads state and never changes it.
const root = createBrainUiRoot({ storagePrefix: "odysseus-parallel", config: { appName: "Odysseus’s notebook", assistantName: "Brain" } });
// The scripted backend emits real Agent activity; use its built-in drill-in
// renderer without changing ordinary tool rendering in the existing fixture.
root.renderers.register({ backend: "parallel-scripted", renderers: claudeToolPack.renderers.filter((renderer) => renderer.match === "Agent") });

/** `?update`: the hosting shell's service-worker hook too, against the worker the test stands in for (#1150). */
const withUpdates = new URLSearchParams(location.search).has("update");

function UpdateGuard() {
  useServiceWorkerUpdates({ isBusy: false });
  return null;
}

// The hosting shell owns a connection across destinations, including Actions.
function Shell() {
  useEffect(() => root.connection.connect(), []);
  const view = useUIStore((s) => s.activeView);
  return <AppShell>{withUpdates && <UpdateGuard />}{view === "activity" ? <ActivityPage /> : view === "graph" ? <GraphPage /> : <ChatPage />}</AppShell>;
}

const mount = document.getElementById("app");
if (!mount) throw new Error("Parallel-sessions fixture mount is missing");
createRoot(mount).render(<BrainUiProvider root={root}><Shell /></BrainUiProvider>);

/**
 * Every announcement the Working group's live region has spoken, in order:
 * each node added to the region (`aria-relevant="additions"`), and each text
 * rewritten inside one, recorded as it happens and never deduplicated, so a
 * repeat shows up as a second entry.
 */
const spoken: string[] = [];
const inRegion = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest("[data-working-live]") ?? null;
new MutationObserver((records) => {
  for (const record of records) {
    if (record.type === "characterData") {
      if (inRegion(record.target) && record.target.textContent) spoken.push(record.target.textContent);
      continue;
    }
    for (const node of record.addedNodes) {
      // A region mounted with its children is a mount, not an addition to it.
      if (node instanceof Element && node.matches("[data-working-live]")) continue;
      if (inRegion(record.target) && node.textContent) spoken.push(node.textContent);
    }
  }
}).observe(document.body, { childList: true, subtree: true, characterData: true });

// A view's `settled` flag survives a reconnect. Observe the real store read
// boundaries separately, including which native socket caused each read.
const recoveryReads: Record<string, { socket: number; complete: boolean }> = {};
root.stores.trackers.subscribe((state, previous) => {
  for (const id of Object.keys(state.reading)) if (!previous.reading[id]) {
    recoveryReads[id] = { socket: root.stores.connection.getState().socketOpens, complete: false };
  }
  for (const id of Object.keys(previous.reading)) if (!state.reading[id] && recoveryReads[id]) {
    recoveryReads[id] = { ...recoveryReads[id]!, complete: true };
  }
});

Object.assign(window, {
  __activeQuestion: questionProbe(root.stores),
  __parallel: {
    approvalTools: (sessionId: string) => root.stores.chat.getState().buffers[sessionId]?.messages.flatMap((m) => m.toolCalls) ?? [],
    connected: () => root.stores.connection.getState().wsStatus === "connected",
    socketOpens: () => root.stores.connection.getState().socketOpens,
    recoveryReads: () => structuredClone(recoveryReads),
    draftsSupported: () => root.stores.drafts.getState().supported,
    activeSessionId: () => root.stores.chat.getState().activeSessionId,
    view: () => root.stores.ui.getState().activeView,
    views: () => trackerViews(root.stores.trackers.getState(), root.stores.chat.getState().queueNotes)
      .map((v) => ({ sessionId: v.sessionId, state: v.state, pendingKind: v.pendingKind, cleared: v.cleared, turnId: v.turnId, settled: v.settled })),
    records: () => root.stores.trackers.getState().records,
    spoken: () => [...spoken],
    /** The title the session list holds for a session, which labels its announcements. */
    listedTitle: (sessionId: string) => root.stores.sessions.getState().sessions.find((s) => s.id === sessionId)?.title ?? null,
    draft: () => {
      const drafts = root.stores.drafts.getState();
      const d = drafts.drafts[drafts.idFor(root.stores.chat.getState().activeSessionId)];
      return { text: d?.text ?? "", images: (d?.attachments.length ?? 0) + (d?.files ?? []).filter((f) => f.file.kind === "image").length, sessionId: d?.sessionId ?? null };
    },
    outgoing: () => {
      const drafts = root.stores.drafts.getState();
      const draft = drafts.drafts[drafts.idFor(null)];
      const snapshot = draft?.snapshots?.at(-1);
      return snapshot ? { state: snapshot.state, dispatch: snapshot.dispatch, revision: draft?.host?.revision ?? null } : null;
    },
    unbound: () => Object.values(root.stores.drafts.getState().drafts).filter((d) => d.sessionId === null && (d.text || d.attachments.length || d.files?.length)).map((d) => d.text),
    /** The messages of a session's buffer, as roles and text. */
    transcript: (sessionId: string | null) => {
      const chat = root.stores.chat.getState();
      const buffer = sessionId ? chat.buffers[sessionId] : chat.draft;
      return (buffer?.messages ?? []).map((m) => `${m.role}: ${m.content}`);
    },
    streaming: (sessionId: string) => Boolean(root.stores.chat.getState().buffers[sessionId]?.isStreaming),
    /**
     * What a reader has of a session once nothing moves (#6269): its rows with
     * their tools, its activity, its open cards and its unsent messages. Two
     * pages of one host must agree on it, whatever happened to their sockets.
     */
    settled: (sessionId: string) => {
      const buffer = root.stores.chat.getState().buffers[sessionId];
      const drafts = root.stores.drafts.getState();
      return {
        rows: (buffer?.messages ?? []).map((m) => ({
          role: m.role,
          content: m.content,
          tools: m.toolCalls.map((t) => ({ id: t.id, name: t.name, status: t.status, output: t.output })),
        })),
        streaming: Boolean(buffer?.isStreaming),
        spans: Object.values(root.stores.activity.getState().spans).flatMap((byId) => Object.values(byId))
          .filter((s) => s.sessionId === sessionId)
          .map((s) => [s.spanId, s.name, s.outcome ?? null, s.endedAt ?? null])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        sends: Object.values(drafts.sends).filter((s) => s.sessionId === sessionId).map((s) => [s.text, s.state]),
        draft: drafts.drafts[drafts.idFor(sessionId)]?.text ?? "",
        outgoing: (drafts.drafts[drafts.idFor(sessionId)]?.snapshots ?? []).map((s) => [s.text, s.state]),
      };
    },
    /** Every message this page has sent and not seen accepted, as text and state. */
    sends: () => Object.values(root.stores.drafts.getState().sends).map((s) => [s.text, s.state]),
    /** Any view of this root holds a staged track. */
    staged: () => anyStagedTracks(root),
  },
});
window.addEventListener("pagehide", () => root.dispose(), { once: true });
