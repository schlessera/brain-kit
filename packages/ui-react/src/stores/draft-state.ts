import { createStore } from "zustand/vanilla";
import {
  SESSION_DRAFT_LIMITS,
  type ClientMessage,
  type Draft,
  type DraftRef,
  type AttachmentFile,
  type AttachmentLimits,
  type SessionDraftLimits,
  type SharedFileMeta,
  type DraftSnapshot,
  type DraftSnapshotState,
  type DraftSnapshotWrite,
  type PhotoSetResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import type { PendingAttachment } from "../lib/image-attachments.js";
import { attachmentFromDraft, mintDraftId } from "../lib/drafts.js";

/**
 * Every composer's draft, owned by the root (D52 §5, #951).
 *
 * A composer belongs to `{draftId, sessionId | null, revision}`. `draftId`
 * is a client UUID, so there is no shared null-session bucket: the new-chat
 * view shows `fresh`, and New chat gives it a new identity, so the old one
 * stays where it was. A session shows the draft whose `sessionId` is its
 * own. View unmounts, remounts and transcript-buffer eviction never touch
 * this store, and nothing here is ever sent: a send takes an immutable
 * snapshot (`sends`), and only the host's answer for that request settles
 * it.
 *
 * Content is kept here whatever the host says. Saving is the draft client's
 * (`lib/draft-client.ts`): `host` is what the host acknowledged, never what
 * was asked of it, so a draft reads as saved only when its edit generation
 * is the acknowledged one.
 */

type DraftSaveFailure =
  /**
   * Dirty and unreachable, or a transient refusal: retried with backoff.
   * `lost`: the request got no answer at all, so the host may hold it
   * (#3155); Check again reads the draft to find out.
   */
  | { kind: "unsaved"; lost?: true }
  /** 413: `limit` bytes (or images), named by `bound`. */
  | { kind: "too_large"; limit: number; bound: string }
  /** 507: the host keeps `limit` drafts, or bytes, already. */
  | { kind: "full"; limit: number; bound: string }
  /**
   * 400 (#4566): the host refused this edit as it is and would refuse it
   * again. Not sent again until the content changes: `edit` is the
   * generation refused, and `reason` the host's message.
   */
  | { kind: "refused"; edit: number; reason: string };

/**
 * A composer original the host stored for a draft (#3155). `lineage` is the
 * draft id it was uploaded to: the host binds a file only to that draft, so
 * one carried to another id (a rotation, a kept copy) cannot be saved or
 * sent there, and reads as needing to be chosen again.
 */
export interface DraftFile {
  file: AttachmentFile;
  lineage: string;
}

/**
 * The lineage of an original the host said it no longer stores (#4566): no
 * draft id is this (the host's draft ids cannot contain `~`), so it reads as
 * needing to be chosen again, like one carried from another id, and no save
 * lists it.
 */
export const GONE_LINEAGE = "~gone";

const NO_FILES: readonly DraftFile[] = [];
/** A draft's originals; none when it was built without the field. */
export const draftFiles = (d: Pick<ComposerDraft, "files"> | undefined): readonly DraftFile[] =>
  d?.files ?? NO_FILES;
/** The originals of a draft its own id can bind. */
export const bindableFiles = (d: Pick<ComposerDraft, "draftId" | "files">): DraftFile[] =>
  draftFiles(d).filter((f) => f.lineage === d.draftId);

/** Why a snapshot came back unsent. Local: a snapshot restored after a reload says only "Not sent". */
type SnapshotReturn =
  | { kind: "cancelled" }
  /** A file it waited for was not stored, or the host refused the message. */
  | { kind: "failed" | "refused"; file?: string; reason: string };

/**
 * One outgoing snapshot of a draft (#3155, design brief rev 5 §2): the exact
 * text and files of one send that is held, returned unsent, or dispatched
 * and not yet confirmed. The host keeps the list (`Draft.snapshots`); every
 * save writes all of it. Fields marked local never reach the host.
 */
export interface ComposerSnapshot {
  snapshotId: string;
  requestId: string;
  text: string;
  /** Older hosts return ids only. A record list can also tell us which originals are missing. */
  files: { fileId: string; file?: AttachmentFile; missing?: true }[];
  state: DraftSnapshotState;
  /** The host's creation time, once known. */
  createdAt: number | null;
  /** Local: queue items still uploading for this held snapshot. */
  uploads?: string[];
  /** Local: why it returned. */
  why?: SnapshotReturn;
  /** Local: a held snapshot restored after a reload. It waits for an explicit Send. */
  paused?: boolean;
  /** Local: its files' records and previews are being read, for the Send that was tapped (#3987). */
  preparing?: boolean;
  /** Local: this tab owes its `chat_message` once the host holds it dispatched (`due`), or sent it (`sent`). */
  dispatch?: "due" | "sent";
  /** Local: the frame as composed at Send, without `draftRef` and `attachmentRefs`. */
  message?: Extract<ClientMessage, { type: "chat_message" }>;
  /** Local: Send again replaces this snapshot, which is returned and deleted first. */
  replaces?: string;
  /** Local: replaced by Send again; returned if the host holds it, then left out of the list. Never drawn. */
  retiring?: boolean;
  /**
   * Local: the draft it was stored under, which the host no longer has, so the
   * host may have accepted it (#6771). It is kept for the reader to decide on,
   * and no save names it again.
   */
  gone?: string;
}

/** A snapshot as a save names it. */
const snapshotWrite = (
  s: ComposerSnapshot,
  state: DraftSnapshotState = s.state,
): DraftSnapshotWrite => ({
  snapshotId: s.snapshotId,
  requestId: s.requestId,
  text: s.text,
  fileIds: s.files.map((f) => f.fileId),
  state,
});

const NO_SNAPSHOTS: readonly ComposerSnapshot[] = [];
/** A draft's snapshots; none when it was built without the field. */
export const draftSnapshots = (
  d: Pick<ComposerDraft, "snapshots"> | undefined,
): readonly ComposerSnapshot[] => d?.snapshots ?? NO_SNAPSHOTS;
/** The ones a save writes: all but those whose draft is gone from the host. */
export const savedSnapshots = (
  d: Pick<ComposerDraft, "snapshots"> | undefined,
): readonly ComposerSnapshot[] => draftSnapshots(d).filter((s) => s.gone === undefined);
/** The draft holds snapshots, here or on the host: it is never deleted as empty. */
export const holdsSnapshots = (d: Pick<ComposerDraft, "snapshots" | "host">): boolean =>
  draftSnapshots(d).length > 0 || (d.host?.snapshots?.length ?? 0) > 0;

/**
 * The list the next save writes, and whether it is the whole local list.
 * Send again is two saves, because only a returned snapshot may be left out:
 * the replaced one is returned first, then dropped as its successor is
 * created, so the swap never needs a free slot.
 */
export function snapshotSaveList(d: Pick<ComposerDraft, "snapshots" | "host">): {
  writes: DraftSnapshotWrite[];
  complete: boolean;
} {
  const host = new Map((d.host?.snapshots ?? []).map((s) => [s.snapshotId, s]));
  const writes: DraftSnapshotWrite[] = [];
  let complete = true;
  for (const s of savedSnapshots(d)) {
    if (s.retiring) {
      const stored = host.get(s.snapshotId);
      if (!stored || stored.state === "returned") continue;
      writes.push(snapshotWrite(s, "returned"));
      complete = false;
      continue;
    }
    // Created in the same save that drops the returned one: the slot passes straight across.
    if (s.replaces && host.has(s.replaces) && host.get(s.replaces)!.state !== "returned") {
      complete = false;
      continue;
    }
    writes.push(snapshotWrite(s));
  }
  return { writes, complete };
}

/** Only the fields of a save participate in acknowledging one, regardless of record or key order. */
function savedSnapshot({
  snapshotId,
  requestId,
  text,
  fileIds,
  state,
}: DraftSnapshot): DraftSnapshotWrite {
  return { snapshotId, requestId, text, fileIds: [...fileIds], state };
}

/** Match by id, never position: the host leaves unavailable originals out of files (#6626). */
export function snapshotFiles(
  host: DraftSnapshot,
  local?: ComposerSnapshot,
): ComposerSnapshot["files"] {
  return host.fileIds.map((fileId) => {
    if (!host.files) return local?.files.find((f) => f.fileId === fileId) ?? { fileId };
    const file = host.files.find((f) => f.fileId === fileId);
    return file ? { fileId, file } : { fileId, missing: true };
  });
}

/** An acknowledgement or a re-read of our edit can reveal a missing file.
 * Keep local changes, including uploads that joined after that save. */
function refreshSnapshot(local: ComposerSnapshot, host?: DraftSnapshot): ComposerSnapshot {
  if (!host) return local;
  const records = snapshotFiles(host, local);
  return {
    ...local,
    createdAt: local.createdAt ?? host.createdAt,
    files: local.files.map((file) => records.find((r) => r.fileId === file.fileId) ?? file),
  };
}

/** How far a message has gone: the host never takes one back to an earlier stage (#4566). */
const SNAPSHOT_STAGE: Record<ComposerSnapshot["state"], number> = {
  held: 0,
  dispatched: 1,
  returned: 2,
};

/** A host list as this tab keeps it: held ones restored are paused, and what this tab knew of each is kept. */
function mergeSnapshots(
  local: readonly ComposerSnapshot[] | undefined,
  host: readonly DraftSnapshot[] | undefined,
): ComposerSnapshot[] {
  const known = new Map((local ?? []).map((s) => [s.snapshotId, s]));
  const merged = (host ?? []).map((h): ComposerSnapshot => {
    const mine = known.get(h.snapshotId);
    const files = snapshotFiles(h, mine);
    if (!mine)
      return {
        snapshotId: h.snapshotId,
        requestId: h.requestId,
        text: h.text,
        files,
        state: h.state,
        createdAt: h.createdAt,
        ...(h.state === "held" ? { paused: true } : {}),
      };
    const { uploads, why, paused, preparing, dispatch, message, replaces } = mine;
    return {
      snapshotId: h.snapshotId,
      requestId: h.requestId,
      text: h.text,
      files,
      state: h.state,
      createdAt: h.createdAt,
      ...(h.state === "held" && uploads ? { uploads } : {}),
      // Why a Send or Send again here stopped, while the message is still where it was (#3987).
      ...((h.state === "returned" ||
        (h.state === "held" && paused) ||
        (h.state === "dispatched" && mine.state === "dispatched")) &&
      why
        ? { why }
        : {}),
      ...(h.state === "held" && paused ? { paused } : {}),
      ...(preparing ? { preparing } : {}),
      ...(dispatch ? { dispatch } : {}),
      ...(message ? { message } : {}),
      ...(replaces ? { replaces } : {}),
    };
  });
  // The host does not know these any more: only this page can keep them.
  return [...(local ?? []).filter((s) => s.gone !== undefined), ...merged];
}

/** What the host acknowledged for a draft: its revision, and the local edit it holds. */
interface DraftHostCopy {
  revision: number;
  /** The `edit` generation this revision holds; -1 when it holds another device's. */
  edit: number;
  sessionId: string | null;
  attachmentIds: string[];
  /** The originals this revision binds (#3155); absent on a host without composer files. */
  fileIds?: string[];
  /** The snapshot list this revision holds (#3155); absent on a host without snapshots. */
  snapshots?: DraftSnapshotWrite[];
  /** The host's `updatedAt` for this revision. */
  updatedAt: number;
}

export interface ComposerDraft {
  draftId: string;
  sessionId: string | null;
  text: string;
  attachments: PendingAttachment[];
  /**
   * Stored composer originals, in display order (#3155). Saved only when
   * `host.fileIds` lists them. Optional: a draft built by older code or a
   * kept device record has none; read it through `draftFiles`.
   */
  files?: DraftFile[];
  /**
   * Outgoing snapshots, oldest first (#3155). Saved with the draft: a change
   * bumps `edit` like any content. Optional; read it through `draftSnapshots`.
   */
  snapshots?: ComposerSnapshot[];
  /** Local clock of the last change: the Sessions row's age and the compare sheet's time. */
  editedAt: number;
  /** A locally accepted transcript waits for a user edit/send before host sync. */
  deviceOnly?: boolean;
  /** @internal A committed device adoption fences older host operations. */
  deviceEpoch?: number;
  /** @internal A device-local keep-both branch; its other version stays reachable. */
  deviceConflict?: { otherId: string; sessionId: string | null };
  /** Words a voice-only chat put in this unbound draft: they go when that chat does. */
  spoken?: readonly SpokenWords[];
  /** Bumped by every change to the content. */
  edit: number;
  host: DraftHostCopy | null;
  /** The host attachment id each image was uploaded as, to this draft id. */
  uploads: ReadonlyMap<PendingAttachment, string>;
  failure: DraftSaveFailure | null;
  /** A save of this draft has been in flight since then. */
  savingSince: number | null;
  /**
   * Another device's version: the same draft at a newer revision
   * (`sameId`), or a second draft for the same session. Nothing overwrites
   * either side until the reader chooses.
   */
  conflict: { other: Draft; sameId: boolean } | null;
  /** A save of this id got no answer before the host acknowledged any: it may have been stored. */
  uncertain: boolean;
  /** The accepted request that started this draft's session, to bind it on the host. */
  bind: { sessionId: string; requestId: string } | null;
}

/** Recognized words, and the retained voice chat (`dialogue:<owner>`) they are from. */
interface SpokenWords {
  chat: string;
  text: string;
}

type DraftSendState = "pending" | "accepted" | "refused" | "unconfirmed";

/** One send: an immutable snapshot of what left the composer (D52 §5). */
export interface DraftSend {
  requestId: string;
  /** The request id it was first sent under: Send again keeps it, so the composer can follow its effort choice. */
  origin?: string;
  draftId: string;
  /** Where it was sent: its session, or null for the message that starts one. */
  sessionId: string | null;
  text: string;
  attachments: PendingAttachment[];
  /** Track files the message referenced, as the transcript draws them. */
  files?: SharedFileMeta[];
  /** Composer originals the message named in `attachmentRefs` (#3155). */
  attachmentFiles?: DraftFile[];
  /** The staged track entries it carried, removed only once the host accepts it. */
  tracks?: { key: string; ids: string[] };
  /** The outgoing snapshot it sends (#3155): its bubble, not a review block, stands for it. */
  snapshotId?: string;
  /** The saved revision the message names, when it was sent from one. */
  draftRef: DraftRef | null;
  /** The frame as sent, for Send again (which gives it a new `requestId`). */
  message: Extract<ClientMessage, { type: "chat_message" }>;
  state: DraftSendState;
  /** Why it is unconfirmed: the socket went, or the host refused a frame it did not name. */
  reason?: "disconnected" | "uncorrelated";
  /** What the last `Check again` found, until the next. */
  checked?: "cant_check" | "checking";
  checkReason?: string;
  acceptedSessionId?: string;
  sentAt: number;
}

export type DraftConflictChoice = "mine" | "other" | "both";

/**
 * How the last Open other version ended, where it says so (#4567). `from`
 * outcomes belong to the draft the switch left: it was cancelled by a
 * change of view, failed, or found the other version nowhere. `unattached`
 * belongs to the draft it opened: the other version has no live chat, so it
 * is open on its own in the new-chat view.
 */
type VersionSwitchNote =
  | { draftId: string; outcome: "cancelled" | "failed" | "missing" | "chat_gone" }
  | { draftId: string; outcome: "unattached" };

/**
 * A draft as this device kept it (#1014): its content, and the host
 * revision it last knew. `clean` says the content is that revision.
 */
export interface LocalDraft {
  draftId: string;
  sessionId: string | null;
  text: string;
  attachments: PendingAttachment[];
  /** Stored originals, by reference (#3155): the bytes stay on the host. */
  files?: DraftFile[];
  editedAt: number;
  /** A locally accepted transcript waits for a user edit/send before host sync. */
  deviceOnly?: boolean;
  /** @internal A device-local keep-both branch; its other version stays reachable. */
  deviceConflict?: { otherId: string; sessionId: string | null };
  host: { revision: number; sessionId: string | null; updatedAt: number; clean: boolean } | null;
  spoken?: readonly SpokenWords[];
  /** A first save got no answer: the host may hold it, and a reconciliation is owed (#1214). */
  uncertain?: boolean;
  /** The host refused this content as it is (#4566): its reason. Not sent again until it changes. */
  refused?: string;
  /** An accepted first message's session, still to be bound on the host (#1214). */
  bind?: { sessionId: string; requestId: string } | null;
}

/** One login's work with no chat to check it against, while the page holds another login. */
interface ParkedWork {
  /** The account that login was known to be; null while it was not. */
  account: string | null;
  drafts: Record<string, ComposerDraft>;
  sends: Record<string, DraftSend>;
  fresh: string;
  orphans: DraftStoreState["orphans"];
}

export interface DraftStoreState {
  /** Only what the current login may see, save and send. */
  drafts: Record<string, ComposerDraft>;
  /**
   * Work of earlier logins, by `principalKey` ("" for a host that names
   * none). A sign-in mints a new principal, so the next login can be the
   * same person or another one: nothing here is listed, shown, saved or
   * sent until its login returns or the host names the same account.
   */
  parked: Readonly<Record<string, ParkedWork>>;
  /** The login changed and the host has not said which account it is. */
  unverified: boolean;
  /** The draft the new-chat view shows. Not stored until it has content. */
  fresh: string;
  sends: Record<string, DraftSend>;
  /** `server_hello.capabilities.sessionDrafts`; null until a hello. */
  supported: boolean | null;
  limits: SessionDraftLimits;
  /** `server_hello.attachmentLimits` when the host keeps composer originals (`composerFiles`); else null. */
  fileLimits: AttachmentLimits | null;
  /** Host drafts to delete at a revision: a rotated-away id, or the losing side of a choice. */
  orphans: Array<{ draftId: string; revision: number }>;
  /**
   * The host keeps outgoing snapshots (#3155): it advertises `composerFiles`
   * and `sessionDraftLimits.maxOutgoingSnapshots`. Off, a send keeps D52's
   * tab-local path.
   */
  snapshotsOn: boolean;
  /**
   * The last creating save this tab made was refused with `409
   * DRAFT_OUTGOING_FULL` (#3155): the chat it names shows the queue-full
   * notice until this tab frees a slot.
   */
  outgoingFull: { draftId: string; sessionId: string | null; limit: number } | null;
  /**
   * Local: drafts whose delete is out (#4567), by id. Send waits until it answers. Kept beside the
   * drafts, not on one, so a fork or a rotation that copies a draft never copies its delete.
   */
  deletingDrafts: Readonly<Record<string, true>>;
  /** How the last Open other version ended (#4567), until the next one. */
  versionSwitch: VersionSwitchNote | null;
  /** @internal Where drafts' late work goes, and which previews a send owns (#5264). */
  links: DraftLinks;

  /**
   * The id a draft lives under now: a rotation hands its content to a
   * successor, and a draft forgotten as its session accepted it hands later
   * work to that session's draft.
   */
  resolveId(draftId: string): string;
  /** Associate retained composer content with the session created by an accepted voice request. */
  associateVoice(
    draftId: string,
    sessionId: string,
    requestId: string,
    sourceSessionId?: string,
  ): void;
  /** Resolve a late write's identity and session together, including retired drafts. */
  resolveTarget(
    draftId: string,
    sessionId: string | null,
  ): { draftId: string; sessionId: string | null };
  /**
   * This page's own message named the draft and has no answer here yet, so
   * the host may have consumed the draft with it (#6810). What the draft
   * still holds goes on under its next id once the answer is in.
   */
  mayBeConsumed(draftId: string): boolean;
  /** The first id of a draft's line of rotations: what its staged tracks are kept under. */
  originOf(draftId: string): string;
  /** @internal The editable target of an immutable send snapshot. */
  sendDraftId(requestId: string): string | undefined;
  /**
   * Forget one session's editable drafts, links and held sends. Returns every id those drafts had,
   * parked ones included: whatever else is kept under one of them ends too.
   */
  retire(sessionId: string): string[];
  /**
   * Another login: park the previous one's unbound work (`all`: every draft,
   * for a host that cannot check a chat) and bring back `next`'s. Returns
   * the logins whose work is back.
   */
  switchLogin(
    previous: string | null,
    next: string | null,
    options: { account: string | null; all?: boolean; orphans?: DraftStoreState["orphans"] },
  ): string[];
  /** The host named the current login's account: that account's work is back. Returns its logins. */
  accountVerified(account: string): string[];
  /** The root is going: previews no transcript message owns are released. */
  release(): void;
  /** The draft a view shows: its session's, or `fresh`. Pure; mints nothing into state. */
  idFor(sessionId: string | null): string;
  /** Change a draft's content; a draft emptied with nothing on the host is forgotten. */
  edit(
    draftId: string,
    sessionId: string | null,
    patch: {
      text?: string;
      attachments?: PendingAttachment[];
      files?: DraftFile[];
      deviceOnly?: boolean;
      /** Recognized words now in `text`, in place of `was`. */
      spoken?: SpokenWords & { was?: string };
    },
  ): void;
  /**
   * What a take heard before its chat closed, kept in that chat's draft.
   * Nothing shows or saves it while the chat is closed, and `retire` drops it.
   */
  recoverTake(sessionId: string, heard: string): void;
  /** These previews belong to a transcript message now: never revoked here. */
  transfer(attachments: readonly PendingAttachment[]): void;
  /** New chat: the new-chat view gets a fresh identity; the old draft stays where it is. */
  newChat(): void;
  /** Open an unbound draft in the new-chat view (a Sessions Draft entry). */
  openUnbound(draftId: string): void;
  /**
   * Drafts this device kept, after a reload (#1014). Anything this page
   * already holds is newer and stays: a kept draft only fills a gap. One
   * the host had acknowledged keeps that revision, so the host's newer
   * version replaces a clean one and meets a dirty one as a conflict.
   */
  restoreLocal(drafts: readonly LocalDraft[]): void;

  /**
   * A send left the composer: the snapshot is kept, and the draft's content
   * goes, though the host still holds the revision the message names until
   * the host consumes it. Returns the `draftRef` the message carries.
   */
  beginSend(
    send: Omit<DraftSend, "state" | "sentAt" | "draftRef">,
    consumedText: string,
  ): DraftRef | null;
  /** The frame never left: the content goes back where it was. */
  sendFailed(requestId: string): void;
  accepted(requestId: string, sessionId: string | undefined): void;
  /** The host refused it: nothing was consumed, so the content goes back. `reason` replaces the generic copy. */
  refused(requestId: string, reason?: string): void;
  unconfirmed(reason: "disconnected" | "uncorrelated", only?: string): string[];
  /** Edit (the review block): the text and images go back into the draft. */
  editSend(requestId: string): void;
  /** Send again under a new request id; returns the message to send, or null. */
  resend(requestId: string, nextRequestId: string): DraftSend | null;
  /** @internal A send replaced by Send again of its snapshot: an answer for it now finds nothing. */
  abandonSend(requestId: string): void;
  /** @internal The new-chat view shows this draft (a new chat's held first message acts in its own chat). */
  showNewChat(draftId: string): void;
  setChecked(requestId: string, checked: DraftSend["checked"], reason?: string): void;

  // Outgoing snapshots (#3155). Each change is the draft's next revision.
  /** Send: the snapshot joins the list and its text and files leave the composer, in one change. */
  createSnapshot(
    draftId: string,
    sessionId: string | null,
    snapshot: ComposerSnapshot,
    consumedText: string,
  ): void;
  /** Change one snapshot. `local` keeps it out of the next save (a field the host never sees). */
  patchSnapshot(
    draftId: string,
    snapshotId: string,
    patch: Partial<ComposerSnapshot>,
    local?: boolean,
  ): void;
  /** The creating save was refused at the chat's limit: nothing was sent, and the content goes back. */
  snapshotsRefused(draftId: string, snapshotIds: readonly string[], limit: number): void;
  /** One of a held snapshot's uploads was stored: it binds the file. */
  snapshotStored(draftId: string, snapshotId: string, itemId: string, file: AttachmentFile): void;
  /** One of a held snapshot's uploads was not stored: it returns, naming the file. */
  snapshotUploadFailed(
    draftId: string,
    snapshotId: string,
    itemId: string,
    why: SnapshotReturn,
  ): void;
  /** Edit: a returned snapshot moves into the empty composer. False when the composer holds anything. */
  editSnapshot(draftId: string, snapshotId: string): boolean;
  /** Delete…: a returned snapshot leaves the list. */
  deleteSnapshot(draftId: string, snapshotId: string): void;
  /** Send again: a new request replaces a dispatched snapshot that no answer settled. */
  resendSnapshot(
    draftId: string,
    snapshotId: string,
    next: { snapshotId: string; requestId: string; message: DraftSend["message"] },
  ): void;
  /** The host has no record of an acknowledged snapshot: only acceptance releases a held or dispatched one. */
  snapshotReleased(draftId: string, requestId: string): void;
  /** A send of this snapshot left the composer; registered without touching the composer's content. */
  beginSnapshotSend(
    send: Omit<DraftSend, "state" | "sentAt"> & { unconfirmedAs?: "disconnected" },
  ): void;
  clearOutgoingFull(): void;

  /** @internal Retarget this tab after a committed device-local fork. */
  keepDeviceBranch(
    sourceId: string,
    branchId: string,
    other: LocalDraft | null,
    sessionId: string | null,
    preserveOther?: boolean,
  ): void;
  /** @internal Adopt a committed owner without changing this tab's selected view. */
  adoptDeviceRecord(kept: LocalDraft): void;
  /** @internal Restore this tab's association without binding the branch to a session. */
  showDeviceBranch(sessionId: string, draftId: string): void;
  /** @internal Explicitly open the other retained version. */
  openDeviceVersion(draftId: string, kept?: LocalDraft): void;
  /**
   * @internal The id a retained version lives under now (#4567): its own,
   * or the draft a rotation moved its content to. Device-branch redirects
   * are not followed: they lead back to the branch the reader is leaving.
   */
  versionHome(draftId: string): string | undefined;
  /** @internal A version whose chat is gone moves, content and all, to a new draft of no chat (#4567). Returns its id. */
  detachVersion(draftId: string): string | undefined;
  noteVersionSwitch(note: VersionSwitchNote | null): void;

  // The draft client's reports.
  setSupport(
    supported: boolean,
    limits?: SessionDraftLimits,
    fileLimits?: AttachmentLimits | null,
    snapshotsOn?: boolean,
  ): void;
  saving(draftId: string, since: number | null): void;
  saved(
    draftId: string,
    copy: DraftHostCopy,
    uploads: ReadonlyMap<PendingAttachment, string>,
  ): void;
  saveFailed(draftId: string, failure: DraftSaveFailure, uncertain?: boolean): void;
  uploaded(draftId: string, attachment: PendingAttachment, attachmentId: string): void;
  /** The host's uploads for this draft are gone; upload again on the next save. */
  forgetUploads(draftId: string): void;
  /**
   * The host refused to delete this draft because a message of it still waits there (#4567): its
   * revision and snapshot list come back, so the message is shown with its own actions again.
   * `sameEdit`: a re-read after a refused list (#4566) keeps the edit it was for, so the
   * save it owes stays under that edit's refusal bound instead of starting a new one.
   */
  adoptHostSnapshots(draftId: string, draft: Draft, options?: { sameEdit?: boolean }): void;
  /** @internal A delete of this draft went out (true) or was answered (false). */
  deleting(draftId: string, on: boolean): void;
  /** The host no longer stores these originals for this draft (#4566): they read as needing to be chosen again. */
  filesGone(draftId: string, fileIds: readonly string[]): void;
  /**
   * @internal The host answered for the draft's photo set (#6585): its record changed, not the
   * reader's content, so nothing is owed. `moved`: the call moved the draft one revision on.
   */
  photoSetAnswered(
    draftId: string,
    sessionId: string | null,
    answer: Pick<PhotoSetResponse, "file" | "draft">,
    moved: boolean,
  ): void;
  /** The host deleted the draft (DELETE acknowledged): it is gone here too. */
  removed(draftId: string): void;
  /**
   * The host no longer has the draft (410, or absent from the list): a
   * clean draft goes; a dirty one becomes a new unbound draft, unless this
   * page's own accepted send consumed it, when it stays its session's.
   */
  hostGone(draftId: string): void;
  /** The host has a newer version: a clean draft takes it, a dirty one is in conflict. */
  restore(draft: Draft): void;
  /**
   * @internal A save whose answer was lost was followed by another device's revision: this draft
   * is no longer uncertain, and the host holds that revision, none of it this tab's edit.
   */
  hostHolds(draftId: string, draft: Draft): void;
  conflictWith(draftId: string, other: Draft, sameId: boolean): void;
  resolve(draftId: string, choice: DraftConflictChoice): void;
  bound(draftId: string, revision: number): void;
  /** A bind the host refused: the content moves to a new id of this session. */
  bindFailed(draftId: string): void;
  takeOrphans(): Array<{ draftId: string; revision: number }>;
}

/** Settled sends kept so a remounted composer can still read how its send ended. */
const SETTLED_SENDS_KEPT = 16;

/**
 * Something a reload would lose (#951): a draft the host has not
 * acknowledged as it is, or a send no answer has settled. The drafts live in
 * this root's memory, and a session's draft is not on screen while another
 * session is.
 */
export function holdsUnsaved(
  state: Pick<DraftStoreState, "drafts" | "sends"> & Partial<Pick<DraftStoreState, "parked">>,
): boolean {
  if (Object.values(state.parked ?? {}).some((work) => holdsUnsaved(work))) return true;
  for (const d of Object.values(state.drafts)) {
    if (hasContent(d) && !(d.host !== null && d.host.edit === d.edit)) return true;
    // A Send's snapshot the host never acknowledged lives only here (#4566), as does a refused edit.
    if (
      draftSnapshots(d).some(
        (s) => !s.retiring && !d.host?.snapshots?.some((h) => h.snapshotId === s.snapshotId),
      )
    )
      return true;
    if (d.failure?.kind === "refused") return true;
    // Emptied, with the host still holding it: the delete has not landed.
    // Or a save is out: its answer is still owed.
    if (d.conflict || d.savingSince !== null || d.uncertain || (d.host !== null && !hasContent(d)))
      return true;
  }
  // A snapshot's send is durable on the host, whatever this page does.
  return Object.values(state.sends).some(
    (s) => !s.snapshotId && (s.state === "pending" || s.state === "unconfirmed"),
  );
}

export const hasContent = (
  d: (Pick<ComposerDraft, "text" | "attachments"> & { files?: readonly DraftFile[] }) | undefined,
): boolean =>
  Boolean(d && (d.text.length > 0 || d.attachments.length > 0 || (d.files?.length ?? 0) > 0));

/** Every binding that can give a draft content from a particular chat. */
export function draftSessionIds(d: ComposerDraft | LocalDraft): string[] {
  return [
    d.sessionId,
    d.host?.sessionId,
    d.bind?.sessionId,
    d.deviceConflict?.sessionId,
    "conflict" in d ? d.conflict?.other.sessionId : null,
  ].filter((id): id is string => !!id);
}

/** The voice-only chats whose words an unbound draft holds. */
export const spokenChats = (d: ComposerDraft | LocalDraft): string[] =>
  d.spoken?.map((words) => words.chat) ?? [];

/** The text without one chat's recognized words, wherever later typing left them. */
function withoutSpoken(text: string, words: string): string {
  let at = text.length;
  while (words && at >= 0 && (at = text.lastIndexOf(words, at)) >= 0) {
    const before = text.slice(0, at);
    const after = text.slice(at + words.length);
    // Never the same letters inside a word the person typed.
    if (/(^|\s)$/.test(before) && !/^[\p{L}\p{N}]/u.test(after))
      return [before.trimEnd(), after.trimStart()].filter(Boolean).join("\n\n");
    at--;
  }
  return text;
}

function unspoken(
  d: { text: string; spoken?: readonly SpokenWords[] },
  gone: (chat: string) => boolean,
) {
  let { text } = d;
  // The longest first: a shorter take can be part of a longer one.
  for (const words of [...(d.spoken ?? [])].sort((a, b) => b.text.length - a.text.length))
    if (gone(words.chat)) text = withoutSpoken(text, words.text);
  const kept = d.spoken?.filter((words) => !gone(words.chat));
  return { text, spoken: kept?.length ? kept : undefined };
}

/** A take joins what is written, with one space between them. */
export const joinTake = (written: string, heard: string): string =>
  written === "" ? heard : /\s$/.test(written) ? `${written}${heard}` : `${written} ${heard}`;

/** The draft's content is the revision the host acknowledged. */
const isClean = (d: ComposerDraft): boolean => d.host !== null && d.host.edit === d.edit;

function blank(draftId: string, sessionId: string | null, now: number): ComposerDraft {
  return {
    draftId,
    sessionId,
    text: "",
    attachments: [],
    files: [],
    editedAt: now,
    edit: 0,
    host: null,
    uploads: new Map(),
    failure: null,
    savingSince: null,
    conflict: null,
    uncertain: false,
    bind: null,
  };
}

function fromHost(draft: Draft): ComposerDraft {
  const attachments = draft.attachments.map(attachmentFromDraft);
  return {
    ...blank(draft.draftId, draft.sessionId, draft.updatedAt),
    text: draft.text,
    attachments,
    files: (draft.files ?? []).map((file) => ({ file, lineage: draft.draftId })),
    ...(draft.snapshots?.length ? { snapshots: mergeSnapshots(undefined, draft.snapshots) } : {}),
    // The host stores these images for this id already.
    uploads: new Map(attachments.map((a, i) => [a, draft.attachments[i]!.attachmentId])),
    host: hostCopy(draft, 0),
  };
}

function hostCopy(draft: Draft, edit: number): DraftHostCopy {
  return {
    revision: draft.revision,
    edit,
    sessionId: draft.sessionId,
    attachmentIds: draft.attachments.map((a) => a.attachmentId),
    ...(draft.files ? { fileIds: draft.files.map((f) => f.fileId) } : {}),
    ...(draft.snapshots?.length ? { snapshots: draft.snapshots.map(savedSnapshot) } : {}),
    updatedAt: draft.updatedAt,
  };
}

/**
 * What the store knows of drafts beside their content (#5264). It is store
 * state, so only an action changes it and a read (`idFor` in a selector)
 * changes nothing.
 */
interface DraftLinks {
  /**
   * What a chat's first draft id is made from (#5264). A new one with every
   * release or reset of the store, so no id handed before (and perhaps
   * tombstoned on the host since) is ever handed again.
   */
  seed: string;
  /** Ids handed to sessions that have no stored draft yet; never stored until content. Absent: the session's first id. */
  minted: Readonly<Record<string, string>>;
  /** Preview URLs a send or a transcript message took; never revoked here. */
  transferred: Readonly<Record<string, true>>;
  /** Drafts this page's own accepted send consumed on the host. */
  consumed: Readonly<Record<string, true>>;
  /** Where a rotated draft's content went: async work started on the old id lands on the new one. */
  successors: Readonly<Record<string, string>>;
  /** The session a forgotten draft belonged to: late work on its id goes to that session's draft. */
  retired: Readonly<Record<string, string>>;
  /** The first id of a draft's line of rotations. */
  origins: Readonly<Record<string, string>>;
  /** A session that shows a device-local branch instead of its own draft. */
  deviceViews: Readonly<Record<string, string>>;
  /** Late work for a retained original goes to its branch. */
  deviceRedirects: Readonly<Record<string, string>>;
  /** A send's editable target, where it is not the draft it was sent from. */
  sendTargets: Readonly<Record<string, string>>;
}

/** No links yet, under a seed of their own. */
const noLinks = (): DraftLinks => ({
  seed: mintDraftId(),
  minted: {},
  transferred: {},
  consumed: {},
  successors: {},
  retired: {},
  origins: {},
  deviceViews: {},
  deviceRedirects: {},
  sendTargets: {},
});
/** A record's own entry: a key such as `constructor` is never read from the prototype. */
const own = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;
const plus = <T>(
  record: Readonly<Record<string, T>>,
  key: string,
  value: T,
): Readonly<Record<string, T>> =>
  own(record, key) === value ? record : { ...record, [key]: value };
function minus<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!Object.hasOwn(record, key)) return record;
  const { [key]: _gone, ...rest } = record;
  return rest;
}
/** The 32-bit FNV-1a hash of a string, as eight hex digits. */
function fnv(text: string, basis: number): string {
  let hash = basis;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function createDraftStore(
  options: {
    blocked?: (key: string | null) => boolean;
    /** The chat is gone for good, not only waiting for its host's answer. */
    known?: (key: string) => boolean;
    now?: () => number;
    revoke?: (url: string) => void;
  } = {},
) {
  const blocked = (d: ComposerDraft | LocalDraft) =>
    !!options.blocked && draftSessionIds(d).some(options.blocked);
  const now = options.now ?? Date.now;
  const revoke =
    options.revoke ??
    ((url: string) => {
      if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    });
  /**
   * A session's first draft id, before any is minted for it (#5264): the
   * same for every read of the same links, so `idFor` hands it out without
   * storing it. The host's draft ids are `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`,
   * and these stay plain in a URL. A session id that cannot follow the seed
   * as it is is hashed, after a second dot that a plain one never starts with.
   */
  const firstId = (l: DraftLinks, sessionId: string): string =>
    /^[A-Za-z0-9][A-Za-z0-9.-]{0,89}$/.test(sessionId)
      ? `${l.seed}.${sessionId}`
      : `${l.seed}..${fnv(sessionId, 0x811c9dc5)}${fnv(sessionId, 0x050c5d1f)}`;

  return createStore<DraftStoreState>((set, get, api) => {
    // A reset to the initial state (the auth lock's, at sign-out) brings back
    // the first seed and the first new-chat id: the ids they handed may be
    // tombstones on the host now, so the store takes new ones at once, in one
    // update (#5264, #5412).
    api.subscribe((state) => {
      if (state === api.getInitialState())
        set({ fresh: mintDraftId(), links: { ...state.links, seed: mintDraftId() } });
    });
    /** New-chat ids left since the login changed: late work on any other unknown id is an earlier login's. */
    const left = new Set<string>();
    api.subscribe((state, prev) => {
      if (state.fresh !== prev.fresh) left.add(prev.fresh);
    });
    const links = () => get().links;
    /** Change the links, alone. */
    const link = (change: (l: DraftLinks) => Partial<DraftLinks>) =>
      set((s) => ({ links: { ...s.links, ...change(s.links) } }));
    /** The id handed to a session that has no stored draft. */
    const handed = (l: DraftLinks, sessionId: string): string =>
      own(l.minted, sessionId) ?? firstId(l, sessionId);
    /** `l`: the links as an action is about to leave them. */
    function follow(draftId: string, l = links()): { id: string; owner: string | null } {
      let id = draftId;
      const visited = new Set<string>();
      // Legitimate continuations have no length limit; only a cycle stops us.
      while (
        !visited.has(id) &&
        (Object.hasOwn(l.successors, id) || Object.hasOwn(l.deviceRedirects, id))
      ) {
        visited.add(id);
        id = own(l.deviceRedirects, id) ?? own(l.successors, id)!;
      }
      const owner = own(l.retired, id) ?? null;
      if (owner !== null && !get().drafts[id]) return { id: get().idFor(owner), owner };
      return { id, owner: null };
    }
    const resolve = (draftId: string): string => follow(draftId).id;
    const sendTarget = (send: DraftSend) =>
      resolve(own(links().sendTargets, send.requestId) ?? send.draftId);
    const resolveTarget = (requested: string, requestedSession: string | null) => {
      const { id, owner } = follow(requested);
      const current = get().drafts[id];
      return { draftId: id, sessionId: current ? current.sessionId : (owner ?? requestedSession) };
    };

    function held(draftId: string, sends = get().sends): boolean {
      return Object.values(sends).some(
        (s) =>
          (s.draftId === draftId || sendTarget(s) === draftId) &&
          (s.state === "pending" || s.state === "unconfirmed"),
      );
    }

    function release(
      attachments: readonly PendingAttachment[],
      kept: readonly PendingAttachment[],
    ) {
      const { transferred } = links();
      for (const a of attachments)
        if (!kept.includes(a) && !own(transferred, a.previewUrl)) revoke(a.previewUrl);
    }

    /** A session that shows `draftId` as a branch, where it shows another draft now. */
    function viewsLeaving(
      views: DraftLinks["deviceViews"],
      draftId: string,
    ): DraftLinks["deviceViews"] {
      let next = views;
      for (const [session, branch] of Object.entries(views))
        if (resolve(branch) === draftId) next = minus(next, session);
      return next;
    }

    /** Store a draft; `change` changes the links in the same step. */
    function put(draft: ComposerDraft, change?: (l: DraftLinks) => Partial<DraftLinks>) {
      if (blocked(draft)) return;
      let patch: Partial<DraftLinks> = {};
      if (draft.sessionId !== null) {
        // A draft that belongs to a session is no session's branch view: a
        // retained Draft sent as a new conversation now owns that session,
        // and the original session goes back to its own version.
        const l = links();
        const deviceViews = viewsLeaving(l.deviceViews, draft.draftId);
        if (deviceViews !== l.deviceViews) patch.deviceViews = deviceViews;
        if (draft.deviceConflict) {
          const other = draft.deviceConflict.otherId;
          // Only a link to this branch: a rotation that moved the other version elsewhere still finds it (#4567).
          if (own(l.successors, other) === draft.draftId)
            patch.successors = minus(l.successors, other);
          patch.deviceRedirects = minus(l.deviceRedirects, other);
        }
      }
      set((state) => {
        const l = { ...state.links, ...patch };
        return {
          drafts: { ...state.drafts, [draft.draftId]: draft },
          // The new-chat view never shares a draft with a session: one that
          // gains a session (bound here or on another device) leaves it.
          ...(draft.sessionId !== null && state.fresh === draft.draftId
            ? { fresh: mintDraftId() }
            : {}),
          ...(change || Object.keys(patch).length > 0 ? { links: { ...l, ...change?.(l) } } : {}),
        };
      });
    }

    function drop(draftId: string, session: string | null = null) {
      const owner = get().drafts[draftId]?.sessionId ?? session;
      const deviceViews = viewsLeaving(links().deviceViews, draftId);
      set((state) => {
        const drafts = { ...state.drafts };
        const gone = drafts[draftId];
        delete drafts[draftId];
        const l = state.links;
        return {
          drafts,
          links: {
            ...l,
            deviceViews,
            ...(owner ? { retired: plus(l.retired, draftId, owner) } : {}),
            // The session is handed a new id: never this one, which the host may hold a tombstone of.
            ...(gone?.sessionId ? { minted: plus(l.minted, gone.sessionId, mintDraftId()) } : {}),
            consumed: minus(l.consumed, draftId),
          },
        };
      });
    }

    /** The host holds a tombstone of this id: a new chat that has it gets another one, as a session does. */
    function renew(draftId: string) {
      if (get().fresh !== draftId) return;
      const fresh = mintDraftId();
      set(({ links: l }) => ({
        fresh,
        links: { ...l, successors: plus(l.successors, draftId, fresh) },
      }));
    }
    function dropGone(draftId: string) {
      drop(draftId);
      renew(draftId);
    }

    /** Forget a draft that holds nothing, unless the host or a send still needs it. */
    function settle(draftId: string) {
      const d = get().drafts[draftId];
      // A save still out may yet be acknowledged: then the host has a revision to delete.
      if (
        d &&
        !hasContent(d) &&
        !holdsSnapshots(d) &&
        d.host === null &&
        d.conflict === null &&
        !d.deviceConflict &&
        d.savingSince === null &&
        !d.uncertain &&
        !held(draftId)
      )
        drop(draftId);
    }

    /** The content under a new id (attachments upload again), the old id left to delete. */
    /** `snapshots`: carry the draft's snapshots too (ones the old id's host copy never held). */
    function rotate(d: ComposerDraft, sessionId: string | null, snapshots = false): string {
      // A gone one belongs to no host draft: it always goes along.
      const carried = draftSnapshots(d).filter((s) => snapshots || s.gone !== undefined);
      // Originals keep their lineage: the new id cannot bind them, so they read as needing to be chosen again.
      const next: ComposerDraft = {
        ...blank(mintDraftId(), sessionId, now()),
        text: d.text,
        attachments: d.attachments,
        files: d.files,
        editedAt: d.editedAt,
        edit: 1,
        deviceOnly: d.deviceOnly,
        deviceConflict: d.deviceConflict,
        spoken: d.spoken,
        ...(carried.length ? { snapshots: carried } : {}),
      };
      set((state) => {
        const drafts = { ...state.drafts, [next.draftId]: next };
        delete drafts[d.draftId];
        const fresh = state.fresh === d.draftId ? next.draftId : state.fresh;
        // Sends from the old id now belong to the new one, so Edit finds it.
        const sends = Object.fromEntries(
          Object.entries(state.sends).map(([id, s]) => [
            id,
            s.draftId === d.draftId ? { ...s, draftId: next.draftId } : s,
          ]),
        );
        const l = state.links;
        const orphans =
          d.host && !own(l.consumed, d.draftId)
            ? [...state.orphans, { draftId: d.draftId, revision: d.host.revision }]
            : state.orphans;
        return {
          drafts,
          fresh,
          sends,
          orphans,
          links: {
            ...l,
            successors: plus(l.successors, d.draftId, next.draftId),
            origins: plus(l.origins, next.draftId, own(l.origins, d.draftId) ?? d.draftId),
            consumed: minus(l.consumed, d.draftId),
            // A session handed the old id must not be handed it again: it is a tombstone now.
            ...(d.sessionId !== null && handed(l, d.sessionId) === d.draftId
              ? { minted: plus(l.minted, d.sessionId, mintDraftId()) }
              : {}),
          },
        };
      });
      return next.draftId;
    }

    /**
     * A draft whose host copy is gone, without the snapshots that only that id
     * could send: their originals were minted for it (#4567). Each comes back to
     * the composer unsent, its files to be chosen again. Null when there is none.
     */
    function withoutUnsentFiles(d: ComposerDraft): ComposerDraft | null {
      const unsent = savedSnapshots(d).filter(
        (x) => x.files.length > 0 || (x.uploads?.length ?? 0) > 0,
      );
      if (unsent.length === 0) return null;
      let text = d.text;
      for (const r of [...unsent].reverse())
        text = text ? (r.text ? `${r.text}\n${text}` : text) : r.text;
      const back = unsent.flatMap((r) =>
        r.files.flatMap((f) => (f.file ? [{ file: f.file, lineage: d.draftId }] : [])),
      );
      return {
        ...d,
        text,
        files: [
          ...back,
          ...draftFiles(d).filter((f) => !back.some((b) => b.file.fileId === f.file.fileId)),
        ],
        snapshots: draftSnapshots(d).filter((x) => !unsent.includes(x)),
        edit: d.edit + 1,
        editedAt: now(),
      };
    }

    /** Settled sends beyond those kept go, with their editable targets. */
    function pruneSends(
      state: Pick<DraftStoreState, "sends" | "links">,
      sends: Record<string, DraftSend>,
    ): Pick<DraftStoreState, "sends" | "links"> {
      const settled = Object.values(sends).filter(
        (s) => s.state === "accepted" || s.state === "refused",
      );
      if (settled.length <= SETTLED_SENDS_KEPT) return { sends, links: state.links };
      const drop = new Set(
        settled
          .sort((a, b) => a.sentAt - b.sentAt)
          .slice(0, settled.length - SETTLED_SENDS_KEPT)
          .map((s) => s.requestId),
      );
      let sendTargets = state.links.sendTargets;
      for (const id of drop) sendTargets = minus(sendTargets, id);
      return {
        sends: Object.fromEntries(Object.entries(sends).filter(([id]) => !drop.has(id))),
        links: { ...state.links, sendTargets },
      };
    }

    /**
     * Put a snapshot's content back into its draft, ahead of anything typed
     * since. `owned`: no transcript row shows its images any more, so the
     * draft owns their previews again and removing one may revoke it.
     */
    function giveBack(
      send: DraftSend,
      owned: boolean,
      settleSend: (state: DraftStoreState) => Pick<DraftStoreState, "sends" | "links">,
    ) {
      const state = get();
      const d =
        state.drafts[sendTarget(send)] ??
        (send.sessionId ? state.drafts[state.idFor(send.sessionId)] : undefined) ??
        blank(send.draftId, send.sessionId, now());
      const text = d.text ? (send.text ? `${send.text}\n${d.text}` : d.text) : send.text;
      // Images the transcript still shows keep their URLs there; the draft
      // gets its own previews of the same bytes, so transcript cleanup
      // cannot break the composer's.
      const returned = owned
        ? send.attachments
        : send.attachments.map((a) => ({
            ...a,
            previewUrl: `data:${a.attachment.mediaType};base64,${a.attachment.data}`,
          }));
      const attachments = [
        ...returned,
        ...d.attachments.filter((a) => !send.attachments.includes(a)),
      ];
      const sentFiles = send.attachmentFiles ?? [];
      const files = [
        ...sentFiles,
        ...draftFiles(d).filter((f) => !sentFiles.some((s) => s.file.fileId === f.file.fileId)),
      ];
      const back = { ...d, text, attachments, files, edit: d.edit + 1, editedAt: now() };
      // One change: the content is back in the draft in the same state that
      // settles the send, so nothing observing the store ever sees neither.
      set((s) => {
        const settled = settleSend(s);
        if (!owned) return { drafts: { ...s.drafts, [back.draftId]: back }, ...settled };
        // No transcript row shows these previews now: the draft owns them again.
        let transferred = settled.links.transferred;
        for (const a of send.attachments) transferred = minus(transferred, a.previewUrl);
        return {
          drafts: { ...s.drafts, [back.draftId]: back },
          sends: settled.sends,
          links: { ...settled.links, transferred },
        };
      });
    }
    /** The parked login a late write belongs to, if it is not the current one's. */
    function parkedLogin(draftId: string, sessionId: string | null): string | undefined {
      const { parked, drafts, fresh } = get();
      const logins = Object.keys(parked);
      if (!logins.length || drafts[draftId]) return undefined;
      const home = logins.find(
        (login) => parked[login]!.drafts[draftId] || parked[login]!.fresh === draftId,
      );
      if (home !== undefined || sessionId !== null || draftId === fresh || left.has(draftId))
        return home;
      return logins.at(-1);
    }
    /** An image decoded, or a file stored, after its login went: it joins what waits. */
    function editParked(
      login: string,
      draftId: string,
      sessionId: string | null,
      patch: { text?: string; attachments?: PendingAttachment[]; files?: DraftFile[] },
    ) {
      set((s) => {
        const work = s.parked[login]!;
        const d = work.drafts[draftId] ?? blank(draftId, sessionId, now());
        const files = draftFiles(d);
        const next: ComposerDraft = {
          ...d,
          text: patch.text && !d.text.includes(patch.text) ? joinTake(d.text, patch.text) : d.text,
          attachments: [...new Set([...d.attachments, ...(patch.attachments ?? [])])],
          files: [
            ...files,
            ...(patch.files ?? []).filter(
              (f) => !files.some((mine) => mine.file.fileId === f.file.fileId),
            ),
          ],
          edit: d.edit + 1,
          editedAt: now(),
        };
        return {
          parked: {
            ...s.parked,
            [login]: { ...work, drafts: { ...work.drafts, [draftId]: next } },
          },
        };
      });
    }
    /** `state` with these logins' work back in view. */
    function unpark<
      T extends Pick<DraftStoreState, "drafts" | "sends" | "fresh" | "orphans" | "parked">,
    >(state: T, logins: readonly string[]): T {
      const next = { ...state, drafts: { ...state.drafts }, parked: { ...state.parked } };
      for (const login of logins) {
        const work = next.parked[login]!;
        delete next.parked[login];
        next.sends = { ...next.sends, ...work.sends };
        next.orphans = [...next.orphans, ...work.orphans];
        const shown = work.drafts[work.fresh];
        if (
          !hasContent(next.drafts[next.fresh]) &&
          !(shown && options.known && draftSessionIds(shown).some(options.known))
        )
          next.fresh = work.fresh;
        for (const parked of Object.values(work.drafts)) {
          // Its chat, or the voice chat its words came from, can be gone by now.
          if (options.known && draftSessionIds(parked).some(options.known)) {
            release(parked.attachments, []);
            continue;
          }
          const d =
            options.known && spokenChats(parked).some(options.known)
              ? { ...parked, ...unspoken(parked, options.known), edit: parked.edit + 1 }
              : parked;
          const here = next.drafts[d.draftId];
          const rival = Object.values(next.drafts).some(
            (x) => d.sessionId !== null && x.sessionId === d.sessionId && x !== here && !isClean(x),
          );
          // The host's copy, read meanwhile, is older than what waited here.
          if (!rival && (!here || isClean(here))) {
            next.drafts[d.draftId] = d;
            continue;
          }
          // Both logins typed here: what waited stays reachable as a draft of its own.
          const id = mintDraftId();
          next.drafts[id] = {
            ...blank(id, null, d.editedAt),
            text: d.text,
            attachments: d.attachments,
            files: d.files,
            edit: 1,
            deviceOnly: d.deviceOnly,
            spoken: d.spoken,
          };
        }
      }
      return next;
    }
    /** Change one draft's snapshot list as its next revision, or locally only. */
    function withSnapshots(
      draftId: string,
      change: (list: ComposerSnapshot[], d: ComposerDraft) => ComposerSnapshot[] | null,
      local = false,
      extra: Partial<ComposerDraft> = {},
    ) {
      const d = get().drafts[draftId];
      if (!d) return;
      const next = change([...draftSnapshots(d)], d);
      if (!next) return;
      put({
        ...d,
        snapshots: next,
        ...extra,
        ...(local ? {} : { edit: d.edit + 1, editedAt: now() }),
      });
    }
    /** The snapshot a send carried, as it stands on its draft. */
    const snapshotOf = (send: DraftSend): { d: ComposerDraft; s: ComposerSnapshot } | null => {
      const d = get().drafts[sendTarget(send)];
      const s = d && draftSnapshots(d).find((x) => x.snapshotId === send.snapshotId);
      return d && s ? { d, s } : null;
    };
    /** A send leaves, and its editable target with it. */
    const without =
      (requestId: string) =>
      (
        state: Pick<DraftStoreState, "sends" | "links">,
      ): Pick<DraftStoreState, "sends" | "links"> => {
        const sends = { ...state.sends };
        delete sends[requestId];
        return {
          sends,
          links: { ...state.links, sendTargets: minus(state.links.sendTargets, requestId) },
        };
      };

    return {
      drafts: {},
      parked: {},
      unverified: false,
      fresh: mintDraftId(),
      sends: {},
      supported: null,
      limits: { ...SESSION_DRAFT_LIMITS },
      fileLimits: null,
      orphans: [],
      snapshotsOn: false,
      outgoingFull: null,
      deletingDrafts: {},
      versionSwitch: null,
      links: noLinks(),

      idFor(sessionId) {
        // A read: it changes nothing, so a selector may call it (#5264).
        const state = get();
        if (sessionId === null) return state.fresh;
        // A branch view no longer shown (its draft gone or bound to a chat) is passed over.
        const branch = own(state.links.deviceViews, sessionId);
        if (branch && state.drafts[resolve(branch)]?.sessionId === null) return resolve(branch);
        let best: ComposerDraft | undefined;
        for (const d of Object.values(state.drafts)) {
          if (d.sessionId === sessionId && (!best || d.editedAt > best.editedAt)) best = d;
        }
        if (best) return best.draftId;
        return handed(state.links, sessionId);
      },

      resolveId: resolve,
      associateVoice(requested, sessionId, requestId, sourceSessionId) {
        const d = get().drafts[resolve(requested)];
        if (
          !d ||
          (d.sessionId !== null && d.sessionId !== sessionId && d.sessionId !== sourceSessionId)
        )
          return;
        put({ ...d, sessionId, ...(d.host ? { bind: { sessionId, requestId } } : {}) });
      },
      resolveTarget,
      originOf: (draftId) => own(links().origins, draftId) ?? draftId,
      mayBeConsumed: (draftId) =>
        Object.hasOwn(links().consumed, draftId) ||
        Object.values(get().sends).some(
          (s) =>
            s.draftRef?.draftId === draftId && (s.state === "pending" || s.state === "unconfirmed"),
        ),

      sendDraftId: (requestId) => {
        const send = get().sends[requestId];
        return send ? sendTarget(send) : undefined;
      },

      retire(sessionId) {
        const s = get(),
          drafts = { ...s.drafts },
          sends = { ...s.sends };
        const ids = new Set([handed(s.links, sessionId)]);
        for (const d of Object.values(drafts)) {
          if (!draftSessionIds(d).includes(sessionId)) {
            // The person's own words stay: only what this chat put here goes.
            if (spokenChats(d).includes(sessionId))
              drafts[d.draftId] = {
                ...d,
                ...unspoken(d, (chat) => chat === sessionId),
                edit: d.edit + 1,
                editedAt: now(),
              };
            continue;
          }
          ids.add(d.draftId);
          release(d.attachments, []);
          delete drafts[d.draftId];
        }
        // Another login's leave when their login is back: `unpark` checks them.
        for (const { drafts: away } of Object.values(s.parked))
          for (const d of Object.values(away))
            if (draftSessionIds(d).includes(sessionId)) ids.add(d.draftId);
        let targets = s.links.sendTargets;
        for (const send of Object.values(sends)) {
          if (
            send.sessionId !== sessionId &&
            send.acceptedSessionId !== sessionId &&
            !ids.has(send.draftId)
          )
            continue;
          if (send.state === "unconfirmed") for (const a of send.attachments) revoke(a.previewUrl);
          delete sends[send.requestId];
          targets = minus(targets, send.requestId);
        }
        const l = s.links;
        const former = new Set(ids);
        for (const id of [...Object.keys(l.successors), ...Object.keys(l.deviceRedirects)])
          if (ids.has(follow(id).id)) former.add(id);
        for (const id of Object.keys(l.retired)) if (l.retired[id] === sessionId) former.add(id);
        for (const id of ids) if (Object.hasOwn(l.origins, id)) former.add(l.origins[id]!);
        // The next words in the new-chat view are no part of the draft it showed. Voice work of
        // that view is found by where its line of ids began.
        const next = ids.has(s.fresh) ? mintDraftId() : null;
        const keepLinks = (links: Readonly<Record<string, string>>) =>
          Object.fromEntries(
            Object.entries(links).filter(
              ([id, v]) => !ids.has(id) && !ids.has(v) && v !== sessionId,
            ),
          );
        set({
          drafts,
          sends,
          ...(next ? { fresh: next } : {}),
          orphans: s.orphans.filter((o) => !ids.has(o.draftId)),
          links: {
            ...l,
            sendTargets: targets,
            minted: minus(l.minted, sessionId),
            deviceViews: minus(l.deviceViews, sessionId),
            // Work still being made for one of them is the closed chat's: it is refused with it.
            retired: {
              ...keepLinks(l.retired),
              ...Object.fromEntries([...former].map((id) => [id, sessionId])),
            },
            deviceRedirects: keepLinks(l.deviceRedirects),
            successors: keepLinks(l.successors),
            origins: {
              ...keepLinks(l.origins),
              ...(next ? { [next]: own(l.origins, s.fresh) ?? s.fresh } : {}),
            },
          },
          ...(s.outgoingFull?.sessionId === sessionId ? { outgoingFull: null } : {}),
          ...(s.versionSwitch && ids.has(s.versionSwitch.draftId) ? { versionSwitch: null } : {}),
        });
        // The new-chat view keeps its queues where its line began: a repeated retirement ends none.
        const after = get();
        const live = new Set([...Object.keys(drafts), after.fresh].map(after.originOf));
        return [...former].filter((id) => next !== null || !live.has(id));
      },
      switchLogin(previous, next, { account, all = false, orphans = [] }) {
        const s = get();
        const away: Record<string, ComposerDraft> = {},
          drafts: Record<string, ComposerDraft> = {};
        let { minted } = s.links;
        for (const d of Object.values(s.drafts)) {
          const goes = all || draftSessionIds(d).length === 0;
          (goes ? away : drafts)[d.draftId] = d;
          // The next login's draft of the same chat never shares its id.
          if (goes && d.sessionId !== null) minted = plus(minted, d.sessionId, mintDraftId());
        }
        const sent: Record<string, DraftSend> = {},
          sends: Record<string, DraftSend> = {};
        for (const send of Object.values(s.sends)) {
          const goes = all || send.sessionId === null || !!away[sendTarget(send)];
          (goes ? sent : sends)[send.requestId] =
            goes && send.state === "pending"
              ? { ...send, state: "unconfirmed", reason: "disconnected" }
              : send;
        }
        const back = own(s.parked, next ?? "");
        const logins = back ? [next ?? ""] : [];
        const state = unpark(
          {
            drafts,
            sends,
            fresh: mintDraftId(),
            orphans: [],
            parked: {
              ...s.parked,
              [previous ?? ""]: {
                account,
                drafts: away,
                sends: sent,
                fresh: s.fresh,
                orphans: [...s.orphans, ...orphans],
              },
            },
          },
          logins,
        );
        set({
          ...state,
          unverified: !back?.account,
          outgoingFull: null,
          versionSwitch: null,
          links: { ...s.links, minted },
        });
        left.clear();
        return logins;
      },
      accountVerified(account) {
        const s = get();
        const logins = Object.keys(s.parked).filter(
          (login) => s.parked[login]!.account === account,
        );
        set({ ...unpark(s, logins), unverified: false });
        return logins;
      },
      release() {
        for (const work of [get(), ...Object.values(get().parked)]) {
          for (const d of Object.values(work.drafts)) release(d.attachments, []);
          // A held send's rows left the transcript: its snapshot alone owns its previews.
          for (const s of Object.values(work.sends))
            if (s.state === "unconfirmed") for (const a of s.attachments) revoke(a.previewUrl);
        }
        set({ links: noLinks() });
      },

      edit(requested, requestedSession, patch) {
        // Late work for a rotated draft, or one forgotten as its session accepted it.
        const { draftId, sessionId } = resolveTarget(requested, requestedSession);
        const login = parkedLogin(draftId, sessionId);
        if (login !== undefined) return editParked(login, draftId, sessionId, patch);
        const current = get().drafts[draftId] ?? blank(draftId, sessionId, now());
        const text = patch.text ?? current.text;
        const attachments = patch.attachments ?? current.attachments;
        const files = patch.files ?? current.files;
        if (text === current.text && attachments === current.attachments && files === current.files)
          return;
        const { spoken: words } = patch;
        const spoken = [
          ...(current.spoken ?? []).filter(
            (s) => !(words && s.chat === words.chat && s.text === words.was),
          ),
          ...(words?.text ? [{ chat: words.chat, text: words.text }] : []),
        ].filter((s) => text.includes(s.text));
        // A closed chat takes no more content: what it holds keeps its
        // previews, and those this late edit brought have no other owner.
        if (blocked(current)) return release(attachments, current.attachments);
        if (patch.attachments) release(current.attachments, attachments);
        put({
          ...current,
          text,
          attachments,
          files,
          edit: current.edit + 1,
          editedAt: now(),
          deviceOnly: patch.deviceOnly === true,
          spoken: spoken.length ? spoken : undefined,
          failure: current.failure?.kind === "unsaved" ? current.failure : null,
        });
        settle(draftId);
      },

      recoverTake(sessionId, heard) {
        if (!heard || options.known?.(sessionId)) return;
        const id = get().idFor(sessionId);
        const d = get().drafts[id] ?? blank(id, sessionId, now());
        // Past `put`: its chat is closed, and this is that chat's own draft.
        set((s) => ({
          drafts: {
            ...s.drafts,
            [id]: { ...d, text: joinTake(d.text, heard), edit: d.edit + 1, editedAt: now() },
          },
        }));
      },

      transfer(attachments) {
        if (attachments.length === 0) return;
        link((l) => {
          let transferred = l.transferred;
          for (const a of attachments) transferred = plus(transferred, a.previewUrl, true as const);
          return { transferred };
        });
      },

      newChat() {
        // A fresh identity is not stored until it has content, so repeated
        // empty New chats leave nothing behind.
        set({ fresh: mintDraftId() });
      },

      openUnbound(draftId) {
        // An explicit Draft choice names an existing retained version, not
        // the continuation alias used by late work from its old composer.
        if (get().drafts[draftId]?.sessionId === null) {
          get().openDeviceVersion(draftId);
          return;
        }
        // A new chat holding only staged tracks has no stored draft (#1112):
        // its view opens under the id its work lives under now, never a
        // session's.
        const { id, owner } = follow(draftId);
        if (owner !== null || (get().drafts[id] && get().drafts[id]!.sessionId !== null)) return;
        set({ fresh: id });
      },

      restoreLocal(kept) {
        for (const saved of kept) {
          if (blocked(saved)) continue;
          // A chat deleted while this device was closed takes its words here too.
          const k =
            options.known && spokenChats(saved).some(options.known)
              ? {
                  ...saved,
                  ...unspoken(saved, options.known),
                  host: saved.host && { ...saved.host, clean: false },
                }
              : saved;
          const state = get();
          if (
            state.drafts[k.draftId] ||
            Object.hasOwn(state.links.successors, k.draftId) ||
            Object.hasOwn(state.links.retired, k.draftId)
          )
            continue;
          // An emptied draft comes back only while its deletion is owed to the
          // host, or while a lost first save may have left a copy there (#1214).
          if (
            !hasContent(k) &&
            !(k.host && !k.host.clean) &&
            !k.deviceConflict &&
            !(k.uncertain && !k.host)
          )
            continue;
          // A session whose draft this page already holds keeps that one.
          if (
            k.sessionId !== null &&
            Object.values(state.drafts).some(
              (d) => d.sessionId === k.sessionId && (hasContent(d) || d.host),
            )
          )
            continue;
          // An id handed to the session before this arrived goes to it, as in
          // `restore`: work begun on it (an image decoding) lands here.
          const session = k.sessionId;
          const given = session !== null ? handed(state.links, session) : undefined;
          const handOver =
            session !== null && given !== undefined && !state.drafts[given]
              ? (l: DraftLinks) => ({
                  successors: plus(l.successors, given, k.draftId),
                  minted: plus(l.minted, session, mintDraftId()),
                })
              : undefined;
          const edit = 1;
          put(
            {
              ...blank(k.draftId, k.sessionId, k.editedAt),
              deviceOnly: k.deviceOnly === true,
              deviceConflict: k.deviceConflict,
              spoken: k.spoken,
              text: k.text,
              attachments: k.attachments,
              files: k.files ?? [],
              edit,
              // Its images upload again before the next save: the ids they had are not kept.
              // Originals are references the host already holds, so a clean copy lists them.
              host: k.host
                ? {
                    revision: k.host.revision,
                    edit: k.host.clean ? edit : edit - 1,
                    sessionId: k.host.sessionId,
                    attachmentIds: [],
                    ...(k.files?.length ? { fileIds: k.files.map((f) => f.file.fileId) } : {}),
                    updatedAt: k.host.updatedAt,
                  }
                : null,
              // The draft client's uncertain-save and bind paths pick these up again (#1214).
              uncertain: k.uncertain === true && k.host === null,
              bind: k.bind ?? null,
              // A refusal kept on this device stays one: the same content is not sent again (#4566).
              ...(k.refused
                ? { failure: { kind: "refused" as const, edit, reason: k.refused } }
                : {}),
            },
            handOver,
          );
        }
      },

      keepDeviceBranch(sourceId, branchId, other, sessionId, preserveOther = false) {
        const state = get();
        // Take the live content, including edits made while the transaction
        // was open. Immutable sends keep their original ids and snapshots.
        const followed = follow(sourceId).id;
        // The retained original may itself change while this tab continues
        // another branch. Its direct content is a separate incoming version.
        const liveId = state.drafts[sourceId] ? sourceId : followed;
        const live = state.drafts[liveId] ?? blank(sourceId, sessionId, now());
        if (options.blocked?.(sessionId) || blocked(live)) return;
        if (other && blocked(other)) other = null;
        const viewSession = live.sessionId ?? sessionId;
        const viewed =
          viewSession !== null &&
          (state.idFor(viewSession) === liveId ||
            (followed === liveId && !hasContent(state.drafts[state.idFor(viewSession)])));
        // A refusal was of the original's save, under its id and chat: the branch's first save is its own.
        const branch: ComposerDraft = {
          ...live,
          draftId: branchId,
          sessionId: null,
          host: null,
          uploads: new Map(),
          bind: null,
          conflict: null,
          savingSince: null,
          uncertain: false,
          deviceConflict: { otherId: other?.draftId ?? sourceId, sessionId: viewSession },
          failure: live.failure?.kind === "refused" ? null : live.failure,
        };
        // Navigation redirects can be removed when the reader opens the
        // original. Pending sends keep a separate editable-target binding.
        let { sendTargets, deviceRedirects, origins, deviceViews } = state.links;
        for (const send of Object.values(state.sends))
          if (sendTarget(send) === liveId)
            sendTargets = plus(sendTargets, send.requestId, branchId);
        if (followed === liveId) {
          deviceRedirects = plus(deviceRedirects, sourceId, branchId);
          if (liveId !== sourceId) deviceRedirects = plus(deviceRedirects, liveId, branchId);
        }
        origins = plus(origins, branchId, own(origins, sourceId) ?? sourceId);
        // An unbound incoming view keeps its staged queue. The restored
        // original has no files staged in this tab and owns a separate queue.
        if (
          other?.sessionId === null &&
          (!preserveOther || other.draftId === sourceId || other.draftId === liveId)
        )
          origins = plus(origins, other.draftId, mintDraftId());
        if (viewSession !== null && viewed) deviceViews = plus(deviceViews, viewSession, branchId);
        set((s) => {
          const drafts = { ...s.drafts, [branchId]: branch };
          delete drafts[sourceId];
          delete drafts[liveId];
          // A distinct other record can be edited while native commit waits.
          // The caller keeps its prior expectation until those edits save.
          if (other && (!preserveOther || !drafts[other.draftId])) {
            const edit = 1;
            const { uncertain: _uncertain, bind: _bind, refused: _refused, ...content } = other;
            drafts[other.draftId] = {
              ...blank(other.draftId, other.sessionId, other.editedAt),
              ...content,
              files: content.files ?? [],
              edit,
              host: other.host
                ? { ...other.host, edit: other.host.clean ? edit : -1, attachmentIds: [] }
                : null,
              ...(other.refused
                ? { failure: { kind: "refused" as const, edit, reason: other.refused } }
                : {}),
            };
          }
          return {
            drafts,
            fresh: s.fresh === sourceId || s.fresh === liveId ? branchId : s.fresh,
            links: { ...s.links, sendTargets, deviceRedirects, origins, deviceViews },
          };
        });
      },
      adoptDeviceRecord(kept) {
        if (blocked(kept)) return;
        const current = get().drafts[kept.draftId];
        if (current) release(current.attachments, []);
        const edit = 1;
        // Another tab's pending reconciliation stays that tab's to finish.
        const { uncertain: _uncertain, bind: _bind, refused: _refused, ...content } = kept;
        const d = {
          ...blank(kept.draftId, kept.sessionId, kept.editedAt),
          ...content,
          files: content.files ?? [],
          edit,
          deviceEpoch: (current?.deviceEpoch ?? 0) + 1,
          host: kept.host
            ? { ...kept.host, edit: kept.host.clean ? edit : -1, attachmentIds: [] }
            : null,
          // A refusal kept with the record stays one (#4566).
          ...(kept.refused
            ? { failure: { kind: "refused" as const, edit, reason: kept.refused } }
            : {}),
        };
        set((s) => ({ drafts: { ...s.drafts, [kept.draftId]: d } }));
      },
      showDeviceBranch(sessionId, draftId) {
        if (get().drafts[draftId]?.sessionId !== null) return;
        set((s) => ({
          drafts: { ...s.drafts },
          links: { ...s.links, deviceViews: plus(s.links.deviceViews, sessionId, draftId) },
        }));
      },
      openDeviceVersion(draftId, kept) {
        // Opening the original bypasses its continuation. One that was not
        // here (a rotation moved it, and the device only kept its emptied
        // record) keeps it, so a later open still finds the content (#4567).
        // A record with no text, images or outgoing messages (a device
        // tombstone, files and all) is not a version to open over the link.
        const here = get().drafts[draftId];
        const present =
          !!here && (here.text.length > 0 || here.attachments.length > 0 || holdsSnapshots(here));
        // The device's record of an id a rotation moved, with no text or images, is its tombstone: not adopted
        // (it would be saved, refused as deleted and rotated again over the link).
        const tombstone =
          !!kept &&
          !present &&
          Object.hasOwn(links().successors, draftId) &&
          kept.text.length === 0 &&
          kept.attachments.length === 0;
        if (kept && !tombstone) get().adoptDeviceRecord(kept);
        const l = links();
        const successors = present ? minus(l.successors, draftId) : l.successors;
        let deviceRedirects = l.deviceRedirects;
        for (const [source, target] of Object.entries(l.deviceRedirects))
          if (source === draftId || target === draftId)
            deviceRedirects = minus(deviceRedirects, source);
        const after = { ...l, successors, deviceRedirects };
        let deviceViews = l.deviceViews;
        for (const [session, branch] of Object.entries(l.deviceViews))
          if (
            branch === draftId ||
            get().drafts[follow(branch, after).id]?.deviceConflict?.otherId === draftId
          )
            deviceViews = minus(deviceViews, session);
        const d = get().drafts[draftId];
        set((s) => ({
          drafts: { ...s.drafts },
          ...(d?.sessionId === null ? { fresh: draftId } : {}),
          links: { ...s.links, successors, deviceRedirects, deviceViews },
        }));
      },

      versionHome(draftId) {
        // A rotation's link outlives only an original that was not here to
        // open: whatever record sits under the old id then (a device
        // tombstone, files and all) is not where the content went.
        const holds = (id: string) => {
          const d = get().drafts[id];
          return !!d && (hasContent(d) || holdsSnapshots(d));
        };
        let id = draftId;
        const visited = new Set<string>();
        const { successors } = links();
        while (Object.hasOwn(successors, id) && !visited.has(id)) {
          visited.add(id);
          id = own(successors, id)!;
        }
        if (id !== draftId && holds(id)) return id;
        return holds(draftId) ? draftId : undefined;
      },
      detachVersion(draftId) {
        const d = get().drafts[draftId];
        if (!d) return undefined;
        if (d.sessionId === null) return draftId;
        // Outgoing messages belong to that chat and stay with it, untouched:
        // a change there would be saved to a chat that is gone, and its
        // refusal would drop them. The composer's content is copied to a new
        // draft of no chat (#4567), and the branch's other version is that copy.
        if (holdsSnapshots(d)) {
          if (!hasContent(d)) return undefined;
          // The copy gets its own previews of the same bytes: releasing either side cannot break the other's.
          const attachments = d.attachments.map((a) => ({
            ...a,
            previewUrl: `data:${a.attachment.mediaType};base64,${a.attachment.data}`,
          }));
          const copy: ComposerDraft = {
            ...blank(mintDraftId(), null, now()),
            text: d.text,
            attachments,
            files: d.files,
            editedAt: d.editedAt,
            edit: 1,
            deviceOnly: d.deviceOnly,
            spoken: d.spoken,
          };
          // Branches naming this version, directly or through a rotation that moved it here.
          const naming = Object.entries(get().drafts)
            .filter(
              ([, x]) =>
                x.deviceConflict &&
                (x.deviceConflict.otherId === d.draftId ||
                  get().versionHome(x.deviceConflict.otherId) === d.draftId),
            )
            .map(([id]) => id);
          set((st) => {
            const drafts = { ...st.drafts, [copy.draftId]: copy };
            for (const id of naming) {
              const x = drafts[id];
              if (x?.deviceConflict)
                drafts[id] = {
                  ...x,
                  deviceConflict: { ...x.deviceConflict, otherId: copy.draftId },
                };
            }
            return { drafts };
          });
          return copy.draftId;
        }
        // The host's copy is bound to that chat: the content moves to a new id, and the old one is deleted there.
        return rotate(d, null);
      },
      noteVersionSwitch(note) {
        if (note !== get().versionSwitch) set({ versionSwitch: note });
      },

      beginSend(input, consumedText) {
        const state = get();
        const d = state.drafts[input.draftId];
        // A saved revision is named only when the host holds exactly what is
        // sent: then accepting the message consumes it there, atomically.
        const draftRef =
          state.supported && d && isClean(d) && d.conflict === null && d.host
            ? { draftId: d.draftId, revision: d.host.revision }
            : null;
        const send: DraftSend = {
          ...input,
          origin: input.requestId,
          draftRef,
          state: "pending",
          sentAt: now(),
          ...(draftRef ? { message: { ...input.message, draftRef } } : {}),
        };
        set((s) => {
          const next = pruneSends(s, { ...s.sends, [input.requestId]: send });
          let transferred = next.links.transferred;
          for (const a of input.attachments)
            transferred = plus(transferred, a.previewUrl, true as const);
          return { sends: next.sends, links: { ...next.links, transferred } };
        });
        if (d) {
          const remaining = d.attachments.filter((a) => !input.attachments.includes(a));
          const sentFiles = input.attachmentFiles ?? [];
          const files = draftFiles(d).filter(
            (f) => !sentFiles.some((s) => s.file.fileId === f.file.fileId),
          );
          const text = d.text === consumedText ? "" : d.text;
          put({
            ...d,
            text,
            attachments: remaining,
            files,
            edit: d.edit + 1,
            editedAt: now(),
            deviceOnly: false,
          });
        }
        return draftRef;
      },

      sendFailed(requestId) {
        const send = get().sends[requestId];
        if (!send) return;
        const owned = send.snapshotId ? snapshotOf(send) : null;
        if (send.snapshotId) {
          // The frame never left: the snapshot is known unsent, and stays its own message.
          set(without(requestId));
          if (owned)
            withSnapshots(owned.d.draftId, (list) =>
              list.map((x) =>
                x.snapshotId === send.snapshotId
                  ? {
                      ...x,
                      state: "returned",
                      dispatch: undefined,
                      why: { kind: "failed", reason: "The connection closed before it was sent." },
                    }
                  : x,
              ),
            );
          return;
        }
        giveBack(send, true, without(requestId));
      },

      accepted(requestId, sessionId) {
        const send = get().sends[requestId];
        if (!send || send.state === "accepted" || send.state === "refused") return;
        const acceptedSessionId = sessionId ?? send.sessionId ?? undefined;
        set((s) => ({
          sends: {
            ...s.sends,
            [requestId]: {
              ...send,
              state: "accepted",
              ...(acceptedSessionId ? { acceptedSessionId } : {}),
            },
          },
        }));
        let d = get().drafts[sendTarget(send)];
        if (!d) return;
        // An unbound draft's first message named a session: the draft is
        // that session's now, whatever view the reader has moved on to.
        const session =
          d.deviceConflict && send.sessionId !== null
            ? d.sessionId
            : (d.sessionId ?? acceptedSessionId ?? null);
        if (send.snapshotId || draftSnapshots(d).some((x) => x.requestId === requestId)) {
          // The host released this snapshot with the acceptance, in place: it
          // leaves both lists now, so no later save names it again (#3733).
          const release = <T extends { requestId: string }>(list: T[] | undefined) =>
            list?.filter((x) => x.requestId !== requestId);
          const host = d.host
            ? { ...d.host, ...(d.host.snapshots ? { snapshots: release(d.host.snapshots)! } : {}) }
            : null;
          const consumedHere =
            send.draftRef !== null &&
            send.draftRef.draftId === d.draftId &&
            d.host?.revision === send.draftRef.revision;
          d = { ...d, snapshots: release(d.snapshots) ?? [], host };
          if (consumedHere && host && (host.snapshots?.length ?? 0) > 0) {
            // Other snapshots remain: the host keeps the row at the next
            // revision with an empty composer, never a tombstone. What is
            // typed here since is saved over that revision.
            put({
              ...d,
              sessionId: session,
              uploads: new Map(),
              host: {
                ...host,
                revision: host.revision + 1,
                edit: -1,
                attachmentIds: [],
                ...(host.fileIds ? { fileIds: [] } : {}),
              },
              ...(d.sessionId === null && session !== null
                ? { bind: { sessionId: session, requestId } }
                : {}),
            });
            set((st) =>
              st.outgoingFull?.draftId === d!.draftId ||
              (session !== null && st.outgoingFull?.sessionId === session)
                ? { outgoingFull: null }
                : {},
            );
            return;
          }
          put(d);
          set((st) =>
            st.outgoingFull?.draftId === d!.draftId ||
            (session !== null && st.outgoingFull?.sessionId === session)
              ? { outgoingFull: null }
              : {},
          );
        }
        const wasConsumed =
          send.draftRef !== null &&
          send.draftRef.draftId === d.draftId &&
          d.host?.revision === send.draftRef.revision;
        if (wasConsumed && d.savingSince !== null) {
          // A save is out: the host may have stored a newer revision before
          // it accepted the message, and kept it. Its answer decides; a new
          // chat's draft keeps the proof to bind it if the host kept it.
          const id = d.draftId;
          put(
            {
              ...d,
              sessionId: session,
              ...(d.sessionId === null && session !== null
                ? { bind: { sessionId: session, requestId } }
                : {}),
            },
            (l) => ({ consumed: plus(l.consumed, id, true as const) }),
          );
          return;
        }
        if (wasConsumed) {
          if (
            !hasContent(d) &&
            !held(d.draftId) &&
            !d.deviceConflict &&
            draftSnapshots(d).length === 0
          ) {
            drop(d.draftId, session);
            return;
          }
          // Edits made after submitting become the next revision, under a
          // new id: the host's row for this one is a tombstone now.
          const id = d.draftId;
          put({ ...d, sessionId: session }, (l) => ({
            consumed: plus(l.consumed, id, true as const),
          }));
          rotate(get().drafts[d.draftId]!, session);
          return;
        }
        if (d.host && d.host.sessionId !== session && session !== null) {
          // Its other messages go to that chat too, so the host has to know the draft there (#6269).
          if (!hasContent(d) && draftSnapshots(d).length === 0) {
            put({ ...d, sessionId: session });
            return;
          }
          // Only a message that named this draft is the host's proof to bind it. A snapshot's always did.
          if (send.draftRef || send.snapshotId) {
            put({ ...d, sessionId: session, bind: { sessionId: session, requestId } });
            return;
          }
          put({ ...d, sessionId: session });
          rotate(get().drafts[d.draftId]!, session);
          return;
        }
        put({ ...d, sessionId: session });
        settle(d.draftId);
      },

      refused(requestId, reason) {
        const send = get().sends[requestId];
        if (!send || send.state === "accepted" || send.state === "refused") return;
        if (send.snapshotId) {
          // Known not accepted: the snapshot returns, kept as its own message.
          const owned = snapshotOf(send);
          set((st) => ({ sends: { ...st.sends, [requestId]: { ...send, state: "refused" } } }));
          if (owned)
            withSnapshots(owned.d.draftId, (list) =>
              list.map((x) =>
                x.snapshotId === send.snapshotId
                  ? {
                      ...x,
                      state: "returned",
                      dispatch: undefined,
                      why: { kind: "refused", reason: reason ?? "The brain refused this message." },
                    }
                  : x,
              ),
            );
          return;
        }
        // The refused message stays in the transcript, its images with it.
        giveBack(send, false, (st) => ({
          sends: { ...st.sends, [requestId]: { ...send, state: "refused" } },
          links: st.links,
        }));
      },

      unconfirmed(reason, only) {
        const pending = Object.values(get().sends).filter(
          (s) => s.state === "pending" && (only === undefined || s.requestId === only),
        );
        if (pending.length === 0) return [];
        set((s) => ({
          sends: {
            ...s.sends,
            ...Object.fromEntries(
              pending.map((p) => [p.requestId, { ...p, state: "unconfirmed" as const, reason }]),
            ),
          },
        }));
        return pending.map((p) => p.requestId);
      },

      editSend(requestId) {
        const send = get().sends[requestId];
        if (!send || send.state !== "unconfirmed") return;
        // A new chat's first message goes back to its own draft, which the new-chat view then shows.
        const target = sendTarget(send);
        if (send.sessionId === null) set({ fresh: target });
        else if (get().drafts[target]?.deviceConflict && get().drafts[target]?.sessionId === null) {
          const session = send.sessionId;
          link((l) => ({ deviceViews: plus(l.deviceViews, session, target) }));
        }
        giveBack(send, true, without(requestId));
      },

      resend(requestId, nextRequestId) {
        const state = get();
        const send = state.sends[requestId];
        if (!send || send.state !== "unconfirmed") return null;
        const d = state.drafts[sendTarget(send)];
        // The revision is named again only while the host still holds it.
        const draftRef =
          send.draftRef &&
          send.draftRef.draftId === d?.draftId &&
          d.host?.revision === send.draftRef.revision
            ? send.draftRef
            : null;
        const { draftRef: _old, ...message } = send.message;
        const next: DraftSend = {
          ...send,
          requestId: nextRequestId,
          draftRef,
          message: { ...message, requestId: nextRequestId, ...(draftRef ? { draftRef } : {}) },
          state: "pending",
          sentAt: now(),
        };
        const target = sendTarget(send);
        delete next.reason;
        delete next.checked;
        delete next.checkReason;
        set((s) => {
          const sends = { ...s.sends, [nextRequestId]: next };
          delete sends[requestId];
          // The replaced request's target goes with it (#5264).
          return {
            sends,
            links: {
              ...s.links,
              sendTargets: plus(minus(s.links.sendTargets, requestId), nextRequestId, target),
            },
          };
        });
        return next;
      },

      abandonSend(requestId) {
        if (!get().sends[requestId] && !Object.hasOwn(links().sendTargets, requestId)) return;
        set(without(requestId));
      },

      showNewChat(draftId) {
        if (get().fresh !== draftId) set({ fresh: draftId });
      },

      setChecked(requestId, checked, reason) {
        const send = get().sends[requestId];
        if (!send) return;
        const next = { ...send, checked };
        if (reason) next.checkReason = reason;
        else delete next.checkReason;
        set((s) => ({ sends: { ...s.sends, [requestId]: next } }));
      },

      setSupport(supported, limits, fileLimits = null, snapshotsOn = false) {
        set({
          supported,
          limits: limits ? { ...limits } : { ...SESSION_DRAFT_LIMITS },
          fileLimits: supported && fileLimits ? { ...fileLimits } : null,
          snapshotsOn: supported && fileLimits !== null && snapshotsOn,
        });
      },

      saving(draftId, since) {
        const d = get().drafts[draftId];
        if (d && d.savingSince !== since) put({ ...d, savingSince: since });
        if (since === null) settle(draftId);
      },

      saved(draftId, copy, uploads) {
        const d = get().drafts[draftId];
        if (!d) return;
        // Uploads the saved revision does not list were removed with it.
        const listed = new Set(copy.attachmentIds);
        const kept = new Map([...uploads].filter(([, id]) => listed.has(id)));
        for (const [a, id] of d.uploads)
          if (!kept.has(a) && d.attachments.includes(a) && !listed.has(id)) kept.set(a, id);
        // A revision acknowledged after this page's send was accepted is the
        // host's newer one: that send did not consume it.
        const fresher = copy.revision > (d.host?.revision ?? 0);
        // Snapshots replaced by Send again leave once the host no longer lists them.
        const listed2 = new Set((copy.snapshots ?? []).map((x) => x.snapshotId));
        const snapshots = d.snapshots?.filter((x) => !x.retiring || listed2.has(x.snapshotId));
        put(
          {
            ...d,
            ...(snapshots ? { snapshots } : {}),
            host: copy,
            uploads: kept,
            failure: null,
            savingSince: null,
            uncertain: false,
          },
          fresher ? (l) => ({ consumed: minus(l.consumed, draftId) }) : undefined,
        );
        // This tab freed a slot of the chat: the queue-full notice goes.
        if ((copy.snapshots?.length ?? 0) < (d.host?.snapshots?.length ?? 0)) {
          const full = get().outgoingFull;
          if (
            full &&
            (full.draftId === draftId ||
              (full.sessionId !== null && full.sessionId === d.sessionId))
          )
            set({ outgoingFull: null });
        }
        // Acknowledged unbound after this page's send bound the draft to a
        // session: no message named this revision, so nothing can bind it.
        // The content moves to a new id of that session; the old one goes.
        if (d.sessionId !== null && copy.sessionId !== d.sessionId && !d.bind) {
          rotate(get().drafts[draftId]!, d.sessionId);
          return;
        }
        settle(draftId);
      },

      saveFailed(draftId, failure, uncertain) {
        const d = get().drafts[draftId];
        if (d)
          put({
            ...d,
            failure,
            savingSince: null,
            ...(uncertain && d.host === null ? { uncertain: true } : {}),
          });
      },

      uploaded(draftId, attachment, attachmentId) {
        const d = get().drafts[draftId];
        if (!d) return;
        const uploads = new Map(d.uploads);
        uploads.set(attachment, attachmentId);
        put({ ...d, uploads });
      },

      forgetUploads(draftId) {
        const d = get().drafts[draftId];
        if (d && d.uploads.size > 0) put({ ...d, uploads: new Map() });
      },

      deleting(draftId, on) {
        const was = get().deletingDrafts;
        if ((was[draftId] === true) === on) return;
        const { [draftId]: _was, ...rest } = was;
        set({ deletingDrafts: on ? { ...rest, [draftId]: true } : rest });
      },

      adoptHostSnapshots(draftId, draft, options = {}) {
        const d = get().drafts[draftId];
        if (!d) return;
        const host = draft.snapshots ?? [];
        const mine = new Map(draftSnapshots(d).map((x) => [x.snapshotId, x]));
        const acknowledged = new Set((d.host?.snapshots ?? []).map((x) => x.snapshotId));
        // In the host's order, which is the order the messages were sent (#4566).
        const snapshots: ComposerSnapshot[] = [];
        for (const h of host) {
          const local = mine.get(h.snapshotId);
          if (!local && acknowledged.has(h.snapshotId)) {
            // Deleted here, or taken back by Edit. One the host already returned stays deleted: a save
            // may leave it out. A held or dispatched one the host keeps until it is returned, so it comes
            // back returned, to be deleted again once the host has that. Never held again (#4566).
            if (h.state !== "returned")
              snapshots.push({
                snapshotId: h.snapshotId,
                requestId: h.requestId,
                text: h.text,
                files: snapshotFiles(h),
                state: "returned",
                createdAt: h.createdAt,
                why: { kind: "cancelled" },
              });
            continue;
          }
          // A re-read of the refused edit: what changed here since (a cancel, say) is that edit, and stays.
          // A message neither this tab nor its last host copy knew (one a reload did not keep here) joins, paused.
          // Unless the host has moved it further (another device sent or returned it): that is never undone.
          if (options.sameEdit && local && SNAPSHOT_STAGE[h.state] <= SNAPSHOT_STAGE[local.state])
            snapshots.push(refreshSnapshot(local, h));
          else snapshots.push(...mergeSnapshots(local ? [local] : undefined, [h]));
        }
        const onHost = new Set(host.map((h) => h.snapshotId));
        // After them, a Send made here that the host never saw. One the host had and no longer lists was
        // deleted or released there: it is not saved again as new.
        const after = draftSnapshots(d).filter(
          (x) => !onHost.has(x.snapshotId) && !acknowledged.has(x.snapshotId),
        );
        if (options.sameEdit) {
          // Still the refused edit: a new one would lift its bound, and the same list would go again and again.
          put({
            ...d,
            host: hostCopy(draft, -1),
            snapshots: [...snapshots, ...after],
            uncertain: false,
          });
          return;
        }
        put({
          ...d,
          host: hostCopy(draft, -1),
          snapshots: [...snapshots, ...after],
          uncertain: false,
          edit: d.edit + 1,
          editedAt: now(),
        });
      },

      filesGone(draftId, fileIds) {
        const d = get().drafts[draftId];
        if (!d || !draftFiles(d).some((f) => fileIds.includes(f.file.fileId))) return;
        put({
          ...d,
          files: draftFiles(d).map((f) =>
            fileIds.includes(f.file.fileId) ? { ...f, lineage: GONE_LINEAGE } : f,
          ),
        });
      },

      photoSetAnswered(requested, requestedSession, { file, draft }, moved) {
        const bound = draft?.draftId ?? requested;
        const { draftId, sessionId } = resolveTarget(bound, requestedSession);
        const d = get().drafts[draftId] ?? blank(draftId, sessionId, now());
        const files = draftFiles(d);
        const known = files.some((f) => f.file.fileId === file.fileId);
        if (!known && !draft) return;
        let { host } = d;
        // Exactly the next revision is this call's own. Any other holds another device's change too: the
        // next save finds that out.
        if (moved && draft && draftId === bound && draft.revision === (host?.revision ?? 0) + 1) {
          const fileIds = [...new Set([...(host?.fileIds ?? []), file.fileId])];
          host = host
            ? { ...host, revision: draft.revision, fileIds, updatedAt: now() }
            : {
                revision: draft.revision,
                // The host made the draft for the set alone: what is typed here is still to be saved.
                edit: hasContent(d) || holdsSnapshots(d) ? -1 : d.edit,
                sessionId,
                attachmentIds: [],
                fileIds,
                updatedAt: now(),
              };
        }
        put({
          ...d,
          host,
          files: known
            ? files.map((f) => (f.file.fileId === file.fileId ? { ...f, file } : f))
            : // A message has one set: the one it had went out with another message.
              [...files.filter((f) => !f.file.photoSet), { file, lineage: bound }],
          ...(known ? {} : { editedAt: now() }),
        });
      },

      removed(draftId) {
        const d = get().drafts[draftId];
        if (!d) return;
        const back = withoutUnsentFiles(d);
        if (back) {
          put(back);
          return get().removed(draftId);
        }
        const carried = draftSnapshots(d).length > 0;
        if (!hasContent(d) && !carried) {
          if (held(draftId)) put({ ...d, host: null, uploads: new Map(), savingSince: null });
          else if (d.deviceConflict)
            rotate({ ...d, host: null, uploads: new Map(), savingSince: null }, d.sessionId);
          else drop(draftId);
          return;
        }
        // Typed again while the delete was out: the id is a tombstone now,
        // so the new words move to a new id of the same session.
        put({ ...d, host: null, uploads: new Map(), savingSince: null });
        rotate(get().drafts[draftId]!, d.sessionId, carried);
      },

      hostGone(draftId) {
        const d = get().drafts[draftId];
        // Its text was cleared here before, and its id stayed with the new chat.
        if (!d) return renew(draftId);
        // A message is out without an answer: the host may have taken the draft with it (#6771).
        // It stays for the reader to decide on, and the rest goes on under an id the host will take.
        const unanswered = (x: ComposerSnapshot) =>
          x.gone !== undefined ||
          (x.state === "dispatched" &&
            !x.retiring &&
            ["pending", "unconfirmed"].includes(get().sends[x.requestId]?.state ?? ""));
        // Nor does one the host never stored go with the draft it was made in.
        const unstored = (x: ComposerSnapshot) =>
          !x.retiring && !d.host?.snapshots?.some((h) => h.snapshotId === x.snapshotId);
        if (draftSnapshots(d).some((x) => unanswered(x) || unstored(x))) {
          const kept = {
            ...d,
            snapshots: draftSnapshots(d)
              .filter((x) => !x.retiring)
              .map((x) => (unanswered(x) ? { ...x, gone: x.gone ?? draftId } : x)),
          };
          link((l) => ({ consumed: plus(l.consumed, draftId, true as const) }));
          rotate(withoutUnsentFiles(kept) ?? kept, d.sessionId, true);
          return;
        }
        if (!hasContent(d)) {
          if (held(draftId)) put({ ...d, host: null, uploads: new Map() });
          else if (d.deviceConflict)
            rotate({ ...d, host: null, uploads: new Map(), savingSince: null }, d.sessionId);
          else dropGone(draftId);
          return;
        }
        if (d.host && isClean(d) && !held(draftId)) {
          // Deleted or sent on another device, with nothing new here.
          release(d.attachments, []);
          if (d.deviceConflict)
            rotate(
              { ...d, text: "", attachments: [], files: [], host: null, uploads: new Map() },
              d.sessionId,
            );
          else dropGone(draftId);
          return;
        }
        // Dirty content is never lost. The host's tombstone stops this id
        // from being saved again; the content becomes a new draft.
        const mine = Object.hasOwn(links().consumed, draftId);
        // Consumed here or not, the host holds no revision of this id to delete.
        if (!mine) link((l) => ({ consumed: plus(l.consumed, draftId, true as const) }));
        rotate(d, mine ? d.sessionId : null);
      },

      restore(draft) {
        const state = get();
        const local = state.drafts[draft.draftId];
        if (options.blocked?.(draft.sessionId) || (local && blocked(local))) return;
        if (!local) {
          // A second draft for a session that already keeps one here is a
          // conflict on that one, never a silent switch under the reader.
          if (draft.sessionId !== null) {
            const mine = Object.values(state.drafts).find(
              (d) => d.sessionId === draft.sessionId && (hasContent(d) || d.host),
            );
            if (mine) {
              get().conflictWith(mine.draftId, draft, false);
              return;
            }
          }
          // An id handed to the session before its draft arrived goes to this
          // one: work begun on it (an image decoding) lands here.
          const session = draft.sessionId;
          const given = session !== null ? handed(state.links, session) : undefined;
          put(
            fromHost(draft),
            session !== null && given !== undefined && !state.drafts[given]
              ? (l) => ({
                  successors: plus(l.successors, given, draft.draftId),
                  minted: plus(l.minted, session, mintDraftId()),
                })
              : undefined,
          );
          return;
        }
        if (local.host && local.host.revision >= draft.revision) return;
        // Emptied after a first save that got no answer: the draft client
        // settles that copy itself (deleting it, or a conflict on a newer
        // revision), so a host refresh never brings the cleared text back.
        if (!local.host && local.uncertain && !hasContent(local)) return;
        if (local.conflict?.sameId && local.conflict.other.revision >= draft.revision) return;
        // The host holds exactly what is here (a save whose answer was lost):
        // that is an acknowledgement, not another device's version.
        const hostFiles = draft.files ?? [];
        if (
          local.text === draft.text &&
          local.attachments.length === draft.attachments.length &&
          local.attachments.every((a, i) => a.attachment.data === draft.attachments[i]!.bytes) &&
          draftFiles(local).length === hostFiles.length &&
          draftFiles(local).every(
            (f, i) => f.lineage === draft.draftId && f.file.fileId === hostFiles[i]!.fileId,
          ) &&
          JSON.stringify(snapshotSaveList(local).writes) ===
            JSON.stringify((draft.snapshots ?? []).map(savedSnapshot))
        ) {
          // Bound on another device meanwhile: it is that session's draft here too.
          put({
            ...local,
            sessionId: local.sessionId ?? draft.sessionId,
            snapshots: local.snapshots?.map((s) =>
              refreshSnapshot(
                s,
                draft.snapshots?.find((h) => h.snapshotId === s.snapshotId),
              ),
            ),
            host: hostCopy(draft, local.edit),
            uploads: new Map(
              local.attachments.map((a, i) => [a, draft.attachments[i]!.attachmentId]),
            ),
            failure: null,
            uncertain: false,
          });
          return;
        }
        // A host refresh never overwrites dirty visible content (D52 §5).
        if ((local.host && !isClean(local)) || (!local.host && hasContent(local))) {
          get().conflictWith(local.draftId, draft, true);
          return;
        }
        release(local.attachments, []);
        put({
          ...fromHost(draft),
          snapshots: mergeSnapshots(local.snapshots, draft.snapshots),
          deviceConflict: local.deviceConflict,
          spoken: local.spoken,
          edit: local.edit + 1,
          host: hostCopy(draft, local.edit + 1),
        });
      },

      hostHolds(draftId, draft) {
        const d = get().drafts[draftId];
        if (!d) return;
        put({
          ...d,
          uncertain: false,
          host: {
            revision: draft.revision,
            edit: -1,
            sessionId: draft.sessionId,
            attachmentIds: draft.attachments.map((a) => a.attachmentId),
            ...(draft.files ? { fileIds: draft.files.map((f) => f.fileId) } : {}),
            updatedAt: draft.updatedAt,
          },
        });
      },

      conflictWith(draftId, other, sameId) {
        const d = get().drafts[draftId];
        if (d) put({ ...d, conflict: { other, sameId }, savingSince: null });
      },

      resolve(draftId, choice) {
        const d = get().drafts[draftId];
        if (!d?.conflict || blocked(d)) return;
        const { other, sameId } = d.conflict;
        const otherHost = hostCopy(other, -1);
        const orphan = (draftId: string, revision: number) =>
          set((s) => ({ orphans: [...s.orphans, { draftId, revision }] }));
        if (choice === "other") {
          release(d.attachments, []);
          if (sameId) {
            put({
              ...fromHost(other),
              snapshots: mergeSnapshots(d.snapshots, other.snapshots),
              deviceConflict: d.deviceConflict,
              spoken: d.spoken,
              edit: d.edit + 1,
              host: hostCopy(other, d.edit + 1),
            });
            return;
          }
          // The other device's draft is this session's draft now; this one goes.
          if (d.host) orphan(d.draftId, d.host.revision);
          drop(d.draftId);
          put(fromHost(other));
          return;
        }
        if (choice === "both") {
          // The other version becomes an unbound Draft entry of its own.
          // Its originals stay the other draft's lineage: the copy shows them as needing to be chosen again.
          const copy: ComposerDraft = {
            ...blank(mintDraftId(), null, now()),
            text: other.text,
            attachments: other.attachments.map(attachmentFromDraft),
            files: (other.files ?? []).map((file) => ({ file, lineage: other.draftId })),
            editedAt: other.updatedAt,
            edit: 1,
          };
          put(copy);
          if (!sameId) orphan(other.draftId, other.revision);
        } else if (!sameId) {
          orphan(other.draftId, other.revision);
        }
        const current = get().drafts[draftId]!;
        // Keeping this device's: the next save writes over the host's
        // revision, on purpose. Its images upload again, since the other
        // device's save may have dropped them.
        // The other version's snapshots are never dropped by keeping this
        // one: the host refuses to lose a held or dispatched one.
        const theirs = mergeSnapshots(undefined, other.snapshots).filter(
          (x) => !draftSnapshots(current).some((m) => m.snapshotId === x.snapshotId),
        );
        put(
          sameId
            ? {
                ...current,
                conflict: null,
                host: otherHost,
                uploads: new Map(),
                failure: null,
                ...(theirs.length ? { snapshots: [...draftSnapshots(current), ...theirs] } : {}),
              }
            : { ...current, conflict: null, failure: null },
        );
      },

      bound(draftId, revision) {
        const d = get().drafts[draftId];
        if (!d?.host || !d.bind) return;
        put({ ...d, bind: null, host: { ...d.host, revision, sessionId: d.bind.sessionId } });
      },

      bindFailed(draftId) {
        const d = get().drafts[draftId];
        if (!d) return;
        put({ ...d, bind: null });
        rotate(get().drafts[draftId]!, d.sessionId);
      },

      createSnapshot(draftId, sessionId, snapshot, consumedText) {
        const d = get().drafts[draftId] ?? blank(draftId, sessionId, now());
        const moved = new Set(snapshot.files.map((f) => f.fileId));
        put({
          ...d,
          snapshots: [...draftSnapshots(d), snapshot],
          text: d.text === consumedText ? "" : d.text,
          files: draftFiles(d).filter((f) => !moved.has(f.file.fileId)),
          edit: d.edit + 1,
          editedAt: now(),
          deviceOnly: false,
        });
      },

      patchSnapshot(draftId, snapshotId, patch, local = false) {
        withSnapshots(
          draftId,
          (list) =>
            list.some((x) => x.snapshotId === snapshotId)
              ? list.map((x) => (x.snapshotId === snapshotId ? { ...x, ...patch } : x))
              : null,
          local,
        );
      },

      snapshotsRefused(draftId, snapshotIds, limit) {
        const d = get().drafts[draftId];
        if (!d) return;
        const refused = draftSnapshots(d).filter((x) => snapshotIds.includes(x.snapshotId));
        if (refused.length === 0) return;
        // Nothing was stored and nothing sent: the text and files go back to
        // the composer, ahead of anything typed since.
        let text = d.text;
        for (const r of [...refused].reverse())
          text = text ? (r.text ? `${r.text}\n${text}` : text) : r.text;
        const back = refused.flatMap((r) =>
          r.files.flatMap((f) => (f.file ? [{ file: f.file, lineage: draftId }] : [])),
        );
        const files = [
          ...back,
          ...draftFiles(d).filter((f) => !back.some((b) => b.file.fileId === f.file.fileId)),
        ];
        put({
          ...d,
          text,
          files,
          snapshots: draftSnapshots(d).filter((x) => !snapshotIds.includes(x.snapshotId)),
          edit: d.edit + 1,
          editedAt: now(),
        });
        set({ outgoingFull: { draftId, sessionId: d.sessionId, limit } });
      },

      snapshotStored(draftId, snapshotId, itemId, file) {
        withSnapshots(draftId, (list) =>
          list.map((x) => {
            if (x.snapshotId !== snapshotId) return x;
            const uploads = (x.uploads ?? []).filter((id) => id !== itemId);
            // Only a held snapshot's files change: a cancelled one keeps what it had.
            if (x.state !== "held" || x.files.some((f) => f.fileId === file.fileId))
              return { ...x, uploads };
            return { ...x, uploads, files: [...x.files, { fileId: file.fileId, file }] };
          }),
        );
      },

      snapshotUploadFailed(draftId, snapshotId, itemId, why) {
        withSnapshots(draftId, (list) =>
          list.map((x) => {
            if (x.snapshotId !== snapshotId) return x;
            if (x.state !== "held")
              return { ...x, uploads: (x.uploads ?? []).filter((id) => id !== itemId) };
            return { ...x, state: "returned", uploads: [], why, dispatch: undefined };
          }),
        );
      },

      editSnapshot(draftId, snapshotId) {
        const d = get().drafts[draftId];
        const s = d && draftSnapshots(d).find((x) => x.snapshotId === snapshotId);
        if (!d || !s || s.state !== "returned") return false;
        // Never merged: Edit opens only into an empty composer.
        if (d.text.length > 0 || d.attachments.length > 0 || draftFiles(d).length > 0) return false;
        const lineage = s.gone ?? draftId;
        const files = s.files.flatMap((f) => (f.file ? [{ file: f.file, lineage }] : []));
        put({
          ...d,
          text: s.text,
          files,
          snapshots: draftSnapshots(d).filter((x) => x.snapshotId !== snapshotId),
          edit: d.edit + 1,
          editedAt: now(),
        });
        return true;
      },

      deleteSnapshot(draftId, snapshotId) {
        withSnapshots(draftId, (list) =>
          list.some((x) => x.snapshotId === snapshotId && x.state === "returned")
            ? list.filter((x) => x.snapshotId !== snapshotId)
            : null,
        );
      },

      resendSnapshot(draftId, snapshotId, next) {
        withSnapshots(draftId, (list) => {
          const i = list.findIndex(
            (x) => x.snapshotId === snapshotId && x.state === "dispatched" && !x.retiring,
          );
          if (i < 0) return null;
          const old = list[i]!;
          // Its originals were its own draft's, which is gone: they have to be chosen again.
          if (old.gone !== undefined && old.files.length > 0)
            return list.map((x) =>
              x === old
                ? {
                    ...old,
                    state: "returned" as const,
                    dispatch: undefined,
                    why: { kind: "failed" as const, reason: "Its files have to be chosen again." },
                  }
                : x,
            );
          const fresh: ComposerSnapshot = {
            snapshotId: next.snapshotId,
            requestId: next.requestId,
            text: old.text,
            files: old.files,
            state: "dispatched",
            createdAt: null,
            dispatch: "due",
            message: next.message,
            ...(old.gone === undefined ? { replaces: old.snapshotId } : {}),
          };
          // Its successor takes its place in the order; the old one retires.
          return [
            ...list.slice(0, i),
            { ...old, retiring: true, dispatch: undefined },
            fresh,
            ...list.slice(i + 1),
          ];
        });
      },

      snapshotReleased(draftId, requestId) {
        const d = get().drafts[draftId];
        if (!d) return;
        const release = <T extends { requestId: string }>(list: T[] | undefined) =>
          list?.filter((x) => x.requestId !== requestId);
        put({
          ...d,
          snapshots: release(d.snapshots) ?? [],
          host: d.host
            ? { ...d.host, ...(d.host.snapshots ? { snapshots: release(d.host.snapshots)! } : {}) }
            : null,
        });
        const full = get().outgoingFull;
        if (
          full &&
          (full.draftId === draftId || (full.sessionId !== null && full.sessionId === d.sessionId))
        )
          set({ outgoingFull: null });
      },

      beginSnapshotSend({ unconfirmedAs, ...input }) {
        const send: DraftSend = {
          ...input,
          origin: input.origin ?? input.requestId,
          sentAt: now(),
          ...(unconfirmedAs
            ? { state: "unconfirmed", reason: unconfirmedAs }
            : { state: "pending" }),
        };
        set((s) => pruneSends(s, { ...s.sends, [input.requestId]: send }));
      },

      clearOutgoingFull() {
        if (get().outgoingFull) set({ outgoingFull: null });
      },

      takeOrphans() {
        const orphans = get().orphans;
        if (orphans.length > 0) set({ orphans: [] });
        return orphans;
      },
    };
  });
}

export type DraftStore = ReturnType<typeof createDraftStore>;
