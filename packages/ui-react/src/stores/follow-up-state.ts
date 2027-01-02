import { createStore } from "zustand/vanilla";
import {
  FOLLOW_UP_EDIT_HOLD_MS,
  FOLLOW_UP_WITHDRAWN_REASON,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  editDirty,
  editReported,
  editTextArrived,
  editWaits,
  leftBehind,
  openEdit,
  type FollowUpEdit,
} from "./follow-up-edit.js";
import { inOrder, moves, movesReported, type FollowUpMove } from "./follow-up-move.js";
import { noticeText, withRefused, type RefusedChange } from "./follow-up-notice.js";
import type {
  AttachmentFile,
  FollowUpPosition,
  MessageSource,
  QueuedFollowUpView,
  ServerFollowUpRefused,
  ServerFollowUpText,
  ServerSessionQueue,
  SharedFileMeta,
  ThinkingLevel,
} from "@schlessera/brain-ui-sdk/protocol";
import type { MessageAttachment } from "./chat-state.js";

/**
 * Follow-ups the agent has not received yet, per session (#1002).
 *
 * A message sent while its session is busy is not drawn in the transcript
 * while it waits: it is a pill above the composer, and it enters the chat only
 * when its own turn starts, at that point in the conversation. What the host
 * reports (`session_queue`) is authoritative and rebuilt after every reload or
 * reconnect. A message this client has just sent is shown at once, as a local
 * entry, until the host's report includes it or refuses it.
 *
 * Held outside the transcript buffers: a history replace must not erase it,
 * and an evicted buffer must not lose it.
 */
export interface PendingFollowUp {
  /** The host's id, or `local:{requestId}` until the host reports it. */
  id: string;
  requestId?: string;
  text: string;
  attachmentCount?: number;
  fileCount?: number;
  /** The originals among them, when this client sent it: the host reports only the counts. */
  attachmentFiles?: AttachmentFile[];
  source?: MessageSource;
  queuedAt: number;
  /** The host's few-word label (#1004), once its label model wrote one. */
  label?: string;
  /** The host has reported it: it is persisted for as long as the host runs. */
  confirmed: boolean;
  /** How often its text was replaced, `text` being only its head, and whether the host takes a new one (#6571). */
  textVersion?: number;
  textTruncated?: boolean;
  editable?: true;
}

/** What this client sent, kept to draw its message exactly when it starts. */
interface LocalFollowUp {
  requestId: string;
  text: string;
  /** The version of `text` on the host: what was sent is 0, a save made here is newer (#6571). */
  textVersion?: number;
  source: MessageSource;
  attachments?: MessageAttachment[];
  files?: SharedFileMeta[];
  attachmentFiles?: AttachmentFile[];
  thinkingLevel?: ThinkingLevel;
  queuedAt: number;
  /** The queued status accepted this request before its first queue report. */
  accepted?: boolean;
}

/** One polite announcement for the pending group (D52 §3). */
interface FollowUpAnnouncement {
  sessionId: string;
  text: string;
  /** Bumped per announcement, so the same words announce twice. */
  seq: number;
}

/** A follow-up that has just been handed to the agent, for the transcript. */
export interface StartedFollowUp {
  sessionId: string;
  turnId?: string;
  requestId?: string;
  text: string;
  source?: MessageSource;
  attachments?: MessageAttachment[];
  attachmentCount?: number;
  files?: SharedFileMeta[];
  attachmentFiles?: AttachmentFile[];
  /** Shared files the host counted; their metadata comes from the sender or history. */
  fileCount?: number;
  /** `text` is the host's shortened report of a longer message; history has it whole. */
  textTruncated?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** This page sent it. */
  mine?: true;
}

/** A deletion this client asked for and the host has not answered (#6568). */
interface Removal {
  sessionId: string;
  /** What the reader called it, for the words of a refusal. */
  label: string;
  /** Its connection closed first: the host's next report says what became of it. */
  lost?: boolean;
}

export interface FollowUpState {
  /** The host's last report per session, in the order it will run them. */
  reported: Record<string, QueuedFollowUpView[]>;
  /** Sent by this client and not yet reported, per session, in send order. */
  local: Record<string, LocalFollowUp[]>;
  /** Merged and ordered for display: reported first, as this client's moves leave them, then local. */
  pending: Record<string, PendingFollowUp[]>;
  announcement: FollowUpAnnouncement | null;
  /** This host lets the client change a follow-up it still holds: delete, edit or move it (#6568, #6571, #6569). */
  deletable: boolean;
  /** Deletions in flight, by follow-up id. */
  removing: Record<string, Removal>;
  /** Moves in flight per session, in the order they were asked for (#6569). */
  moving: Record<string, FollowUpMove[]>;
  /**
   * The changes that were refused in each session, or may have been (`noticeText`),
   * until the reader dismisses them or moves on there. One leaves when the host
   * has made it after all, or its follow-up is gone.
   */
  notices: Record<string, RefusedChange[]>;
  /** The open edit of each session's follow-ups, one at a time (#6571). */
  edits: Record<string, FollowUpEdit>;
  /**
   * The queue does not go on because this follow-up is being edited, here or
   * somewhere else. `until` is when it does at the latest and `since` when the
   * host last said so, both on this device's clock.
   */
  waiting: Record<string, { id: string; since: number; until: number }>;
  /** Show a message this client just sent while its session was busy. */
  addLocal(sessionId: string, entry: LocalFollowUp): void;
  markAccepted(requestId: string): void;
  /**
   * Apply a host report. Returns the follow-up that started, with what this
   * client sent for it when it was the sender, so the transcript can draw it.
   */
  applyReport(frame: ServerSessionQueue): StartedFollowUp | null;
  /**
   * A turn started for a request this client is still showing as local: the
   * host ran it at once (the session had just gone idle). It is the agent's.
   */
  takeLocal(requestId: string): StartedFollowUp | null;
  /** The host refused, or never confirmed, a local entry: it is not pending. */
  dropLocal(requestId: string): void;
  /**
   * The reader asked to delete a follow-up. False when it cannot be asked for:
   * the host does not hold it, or an earlier request is still in flight. It
   * stays pending until the host's report leaves it out.
   */
  beginRemoval(sessionId: string, id: string, label: string): boolean;
  /** A deletion was refused, or never reached the host. One nobody here asked for is not news. */
  refuseRemoval(id: string, reason: string): void;
  /**
   * The reader moved a follow-up. The list shows the new order from now on,
   * until the host has answered. Returns the id to ask under, or null when there
   * is nothing to ask for: the host does not hold it, or it is there already.
   */
  beginMove(sessionId: string, id: string, to: FollowUpPosition, label: string): string | null;
  /** A move was refused, or never reached the host. The list goes back to the host's order. */
  refuseMove(sessionId: string, moveId: string | undefined, reason: string): void;
  /**
   * A refusal that names no follow-up may be any change asked for on this
   * connection, in any session. All its deletions and moves are given up on, and
   * one is blamed only when it was the only change. The words for `openSessionId`
   * are announced last, because only the open session's announcement is heard.
   */
  refuseUnnamed(reason: string, openSessionId?: string | null): void;
  dismissNotice(sessionId: string): void;
  /**
   * The reader opened an editor. Null when there is nothing to edit: the host
   * does not hold it or takes no new text, or another edit's text is unsaved.
   */
  beginEdit(sessionId: string, id: string, label: string): FollowUpEdit | null;
  editDraft(sessionId: string, text: string): void;
  /** The draft goes to the host, which has the last word on it. */
  savingEdit(sessionId: string): void;
  /** A save did not happen, and why. The draft stays. */
  editProblem(sessionId: string, problem: string): void;
  /** The host is being asked for the whole text: by an opening, or about one or a save it may never have got. */
  editAsked(sessionId: string): void;
  /** The whole text an edit asked for. It ends one whose save had been made, its answer lost. */
  editText(frame: ServerFollowUpText): void;
  /** The host refused an edit's hold or save. */
  refuseEdit(frame: Pick<ServerFollowUpRefused, "sessionId" | "editId" | "code" | "message">): void;
  endEdit(sessionId: string): void;
  /** Retain pills until the new connection reports each authoritative queue. */
  reconnect(supported: boolean, principalKey?: string, deletable?: boolean): void;
  /** Discard one retired chat's queue and release its accepted previews. */
  retire(sessionId: string): void;
  /** Discard a principal's queues and release accepted previews. */
  reset(): void;
}

/** This client's own text is what the host has: nobody replaced it since. */
const sameText = (
  mine: Pick<LocalFollowUp, "textVersion">,
  theirs: Pick<QueuedFollowUpView, "textVersion">,
) => (mine.textVersion ?? 0) === (theirs.textVersion ?? 0);

const NO_ANSWER = "The connection closed before the host answered.";

const refusedMove = ({ id, moveId, label }: FollowUpMove) => ({
  id,
  moveId,
  label,
  what: "moved" as const,
});

function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _gone, ...rest } = map;
  return rest;
}

function merge(
  reported: QueuedFollowUpView[] = [],
  local: LocalFollowUp[] = [],
): PendingFollowUp[] {
  const known = new Set(reported.map((entry) => entry.requestId).filter(Boolean));
  // The host may report only the head of a long text; this client still has
  // the whole of what it sent, unless its text was replaced since (#6571).
  const sent = new Map(local.map((entry) => [entry.requestId, entry]));
  return [
    ...reported.map((entry) => {
      const mine = entry.requestId ? sent.get(entry.requestId) : undefined;
      const originals = mine?.attachmentFiles && { attachmentFiles: mine.attachmentFiles };
      if (!mine || !sameText(mine, entry)) return { ...entry, ...originals, confirmed: true };
      const { textTruncated: _shortened, ...rest } = entry;
      return { ...rest, ...originals, text: mine.text, confirmed: true };
    }),
    ...local
      .filter((entry) => !known.has(entry.requestId))
      .map((entry) => ({
        id: `local:${entry.requestId}`,
        requestId: entry.requestId,
        text: entry.text,
        ...(entry.attachments?.length ? { attachmentCount: entry.attachments.length } : {}),
        ...(entry.files?.length || entry.attachmentFiles?.length
          ? { fileCount: (entry.files?.length ?? 0) + (entry.attachmentFiles?.length ?? 0) }
          : {}),
        ...(entry.attachmentFiles ? { attachmentFiles: entry.attachmentFiles } : {}),
        source: entry.source,
        queuedAt: entry.queuedAt,
        confirmed: false,
      })),
  ];
}

/**
 * Release the image previews of local entries that will never reach the
 * transcript. Once the host accepted a send, the composer let go of its
 * previews and only the entry holds them; a started entry hands them to its
 * transcript message instead, which the chat store releases.
 */
function releasePreviews(entries: readonly LocalFollowUp[]): void {
  for (const entry of entries) {
    for (const attachment of entry.attachments ?? []) {
      if (attachment.previewUrl.startsWith("blob:")) URL.revokeObjectURL(attachment.previewUrl);
    }
  }
}

function withSession<T>(
  map: Record<string, T[]>,
  sessionId: string,
  value: T[],
): Record<string, T[]> {
  const next = { ...map };
  if (value.length) next[sessionId] = value;
  else delete next[sessionId];
  return next;
}

/** Only accepted entries own previews. The composer still owns unsent ones. */
function releaseAccepted(state: FollowUpState, sessionId: string) {
  const reported = new Set(state.reported[sessionId]?.map((row) => row.requestId));
  releasePreviews(
    (state.local[sessionId] ?? []).filter(
      (entry) => entry.accepted || reported.has(entry.requestId),
    ),
  );
}

export function createFollowUpStore() {
  return createStore<FollowUpState>((set, get) => {
    let seq = 0;
    let principal: string | undefined;
    let principalSeen = false;
    let refreshing = new Set<string>();
    /**
     * Deletions given up on for a refusal that named none of them. The refused
     * frame may have been another one, so the host can still answer these.
     */
    let doubted: Record<string, Removal> = {};
    /** Each session's moves given up on the same way, until the reader asks for another there. */
    let doubtedMoves: Record<string, FollowUpMove[]> = {};
    const announce = (sessionId: string, text: string): FollowUpAnnouncement => ({
      sessionId,
      text,
      seq: ++seq,
    });

    /** Write one session's lists and recompute its merged view. */
    const write = (
      sessionId: string,
      reported: QueuedFollowUpView[],
      local: LocalFollowUp[],
      announcement?: FollowUpAnnouncement,
    ) => {
      const state = get();
      set({
        reported: withSession(state.reported, sessionId, reported),
        local: withSession(state.local, sessionId, local),
        pending: withSession(
          state.pending,
          sessionId,
          merge(inOrder(reported, state.moving[sessionId]), local),
        ),
        ...(announcement ? { announcement } : {}),
      });
    };

    /** Changes that were refused, or may have been: shown until dismissed, and announced once. */
    const refused = (sessionId: string, ...changes: RefusedChange[]) => {
      const { notices } = get();
      return {
        notices: { ...notices, [sessionId]: withRefused(notices[sessionId], changes) },
        announcement: announce(sessionId, noticeText(changes)!),
      };
    };

    /** Take back what a session says about changes that are no longer in doubt. */
    const settleNotice = (sessionId: string, settled: (change: RefusedChange) => boolean) => {
      const { notices } = get();
      const changes = notices[sessionId];
      if (changes?.some(settled))
        set({
          notices: withSession(
            notices,
            sessionId,
            changes.filter((change) => !settled(change)),
          ),
        });
    };

    /** Write one session's moves in flight, and the order they leave. */
    const putMoves = (
      sessionId: string,
      moving: FollowUpMove[],
      more: Partial<FollowUpState> = {},
    ) => {
      set((state) => ({ moving: withSession(state.moving, sessionId, moving), ...more }));
      const { reported, local } = get();
      write(sessionId, reported[sessionId] ?? [], local[sessionId] ?? []);
    };

    /** Write one session's edit, or end it. */
    const putEdit = (
      sessionId: string,
      edit: FollowUpEdit | null,
      more: Partial<FollowUpState> = {},
    ) =>
      set((state) => ({
        edits: edit ? { ...state.edits, [sessionId]: edit } : without(state.edits, sessionId),
        ...more,
      }));

    /** What a report says about the session's open edit. */
    const settleEdit = (frame: ServerSessionQueue) => {
      const { edits, removing } = get();
      const edit = edits[frame.sessionId];
      if (!edit) return;
      const next = editReported(edit, frame, removing[edit.id] !== undefined);
      if (next === edit) return;
      const lost = next?.left && !edit.left ? next.left : undefined;
      putEdit(
        frame.sessionId,
        next,
        lost ? { announcement: announce(frame.sessionId, `“${edit.label}”: ${lost}`) } : {},
      );
    };

    /**
     * What a report says about the deletions in flight. One that left without
     * running is gone, whoever took it. One the agent received stays in flight
     * until the host's refusal says so. One whose connection closed is judged
     * by the first report after it: still listed means it was not deleted.
     */
    const settleRemovals = (frame: ServerSessionQueue) => {
      const { removing } = get();
      const gone = new Set((frame.dropped ?? []).map((entry) => entry.id));
      const listed = new Set(frame.followUps.map((entry) => entry.id));
      const lost = Object.entries(removing).filter(
        ([id, entry]) => entry.lost && entry.sessionId === frame.sessionId && !gone.has(id),
      );
      for (const [id] of lost) if (!listed.has(id)) gone.add(id);
      if (Object.keys(removing).some((id) => gone.has(id)))
        set({
          removing: Object.fromEntries(Object.entries(removing).filter(([id]) => !gone.has(id))),
        });
      for (const id of gone) delete doubted[id];
      // A refusal that named nothing was guessed to be about this one.
      settleNotice(frame.sessionId, (change) => gone.has(change.id));
      for (const [id] of lost) if (listed.has(id)) get().refuseRemoval(id, NO_ANSWER);
    };

    return {
      reported: {},
      local: {},
      pending: {},
      announcement: null,
      deletable: false,
      removing: {},
      moving: {},
      notices: {},
      edits: {},
      waiting: {},

      addLocal(sessionId, entry) {
        const state = get();
        const local = [
          ...(state.local[sessionId] ?? []).filter((e) => e.requestId !== entry.requestId),
          entry,
        ];
        write(
          sessionId,
          state.reported[sessionId] ?? [],
          local,
          announce(sessionId, "Follow-up queued"),
        );
        get().dismissNotice(sessionId);
      },

      markAccepted(requestId) {
        const state = get();
        for (const [sessionId, entries] of Object.entries(state.local)) {
          if (!entries.some((e) => e.requestId === requestId)) continue;
          write(
            sessionId,
            state.reported[sessionId] ?? [],
            entries.map((e) => (e.requestId === requestId ? { ...e, accepted: true } : e)),
          );
        }
      },

      applyReport(frame) {
        const state = get();
        const sessionId = frame.sessionId;
        const before = state.local[sessionId] ?? [];
        const leftIds = new Set(
          [
            frame.started?.requestId,
            ...(frame.dropped ?? []).map((entry) => entry.requestId),
          ].filter(Boolean),
        );
        // A local entry is kept until the host starts or drops it: once the
        // host reports it the merge hides it, but its previews are still what
        // the transcript draws when it starts.
        const fresh = refreshing.delete(sessionId);
        const reportedBefore = new Set((state.reported[sessionId] ?? []).map((e) => e.requestId));
        const reportedNow = new Set(frame.followUps.map((e) => e.requestId));
        const disappeared = before.filter(
          (e) =>
            fresh &&
            (e.accepted || reportedBefore.has(e.requestId)) &&
            !reportedNow.has(e.requestId) &&
            e.requestId !== frame.started?.requestId,
        );
        releasePreviews(disappeared.filter((e) => !leftIds.has(e.requestId)));
        // A save made here is this client's own text from now on, whole.
        const edit = state.edits[sessionId];
        const saved =
          frame.edited && edit?.sent !== undefined && edit.editId === frame.edited.editId
            ? frame.followUps.find((entry) => entry.id === edit.id)
            : undefined;
        const local = before
          .filter((entry) => !leftIds.has(entry.requestId) && !disappeared.includes(entry))
          .map((entry) =>
            saved?.requestId === entry.requestId
              ? { ...entry, text: edit!.sent!, textVersion: saved.textVersion }
              : entry,
          );
        const droppedIds = new Set(
          (frame.dropped ?? []).map((entry) => entry.requestId).filter(Boolean),
        );
        releasePreviews(before.filter((entry) => droppedIds.has(entry.requestId)));
        const mine = frame.started?.requestId
          ? before.find((entry) => entry.requestId === frame.started!.requestId)
          : undefined;
        const asked = state.moving[sessionId] ?? [];
        const { open, unsure } = movesReported(asked, frame);
        // The list shows the draft of a follow-up the agent has taken, not the
        // follow-up, so the other rows are numbered without it.
        const taken = edit?.left === undefined ? undefined : edit.id;
        const placeIn = (list: readonly { id: string }[]) =>
          list
            .filter((entry) => entry.id !== taken)
            .findIndex((entry) => entry.id === frame.moved?.id);
        const place = placeIn(inOrder(frame.followUps, open));
        const wasShown = (requestId?: string, id?: string) =>
          (state.pending[sessionId] ?? []).some(
            (entry) => (requestId && entry.requestId === requestId) || entry.id === id,
          );
        const firstDrop = frame.dropped?.find((entry) => wasShown(entry.requestId, entry.id));
        const announcement =
          frame.started && wasShown(frame.started.requestId, frame.started.id)
            ? announce(sessionId, "Follow-up sent to the agent")
            : firstDrop
              ? announce(
                  sessionId,
                  firstDrop.reason === FOLLOW_UP_WITHDRAWN_REASON
                    ? "Follow-up deleted"
                    : `Follow-up dropped: ${firstDrop.reason}`,
                )
              : frame.edited
                ? announce(sessionId, "Follow-up changed")
                : frame.moved && open.length === asked.length
                  ? announce(sessionId, "Follow-up moved")
                  : // This client's own move was announced where it was made, with its place.
                    place !== -1 && place !== placeIn(state.pending[sessionId] ?? [])
                    ? announce(sessionId, `Follow-up moved to position ${place + 1}`)
                    : undefined;
        set({ moving: withSession(state.moving, sessionId, open) });
        write(sessionId, frame.followUps, local, announcement);
        const since = Date.now();
        set({
          waiting: frame.waiting
            ? {
                ...state.waiting,
                [sessionId]: {
                  id: frame.waiting.id,
                  since,
                  until:
                    since +
                    Math.min(Math.max(frame.waiting.remainingMs, 0), FOLLOW_UP_EDIT_HOLD_MS),
                },
              }
            : without(state.waiting, sessionId),
        });
        settleEdit(frame);
        settleRemovals(frame);
        if (unsure)
          set(
            refused(sessionId, {
              ...unsure,
              what: "moved",
              certain: false,
              reason: NO_ANSWER,
            }),
          );
        // A refusal that named nothing was guessed to be about this one.
        else if (frame.moved)
          settleNotice(sessionId, (change) => change.moveId === frame.moved!.moveId);
        if (!frame.started) return null;
        const started = frame.started;
        const own = mine && sameText(mine, started);
        return {
          sessionId,
          turnId: started.turnId,
          ...(started.requestId ? { requestId: started.requestId } : {}),
          text: own ? mine.text : started.text,
          ...(mine ? { mine: true as const } : {}),
          ...(started.source ? { source: started.source } : mine ? { source: mine.source } : {}),
          ...(mine?.attachments?.length ? { attachments: mine.attachments } : {}),
          ...(started.attachmentCount ? { attachmentCount: started.attachmentCount } : {}),
          ...(started.fileCount ? { fileCount: started.fileCount } : {}),
          ...(!own && started.textTruncated ? { textTruncated: true } : {}),
          ...(mine?.files?.length ? { files: mine.files } : {}),
          ...(mine?.attachmentFiles ? { attachmentFiles: mine.attachmentFiles } : {}),
          ...(mine?.thinkingLevel !== undefined ? { thinkingLevel: mine.thinkingLevel } : {}),
        };
      },

      takeLocal(requestId) {
        const state = get();
        for (const [sessionId, entries] of Object.entries(state.local)) {
          const mine = entries.find((entry) => entry.requestId === requestId);
          if (!mine) continue;
          // The host may hold it with a text written somewhere else since (#6571).
          const theirs = state.reported[sessionId]?.find((entry) => entry.requestId === requestId);
          const changed = theirs && !sameText(mine, theirs) ? theirs : undefined;
          write(
            sessionId,
            state.reported[sessionId] ?? [],
            entries.filter((entry) => entry !== mine),
            announce(sessionId, "Follow-up sent to the agent"),
          );
          return {
            sessionId,
            requestId,
            text: changed ? changed.text : mine.text,
            mine: true,
            ...(changed?.textTruncated ? { textTruncated: true } : {}),
            source: mine.source,
            ...(mine.attachments?.length ? { attachments: mine.attachments } : {}),
            ...(mine.files?.length ? { files: mine.files } : {}),
            ...(mine.attachmentFiles ? { attachmentFiles: mine.attachmentFiles } : {}),
            ...(mine.thinkingLevel !== undefined ? { thinkingLevel: mine.thinkingLevel } : {}),
          };
        }
        return null;
      },

      dropLocal(requestId) {
        const state = get();
        for (const [sessionId, entries] of Object.entries(state.local)) {
          if (!entries.some((entry) => entry.requestId === requestId)) continue;
          write(
            sessionId,
            state.reported[sessionId] ?? [],
            entries.filter((entry) => entry.requestId !== requestId),
          );
        }
      },

      beginRemoval(sessionId, id, label) {
        const { deletable, removing, pending, notices } = get();
        const held = pending[sessionId]?.some((entry) => entry.id === id && entry.confirmed);
        if (!deletable || !held || removing[id]) return false;
        delete doubted[id];
        set({
          removing: { ...removing, [id]: { sessionId, label } },
          notices: without(notices, sessionId),
        });
        return true;
      },

      refuseRemoval(id, reason) {
        const { [id]: asked, ...removing } = get().removing;
        const removal = asked ?? doubted[id];
        delete doubted[id];
        if (removal)
          set({
            removing,
            ...refused(removal.sessionId, {
              id,
              label: removal.label,
              what: "deleted",
              certain: true,
              reason,
            }),
          });
      },

      beginMove(sessionId, id, to, label) {
        const { deletable, removing, reported, moving, notices } = get();
        const asked = moving[sessionId] ?? [];
        const queue = inOrder(reported[sessionId] ?? [], asked);
        if (!deletable || removing[id] || !moves(queue, { id, to })) return null;
        const moveId = crypto.randomUUID();
        doubtedMoves = without(doubtedMoves, sessionId);
        putMoves(sessionId, [...asked, { id, moveId, to, label }], {
          notices: without(notices, sessionId),
        });
        return moveId;
      },

      refuseMove(sessionId, moveId, reason) {
        const asked = get().moving[sessionId] ?? [];
        const named = (entry: FollowUpMove) => entry.moveId === moveId;
        const inDoubt = doubtedMoves[sessionId] ?? [];
        const move = asked.find(named) ?? inDoubt.find(named);
        if (!move) return;
        doubtedMoves[sessionId] = inDoubt.filter((entry) => entry !== move);
        putMoves(
          sessionId,
          asked.filter((entry) => entry !== move),
          refused(sessionId, { ...refusedMove(move), certain: true, reason }),
        );
      },

      refuseUnnamed(reason, openSessionId) {
        const { removing, moving, edits } = get();
        // What an earlier connection left open waits for its session's next report.
        const deletions = Object.entries(removing).filter(([, removal]) => !removal.lost);
        const asked = [
          ...deletions.map(([id, { sessionId, label }]) => ({
            sessionId,
            change: { id, label, what: "deleted" as const },
          })),
          ...Object.entries(moving).flatMap(([sessionId, moves]) =>
            moves
              .filter((move) => !move.lost)
              .map((move) => ({ sessionId, change: refusedMove(move) })),
          ),
        ];
        // An edit asks again by itself (`limited`), but it can be what was refused.
        const certain = asked.length + Object.values(edits).filter(editWaits).length === 1;
        doubted = { ...doubted, ...Object.fromEntries(deletions) };
        set({
          removing: Object.fromEntries(
            Object.entries(removing).filter(([, removal]) => removal.lost),
          ),
        });
        for (const [sessionId, moves] of Object.entries(moving)) {
          const given = moves.filter((move) => !move.lost);
          if (!given.length) continue;
          doubtedMoves[sessionId] = given;
          putMoves(
            sessionId,
            moves.filter((move) => move.lost),
          );
        }
        const sessions = [...new Set(asked.map(({ sessionId }) => sessionId))];
        for (const sessionId of sessions.sort(
          (a, b) => Number(a === openSessionId) - Number(b === openSessionId),
        ))
          set(
            refused(
              sessionId,
              ...asked
                .filter((entry) => entry.sessionId === sessionId)
                .map(({ change }) => ({ ...change, certain, reason })),
            ),
          );
      },

      dismissNotice(sessionId) {
        const { notices } = get();
        if (notices[sessionId]) set({ notices: without(notices, sessionId) });
      },

      beginEdit(sessionId, id, label) {
        const { deletable, removing, pending, edits, notices } = get();
        const entry = pending[sessionId]?.find((e) => e.id === id && e.confirmed);
        const open = edits[sessionId];
        if (!deletable || !entry?.editable || removing[id] || (open && editDirty(open)))
          return null;
        const edit = openEdit(entry, label);
        putEdit(sessionId, edit, { notices: without(notices, sessionId) });
        return edit;
      },

      editDraft(sessionId, text) {
        const edit = get().edits[sessionId];
        if (edit?.state !== "editing") return;
        const { problem: _answered, ...rest } = edit;
        putEdit(sessionId, { ...rest, draft: text });
      },

      savingEdit(sessionId) {
        const edit = get().edits[sessionId];
        if (!edit || edit.state !== "editing" || edit.left) return;
        // The host answers in order: once it has answered the save, no text is due.
        const { problem: _answered, asking: _before, ...rest } = edit;
        putEdit(sessionId, { ...rest, state: "saving", sent: edit.draft });
      },

      editProblem(sessionId, problem) {
        const edit = get().edits[sessionId];
        if (!edit || edit.left) return;
        putEdit(
          sessionId,
          { ...edit, state: "editing", problem },
          { announcement: announce(sessionId, problem) },
        );
      },

      editAsked(sessionId) {
        const edit = get().edits[sessionId];
        if (!edit) return;
        const again = edit.lost || edit.state === "saving";
        putEdit(sessionId, { ...edit, asking: true, ...(again ? { lost: "asked" } : {}) });
      },

      editText(frame) {
        const asked = get().edits[frame.sessionId];
        if (!asked || asked.editId !== frame.editId || asked.left) return;
        const { asking: _answered, ...edit } = asked;
        const next = editTextArrived(edit, frame);
        if (next === edit) {
          putEdit(frame.sessionId, edit);
          return;
        }
        const said = next?.changed
          ? "Its text was changed somewhere else in the meantime."
          : next?.problem;
        putEdit(
          frame.sessionId,
          next,
          said ? { announcement: announce(frame.sessionId, said) } : {},
        );
      },

      refuseEdit({ sessionId, editId, code, message }) {
        const edit = get().edits[sessionId];
        if (!edit || edit.editId !== editId || edit.left) return;
        if (code === "empty" || code === "too_long" || code === "queue_full") {
          get().editProblem(sessionId, message);
          return;
        }
        // The new text is on its way; what is typed stays (`editText`).
        if (code === "changed") {
          putEdit(sessionId, { ...edit, state: edit.state === "opening" ? "opening" : "editing" });
          return;
        }
        if (editDirty(edit)) {
          const next = leftBehind(edit, message);
          putEdit(sessionId, next, {
            announcement: announce(sessionId, `“${edit.label}”: ${next.left}`),
          });
        } else
          putEdit(
            sessionId,
            null,
            refused(sessionId, {
              id: edit.id,
              label: edit.label,
              what: "changed",
              certain: true,
              reason: message,
            }),
          );
      },

      endEdit(sessionId) {
        if (get().edits[sessionId]) putEdit(sessionId, null);
      },

      reconnect(supported, principalKey, deletable = false) {
        if (!supported || (principalSeen && principalKey !== principal)) get().reset();
        principal = principalKey;
        principalSeen = true;
        refreshing = new Set(Object.keys(get().pending));
        // Their answers went with the connection they were asked on.
        doubted = {};
        doubtedMoves = {};
        set((state) => ({
          deletable,
          removing: Object.fromEntries(
            Object.entries(state.removing).map(([id, entry]) => [id, { ...entry, lost: true }]),
          ),
          moving: Object.fromEntries(
            Object.entries(state.moving).map(([id, asked]) => [
              id,
              asked.map((move) => ({ ...move, lost: true })),
            ]),
          ),
          edits: Object.fromEntries(
            Object.entries(state.edits).map(([id, edit]) => [
              id,
              edit.state === "editing"
                ? { ...edit, asking: undefined }
                : { ...edit, lost: "ask" as const },
            ]),
          ),
        }));
      },

      retire(sessionId) {
        const state = get();
        releaseAccepted(state, sessionId);
        refreshing.delete(sessionId);
        doubtedMoves = without(doubtedMoves, sessionId);
        const others = (entries: Record<string, Removal>) =>
          Object.fromEntries(
            Object.entries(entries).filter(([, entry]) => entry.sessionId !== sessionId),
          );
        doubted = others(doubted);
        set({
          reported: without(state.reported, sessionId),
          local: without(state.local, sessionId),
          pending: without(state.pending, sessionId),
          moving: without(state.moving, sessionId),
          notices: without(state.notices, sessionId),
          edits: without(state.edits, sessionId),
          waiting: without(state.waiting, sessionId),
          removing: others(state.removing),
          announcement: state.announcement?.sessionId === sessionId ? null : state.announcement,
        });
      },
      reset() {
        refreshing.clear();
        doubted = {};
        doubtedMoves = {};
        // An entry the host had reported was accepted, so its previews are the
        // entry's alone. One it never reported is still the composer's draft.
        const state = get();
        for (const sessionId of Object.keys(state.local)) releaseAccepted(state, sessionId);
        set({
          reported: {},
          local: {},
          pending: {},
          announcement: null,
          removing: {},
          moving: {},
          notices: {},
          edits: {},
          waiting: {},
        });
      },
    };
  });
}
