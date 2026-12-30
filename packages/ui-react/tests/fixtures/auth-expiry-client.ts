import { sendReask } from "../../src/components/chat/reask-send.ts";
import { SHARE_MAX_TOTAL_BYTES } from "@schlessera/brain-ui-sdk/protocol";
import { watchMicrophone } from "../browser/offline/fake-microphone.ts";
import { trackKey, tracksFor } from "../../src/lib/draft-tracks.ts";
import { updateHeld } from "../../src/lib/update-holds.ts";
import { createElement, useEffect } from "react";
import { DevicesAgentsTab } from "../../src/components/settings/devices-agents-tab.tsx";
import { useRootStore } from "../../src/root-context.tsx";
import { createRoot } from "react-dom/client";
import { BrainUiProvider, ChatPage, ConnectionGate, createBrainUiRoot } from "../../src/index.ts";
import { createIndexedDbAnswerStorage } from "../../src/lib/answer-delivery/storage.ts";

// The work context kept on this device (#1014), in the real app: the public
// ConnectionGate (whose probe carries the account key) around the public
// ChatPage, on a root whose prefix is the same after a reload.
// `?holdRestore` holds the read of the saved answers before it reaches
// IndexedDB, until seedDuringRestore() lets it go. Writes are never held.
const restoreGate = new URL(location.href).searchParams.has("holdRestore") ? Promise.withResolvers<void>() : null;
let restoreHeld = false;
const storedAnswers = createIndexedDbAnswerStorage("odysseus-auth-expiry:answers");
const root = createBrainUiRoot({ storagePrefix: "odysseus-auth-expiry",
  ...(restoreGate ? { answerStorage: { ...storedAnswers, load: async () => { restoreHeld = true; await restoreGate.promise; return storedAnswers.load(); } } } : {}),
  localCapture:true, config: { appName: "Odysseus’s notebook", assistantName: "Brain" } });
const microphone=watchMicrophone();
function SessionTitle() {
  const sessions = useRootStore("sessions", (s) => s.sessions);
  // `?quiet` mounts nothing that reads the list, as a narrow layout with no open chat does.
  useEffect(() => { if (!new URL(location.href).searchParams.has("quiet")) void root.stores.sessions.getState().refresh(); }, []);
  return createElement("p", null, sessions[0]?.title);
}
const mount = document.getElementById("app");
if (!mount) throw new Error("Local work fixture mount is missing");
createRoot(mount).render(createElement(BrainUiProvider, { root, children: createElement(ConnectionGate, { children: createElement("div", {style:{display:"flex",flexDirection:"column",height:"100%"}},
  createElement("button", {id:"fixture-record", onClick:()=>void root.recordings!.start()}, "Start local recording"),
  createElement(SessionTitle),
  // `?devices` shows the real list of signed-in devices beside the chat.
  new URL(location.href).searchParams.has("devices") ? createElement(DevicesAgentsTab, { active: true }) : null,
  createElement(ChatPage)) }) }));

const draft = () => {
  const drafts = root.stores.drafts.getState();
  return drafts.drafts[drafts.idFor(root.stores.chat.getState().activeSessionId)];
};
/** Why an answer was not kept: the full budget, or that it could not be saved. */
const answerState = (id: string) => {
  const delivery = root.stores.chat.getState().deliveries[id];
  return delivery?.full ?? (delivery?.state === "notSaved" ? "notSaved" : null);
};
const outcome = (p: Promise<unknown>) => p.then((value) => ({ ok: true as const, value }), (error: Error) => ({ ok: false as const, error: error.name }));

/** Saves answers as an earlier visit left them. */
async function seedFresh(key: string, count: number) {
  // The page would take up, and send, what it finds while still reading its queue.
  await root.answers.start();
  for (let i=0; i<count; i++) await root.answerStorage!.put({
    v:1, principalKey:key, submissionId:`${key}-${i}`, requestId:`${key}-request-${i}`, sessionId:"ithaca", turnId:"sail",
    sent:false, submittedAt:Date.now() - 60_000, payload:{kind:"ask_user",answers:{Port:"Ithaca"}},
  });
}

const observed: string[] = [];
root.stores.connection.subscribe((now, before) => {
  if (now.lastError && now.lastError !== before.lastError) observed.push(now.lastError.code);
});
Object.assign(window, {
  __local: {
    observed: () => observed,
    listLoading: () => root.stores.sessions.getState().loading,
    checking: () => root.stores.deletions.getState().validating.size > 0,
    listDevices: () => outcome(root.api.principals()),
    refresh: () => root.stores.sessions.getState().refresh(),
    warning: () => root.stores.sessions.getState().warning,
    titles: () => root.stores.sessions.getState().sessions.map(s=>s.title),
    deliveries: () => Object.keys(root.stores.chat.getState().deliveries),
    heldReplies: () => root.answers.held().length,
    lastClose: () => root.stores.connection.getState().lastCloseCode,
    revoked: () => root.authLock.state.getState().revoked,
    settleReplies: () => root.answers.start(),
    savedReplies: async () => (await root.answerStorage!.load()).length,
    seedReply: async (expired = false) => {
      await root.answers.start();
      const probe = await fetch("/api/vpn-check", { headers: { "X-Brain-Startup":"1" } });
      for (let i=0; i<(expired ? 16 : 1); i++) await root.answerStorage!.put({
        v:1, principalKey: probe.headers.get("X-Brain-Principal")!,
        submissionId:expired ? `voyage-submission-${i}` : "voyage-submission", requestId:`voyage-request-${i}`, sessionId:"ithaca", turnId:"sail",
        sent:false, submittedAt:Date.now() - (expired ? 24 * 60 * 60 * 1000 : 0), payload:{kind:"ask_user",answers:{Port:"Ithaca"}},
      });
    },
    restoreHeld: () => restoreHeld,
    /**
     * Seeds while the page's own read of the queue is still held, then lets that
     * read go. Returns how many seeds the page took up, and so would send. A
     * write made before the release always reaches IndexedDB before the read.
     */
    seedDuringRestore: async (key: string, count: number) => {
      const seeded = seedFresh(key, count);
      const taken = root.answers.start().then(() => root.answers.held().length);
      restoreGate!.resolve();
      // A later reload of this page reads its queue as usual.
      history.replaceState(history.state, "", location.pathname);
      await seeded;
      return taken;
    },
    seedFresh,
    savedOwners: async () => (await root.answerStorage!.load()).map((r) => (r as {principalKey:string}).principalKey),
    submitOwn: async (id: string) => {
      const chat=root.stores.chat.getState();
      chat.setAskUserRequest("ithaca",id,[{question:"Which harbour first?",header:"Harbour",multiSelect:false,options:[{label:"Pylos",description:"Nestor"}]}],"own-turn");
      const outcome=await root.answers.submit({requestId:id,sessionId:"ithaca",turnId:"own-turn",payload:{kind:"ask_user",answers:{Harbour:"Pylos"}}});
      return [outcome, answerState(id)];
    },
    acknowledged: () => Object.values(root.stores.drafts.getState().drafts).some(d => d.host?.snapshots?.some(s => s.state==="dispatched")),
    opens: () => root.stores.connection.getState().socketOpens,
    listed: () => root.stores.sessions.getState().sessions.length,
    reask: () => sendReask(root.stores, null, "Ask about Ithaca", root.connection.send),
    lock: () => root.authLock.state.setState({phase:"locked"}),
    signingOut: () => root.localWorkFlow.state.setState({signingOut:true}),
    switchAccount: () => root.stores.connection.getState().setAccountKey("other-ithaca"),
    signOut: async () => root.localWorkFlow.signOut(await root.localWorkFlow.loss(), false),
    dispose: () => root.dispose(),
    phase:()=>root.authLock.state.getState().phase,
    snapshotFailed:()=>root.authLock.state.getState().snapshotFailed,
    hasSnapshot:()=>root.authLock.hasSnapshot(),
    held:()=>updateHeld(root),
    recording:()=>root.recordings!.list(root.stores.connection.getState().accountKey ? `account:${root.stores.connection.getState().accountKey}` : "unassigned"),
    ended:()=>microphone.streams.flatMap((s)=>s.getTracks().map((t)=>t.readyState === "ended")),
    tracks:()=>{
      const drafts=root.stores.drafts.getState(); const session=root.stores.chat.getState().activeSessionId;
      return tracksFor(root,trackKey(session,drafts.originOf(drafts.idFor(session)))).uploads.files.filter(f=>f.state === "ready").map(f=>f.meta);
    },
    savedThrough:()=>root.authLock.state.getState().savedThroughMs,
    chunkEnds:async()=>{
      const key=root.stores.connection.getState().accountKey!;
      const rows=await root.partitions!.open(`account:${key}`).list("recording:chunk:");
      return rows.map(r=>(r.value as {endMs:number}).endMs);
    },
    readAudio:(key:string,id:string)=>outcome(root.recordings!.playback(`account:${key}`,id)),
    connected: () => root.stores.connection.getState().wsStatus === "connected",
    accountKey: () => root.stores.connection.getState().accountKey,
    vpn: () => root.stores.connection.getState().vpnStatus,
    /** A probe that names another account, as a proxy's upstream user changing would. */
    holdKey: (key: string) => root.stores.connection.getState().setVpnStatus("connected", key),
    // A root that keeps nothing has nothing pending.
    status: () => root.localWork?.status.getState() ?? { failed: false, pending: false },
    activeSessionId: () => root.stores.chat.getState().activeSessionId,
    rotateUnbound: () => { const drafts=root.stores.drafts.getState(); drafts.edit(drafts.fresh,null,{text:"Nestor keeps the route"}); drafts.removed(drafts.fresh); },
    nearLimitTracks: () => { const drafts=root.stores.drafts.getState(); const session=root.stores.chat.getState().activeSessionId; const queue=tracksFor(root,trackKey(session,drafts.originOf(drafts.idFor(session)))).uploads; const meta=queue.files[0]!.meta!; queue.restore([0,1,2].map(i=>({...meta,name:`ithaca-${i}.gpx`,bytes:Math.floor(SHARE_MAX_TOTAL_BYTES/3)}))); },
    draftId: () => root.stores.drafts.getState().fresh,
    openUnbound: (id: string) => { root.stores.drafts.getState().openUnbound(id); root.stores.chat.getState().setActiveSession(null); },
    messages: () => {
      const chat = root.stores.chat.getState();
      return chat.activeSessionId ? chat.buffers[chat.activeSessionId]?.messages.length ?? 0 : 0;
    },
    streaming: () => {
      const chat = root.stores.chat.getState();
      return !!chat.activeSessionId && !!chat.buffers[chat.activeSessionId]?.isStreaming;
    },
    text: () => draft()?.text ?? "",
    /** What the New chat button does. */
    newChat: () => { root.stores.chat.getState().clearMessages(); root.stores.chat.getState().setActiveSession(null); },
    /** Every message this page has sent and not seen settled, as text and state. */
    sends: () => Object.values(root.stores.drafts.getState().sends).map((s) => [s.text, s.state]),
    /** Files this page still uploads for messages that wait for them. */
    uploading: () => Object.values(root.stores.drafts.getState().drafts).flatMap((d) => d.snapshots ?? []).flatMap((s) => s.uploads ?? []).length,
    /** The host's revision of a draft this page has taken in from the host's list. */
    hostRevision: (draftId: string) => root.stores.drafts.getState().drafts[draftId]?.host?.revision ?? 0,
    // Legacy inline images by their frame; image originals (#3155) by the stored record that names their bytes.
    images: () => [...(draft()?.attachments ?? []).map((a) => ({ data: a.attachment.data, mediaType: a.attachment.mediaType, name: a.name })),
      ...(draft()?.files ?? []).filter((f) => f.file.kind === "image").map((f) => ({ data: `${f.file.fileId}:${f.file.sha256}:${f.file.bytes}`, mediaType: f.file.mediaType, name: f.file.incomingName || f.file.name }))],
    allImages: () => Object.values(root.stores.drafts.getState().drafts).flatMap((d) => [...d.attachments.map((a) => ({ data: a.attachment.data, name: a.name })),
      ...(d.files ?? []).filter((f) => f.file.kind === "image").map((f) => ({ data: f.file.fileId, name: f.file.incomingName || f.file.name }))]),
    reviewText: () => root.stores.voice.getState().reviewText,
    /** The review card's text, as a finished dictation leaves it (no microphone in CI). */
    review: (text: string) => root.stores.voice.getState().setReviewText(text),
    /** What the session list's row does. */
    resume: (sessionId: string) => {
      root.stores.chat.getState().clearMessages();
      root.stores.chat.getState().setActiveSession(sessionId);
      root.connection.send({ type: "session_resume", sessionId });
    },
    /** Type into the view's draft and snapshot at once, in one task: the snapshot is the write. */
    editAndSnapshot: (text: string) => {
      const drafts = root.stores.drafts.getState();
      const sessionId = root.stores.chat.getState().activeSessionId;
      drafts.edit(drafts.idFor(sessionId), sessionId, { text });
      return outcome(root.localWork!.snapshotNow());
    },
    restoring: () => root.localWork!.restoring(),
    snapshotNow: () => outcome(root.localWork ? root.localWork.snapshotNow() : Promise.resolve()),
    /** The partition module itself, past any UI. */
    read: (accountKey: string, key: string) => outcome(root.partitions!.open(`account:${accountKey}`).get(key)),
    list: (accountKey: string) => outcome(root.partitions!.open(`account:${accountKey}`).list("")),
    write: (accountKey: string, key: string) => outcome(root.partitions!.open(`account:${accountKey}`).put(key, { v: 1, text: "Polyphemus' cave" })),
    sizes: () => root.partitions!.sizes(),
    /**
     * The first message in view and its top's distance from the transcript's
     * top, measured on message-shell geometry and visual ordinal, independently
     * of the product's saved-anchor attribute. Arrival rows may wrap a shell.
     */
    firstVisible: () => {
      const column = document.querySelector<HTMLElement>("[data-reading-column]");
      const el = column?.closest<HTMLElement>(".overflow-y-auto");
      if (!column || !el) return null;
      const top = el.getBoundingClientRect().top;
      const rows = [...column.children].flatMap(node => {
        if (!(node instanceof HTMLElement)) return [];
        const shell = node.classList.contains("py-4") ? node : node.querySelector<HTMLElement>(":scope > .py-4");
        return shell ? [shell] : [];
      });
      for (const node of rows) {
        const box = node.getBoundingClientRect();
        if (box.bottom <= top) continue;
        // The restored window can start mid-history. Read the fixture's own
        // numbered prose so the measurement stays independent of DOM anchors.
        const match = /(Question|Answer) (\d+)[.:]/.exec(node.textContent ?? "");
        if (!match) throw new Error("Missing numbered transcript row");
        const ordinal = 2 * (Number(match[2]) - 1) + Number(match[1] === "Answer");
        return { anchor: String(ordinal), offset: box.top - top, scrollTop: el.scrollTop };
      }
      return null;
    },
    scrollTo: (top: number) => {
      const el = document.querySelector<HTMLElement>("[data-reading-column]")?.closest<HTMLElement>(".overflow-y-auto");
      if (el) { el.scrollTop = top; el.dispatchEvent(new Event("scroll")); }
    },
  },
});
window.addEventListener("pagehide", () => root.dispose(), { once: true });
