import type { ClientMessage, ThinkingLevel } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import {
  bindableFiles,
  draftFiles,
  savedSnapshots,
  type ComposerDraft,
  type ComposerSnapshot,
} from "../stores/draft-state.js";
import { noteTurnSend } from "../ws-client/turn-clock.js";
import { queuedBlocking, queuedPending } from "./attachment-queue.js";
import { detectClientEnvironment } from "./client-environment.js";
import { filesFor } from "./draft-files.js";
import { trackKey } from "./draft-tracks.js";
import { framesFor } from "./image-frames.js";
import { takeLostPhotos } from "./local-work.js";
import type { SendHoldDraft, SendHoldFacts } from "./send-hold.js";

/**
 * A draft's side of a send: the facts `sendHold` decides on, and the outgoing
 * snapshot. They read the draft by its id, so a send that waited goes out the
 * same whether its draft is on screen or not (#6585).
 */

function queueOf(root: BrainUiServices, draftId: string, sessionId: string | null) {
  const origin = root.stores.drafts.getState().originOf(draftId);
  const { queue } = filesFor(root, trackKey(sessionId, origin), sessionId);
  // A held snapshot's uploads are that message's.
  return { queue, own: queue.files.filter((item) => !item.snapshotId) };
}

/** The composer's own queued files, for `sendHold`: those not yet bound to a snapshot. */
export function queuedHold(
  root: BrainUiServices,
  draftId: string,
  sessionId: string | null,
): SendHoldFacts["queued"] {
  const { own } = queueOf(root, draftId, sessionId);
  return { blocking: own.some(queuedBlocking), pending: own.some(queuedPending) };
}

/**
 * A Send's snapshot the host has not acknowledged yet, a Send again replacement among them, or a
 * delete of the draft still out: the next message waits, whichever path would send it (#4567).
 */
function waitsForLastMessage(root: BrainUiServices, d: ComposerDraft): boolean {
  return (
    root.stores.drafts.getState().deletingDrafts[d.draftId] === true ||
    savedSnapshots(d).some((x) => !d.host?.snapshots?.some((h) => h.snapshotId === x.snapshotId))
  );
}

/**
 * A draft's facts for `sendHold` (#3155, #4829). Required uploads and the
 * save that binds their originals hold it; a file the host refused, a
 * failed upload or one carried from another draft id blocks it until
 * retried or removed. Unread PDF or text contents never hold it.
 */
export function draftHold(
  root: BrainUiServices,
  d: ComposerDraft | undefined,
): SendHoldDraft | null {
  if (!d) return null;
  return {
    foreignFiles: draftFiles(d).some((f) => f.lineage !== d.draftId),
    hasFiles: draftFiles(d).length > 0,
    refusedThisEdit: d.failure?.kind === "refused" && d.failure.edit === d.edit,
    saveFailed: !!d.failure && d.failure.kind !== "unsaved" && d.failure.kind !== "refused",
    conflict: !!d.conflict,
    acknowledged: d.host !== null && d.host.edit === d.edit,
    framesReady: () =>
      framesFor(
        root,
        bindableFiles(d).map((f) => f.file),
        d.attachments,
      ) !== null,
    waitsForLastMessage: waitsForLastMessage(root, d),
  };
}

/** What a message takes from the composer at the press of Send. Its text and files are the draft's. */
export interface SendChoices {
  /** When Send was pressed. */
  at: number;
  source: "typed" | "voice-dictate";
  profileDraftId?: string;
  thinkingLevel?: ThinkingLevel;
  providerId?: string;
}

/**
 * Send on a host that keeps snapshots (rev 5 §1–§2). The snapshot binds
 * the stored originals at once and owns the uploads still running; it is
 * `held` while any runs, else `dispatched`. Nothing is sent before the
 * host acknowledges the save that creates it: that save is the slot's
 * reservation, and a full chat refuses it with nothing sent.
 */
export function createOutgoing(
  root: BrainUiServices,
  draftId: string,
  sessionId: string | null,
  { at, ...choices }: SendChoices,
): { requestId: string; text: string } {
  const store = root.stores.drafts.getState();
  const current = store.drafts[draftId];
  const written = current?.text ?? "";
  const requestId = crypto.randomUUID();
  noteTurnSend(root.stores, requestId, at);
  const { queue, own } = queueOf(root, draftId, sessionId);
  const pending = own.filter(queuedPending).map((item) => item.id);
  const message: Extract<ClientMessage, { type: "chat_message" }> = {
    type: "chat_message",
    text: written.trim(),
    ...(sessionId ? { sessionId } : {}),
    requestId,
    client: detectClientEnvironment(),
    ...choices,
  };
  const snapshot: ComposerSnapshot = {
    snapshotId: crypto.randomUUID(),
    requestId,
    text: message.text,
    files: (current ? bindableFiles(current) : []).map(({ file }) => ({
      fileId: file.fileId,
      file,
    })),
    state: pending.length > 0 ? "held" : "dispatched",
    createdAt: null,
    message,
    ...(pending.length > 0 ? { uploads: pending } : { dispatch: "due" as const }),
  };
  if (pending.length > 0) queue.assign(pending, snapshot.snapshotId);
  store.createSnapshot(draftId, sessionId, snapshot, written);
  // What an earlier page lost of this message (#6585) is no longer missing from the next one.
  takeLostPhotos(root.localWork, draftId, sessionId);
  return { requestId, text: message.text };
}
