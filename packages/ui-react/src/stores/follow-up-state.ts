import { createStore } from "zustand/vanilla";
import { FOLLOW_UP_WITHDRAWN_REASON } from "@schlessera/brain-ui-sdk/protocol";
import type {
  MessageSource,
  QueuedFollowUpView,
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
  source?: MessageSource;
  queuedAt: number;
  /** The host's few-word label (#1004), once its label model wrote one. */
  label?: string;
  /** The host has reported it: it is persisted for as long as the host runs. */
  confirmed: boolean;
}

/** What this client sent, kept to draw its message exactly when it starts. */
interface LocalFollowUp {
  requestId: string;
  text: string;
  source: MessageSource;
  attachments?: MessageAttachment[];
  files?: SharedFileMeta[];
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
  /** Shared files the host counted; their metadata comes from the sender or history. */
  fileCount?: number;
  /** `text` is the host's shortened report of a longer message; history has it whole. */
  textTruncated?: boolean;
  thinkingLevel?: ThinkingLevel;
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
  /** The host's last report per session, in send order. */
  reported: Record<string, QueuedFollowUpView[]>;
  /** Sent by this client and not yet reported, per session, in send order. */
  local: Record<string, LocalFollowUp[]>;
  /** Merged and ordered for display: reported first, then local. */
  pending: Record<string, PendingFollowUp[]>;
  announcement: FollowUpAnnouncement | null;
  /** This host lets the client delete a follow-up it still holds (#6568). */
  deletable: boolean;
  /** Deletions in flight, by follow-up id. */
  removing: Record<string, Removal>;
  /** Why the last deletion was refused, until the reader dismisses it or moves on. */
  notice: { sessionId: string; id: string; text: string } | null;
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
  /** A refusal that names no follow-up may be any deletion in flight: none of them happened. */
  refuseRemovals(reason: string): void;
  dismissNotice(): void;
  /** Retain pills until the new connection reports each authoritative queue. */
  reconnect(supported: boolean, principalKey?: string, deletable?: boolean): void;
  /** Discard a principal's queues and release accepted previews. */
  reset(): void;
}

function merge(
  reported: QueuedFollowUpView[] = [],
  local: LocalFollowUp[] = [],
): PendingFollowUp[] {
  const known = new Set(reported.map((entry) => entry.requestId).filter(Boolean));
  // The host may report only the head of a long text; this client still has
  // the whole of what it sent.
  const sent = new Map(local.map((entry) => [entry.requestId, entry.text]));
  return [
    ...reported.map((entry) => {
      const whole = entry.requestId ? sent.get(entry.requestId) : undefined;
      if (whole === undefined) return { ...entry, confirmed: true };
      const { textTruncated: _shortened, ...rest } = entry;
      return { ...rest, text: whole, confirmed: true };
    }),
    ...local
      .filter((entry) => !known.has(entry.requestId))
      .map((entry) => ({
        id: `local:${entry.requestId}`,
        requestId: entry.requestId,
        text: entry.text,
        ...(entry.attachments?.length ? { attachmentCount: entry.attachments.length } : {}),
        ...(entry.files?.length ? { fileCount: entry.files.length } : {}),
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
        pending: withSession(state.pending, sessionId, merge(reported, local)),
        ...(announcement ? { announcement } : {}),
      });
    };

    /** The words of a refused deletion, shown until dismissed and announced once. */
    const refused = (id: string, removal: Removal, reason: string) => {
      const text = `“${removal.label}” was not deleted. ${reason}`;
      return {
        notice: { sessionId: removal.sessionId, id, text },
        announcement: announce(removal.sessionId, text),
      };
    };

    /**
     * What a report says about the deletions in flight. One that left without
     * running is gone, whoever took it. One the agent received stays in flight
     * until the host's refusal says so. One whose connection closed is judged
     * by the first report after it: still listed means it was not deleted.
     */
    const settleRemovals = (frame: ServerSessionQueue) => {
      const { removing, notice } = get();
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
      if (notice && gone.has(notice.id)) set({ notice: null });
      for (const [id] of lost)
        if (listed.has(id))
          get().refuseRemoval(id, "The connection closed before the host answered.");
    };

    return {
      reported: {},
      local: {},
      pending: {},
      announcement: null,
      deletable: false,
      removing: {},
      notice: null,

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
        set({ notice: null });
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
        const local = before.filter(
          (entry) => !leftIds.has(entry.requestId) && !disappeared.includes(entry),
        );
        const droppedIds = new Set(
          (frame.dropped ?? []).map((entry) => entry.requestId).filter(Boolean),
        );
        releasePreviews(before.filter((entry) => droppedIds.has(entry.requestId)));
        const mine = frame.started?.requestId
          ? before.find((entry) => entry.requestId === frame.started!.requestId)
          : undefined;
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
              : undefined;
        write(sessionId, frame.followUps, local, announcement);
        settleRemovals(frame);
        if (!frame.started) return null;
        const started = frame.started;
        return {
          sessionId,
          turnId: started.turnId,
          ...(started.requestId ? { requestId: started.requestId } : {}),
          text: mine?.text ?? started.text,
          ...(started.source ? { source: started.source } : mine ? { source: mine.source } : {}),
          ...(mine?.attachments?.length ? { attachments: mine.attachments } : {}),
          ...(started.attachmentCount ? { attachmentCount: started.attachmentCount } : {}),
          ...(started.fileCount ? { fileCount: started.fileCount } : {}),
          ...(!mine && started.textTruncated ? { textTruncated: true } : {}),
          ...(mine?.files?.length ? { files: mine.files } : {}),
          ...(mine?.thinkingLevel !== undefined ? { thinkingLevel: mine.thinkingLevel } : {}),
        };
      },

      takeLocal(requestId) {
        const state = get();
        for (const [sessionId, entries] of Object.entries(state.local)) {
          const mine = entries.find((entry) => entry.requestId === requestId);
          if (!mine) continue;
          write(
            sessionId,
            state.reported[sessionId] ?? [],
            entries.filter((entry) => entry !== mine),
            announce(sessionId, "Follow-up sent to the agent"),
          );
          return {
            sessionId,
            requestId,
            text: mine.text,
            source: mine.source,
            ...(mine.attachments?.length ? { attachments: mine.attachments } : {}),
            ...(mine.files?.length ? { files: mine.files } : {}),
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
        const { deletable, removing, pending } = get();
        const held = pending[sessionId]?.some((entry) => entry.id === id && entry.confirmed);
        if (!deletable || !held || removing[id]) return false;
        delete doubted[id];
        set({ removing: { ...removing, [id]: { sessionId, label } }, notice: null });
        return true;
      },

      refuseRemoval(id, reason) {
        const { [id]: asked, ...removing } = get().removing;
        const removal = asked ?? doubted[id];
        delete doubted[id];
        if (removal) set({ removing, ...refused(id, removal, reason) });
      },

      refuseRemovals(reason) {
        const { removing } = get();
        for (const id of Object.keys(removing)) get().refuseRemoval(id, reason);
        doubted = { ...doubted, ...removing };
      },

      dismissNotice() {
        set({ notice: null });
      },

      reconnect(supported, principalKey, deletable = false) {
        if (!supported || (principalSeen && principalKey !== principal)) get().reset();
        principal = principalKey;
        principalSeen = true;
        refreshing = new Set(Object.keys(get().pending));
        // Their answers went with the connection they were asked on.
        doubted = {};
        set((state) => ({
          deletable,
          removing: Object.fromEntries(
            Object.entries(state.removing).map(([id, entry]) => [id, { ...entry, lost: true }]),
          ),
        }));
      },

      reset() {
        refreshing.clear();
        doubted = {};
        // An entry the host had reported was accepted, so its previews are the
        // entry's alone. One it never reported is still the composer's draft.
        const state = get();
        for (const [sessionId, entries] of Object.entries(state.local)) {
          const accepted = new Set(
            (state.reported[sessionId] ?? []).map((entry) => entry.requestId),
          );
          releasePreviews(
            entries.filter((entry) => entry.accepted || accepted.has(entry.requestId)),
          );
        }
        set({
          reported: {},
          local: {},
          pending: {},
          announcement: null,
          removing: {},
          notice: null,
        });
      },
    };
  });
}
