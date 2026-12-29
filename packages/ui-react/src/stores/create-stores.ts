import type { StoreApi } from "zustand/vanilla";
import { createSafetyStore, type SafetyState } from "./safety-state.js";
import { createContentRendererStore } from "./content-renderer-state.js";
import { createUIStore } from "./ui-state.js";
import { createConnectionStore } from "./connection-state.js";
import { createProviderStore } from "./provider-state.js";
import { createChatStore } from "./chat-state.js";
import { createFileStore } from "./file-state.js";
import { createGraphStore } from "./graph-state.js";
import { createActivityStore } from "./activity-state.js";
import { createPrincipalStore } from "./principal-state.js";
import { createInboxStore } from "./inbox-state.js";
import { createMaskStore } from "./mask-state.js";
import { createMarkupStore } from "./markup-state.js";
import { createSecretRequestStore } from "./secret-request-state.js";
import { createShareStore } from "./share-state.js";
import { createHandoffStore } from "./handoff-state.js";
import { createSessionExportStore } from "./session-export-state.js";
import { createFollowUpStore } from "./follow-up-state.js";
import { createVoiceStore } from "../voice/voice-state.js";
import { createTrackerStore } from "./tracker-state.js";
import { createSessionListStore } from "./session-list-state.js";
import { createDraftStore } from "./draft-state.js";
import { createAttachmentReadStore, type AttachmentReadState } from "./attachment-read-state.js";
import type { StoreEnvironment } from "./store-environment.js";

export function createBrainStores(env: StoreEnvironment) {
  const provider = createProviderStore(env);
  const handoff = createHandoffStore(env);
  // Every composer's draft (D52 §5): New chat gives the new-chat view a fresh one.
  const drafts = createDraftStore();
  const contentRenderers = createContentRendererStore(env);
  return {
    contentRenderers,
    provider,
    safety: createSafetyStore() satisfies StoreApi<SafetyState>,
    drafts,
    chat: createChatStore(env, provider, drafts),
    ui: createUIStore(env),
    connection: createConnectionStore(),
    file: createFileStore(env, () => contentRenderers.getState().declarations),
    graph: createGraphStore(env),
    activity: createActivityStore(env),
    inbox: createInboxStore(),
    principal: createPrincipalStore(env),
    mask: createMaskStore(),
    markup: createMarkupStore(),
    /** Open secret capture cards (#5703); never a value. */
    secrets: createSecretRequestStore(),
    share: createShareStore(),
    handoff,
    /** The open session export sheet (#2778). */
    sessionExport: createSessionExportStore(),
    followUp: createFollowUpStore(),
    /** What the agent read of each sent composer original (#3155, #3589). */
    attachmentReads: createAttachmentReadStore() satisfies StoreApi<AttachmentReadState>,
    voice: createVoiceStore(env),
    trackers: createTrackerStore(env),
    // The list is where handoff links live (#61): every answer indexes them.
    sessions: createSessionListStore(env, (sessions) => handoff.getState().setLinks(sessions)),
  };
}

export type BrainStores = ReturnType<typeof createBrainStores>;
