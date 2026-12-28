import { memo, useMemo, useRef } from "react";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { useStore } from "zustand";
import { useBrainUiRoot } from "../../root-context.js";
import {
  ComposerRow,
  InlineToast,
  PendingFollowUps,
  SessionStrip,
  followUpLabel,
  photoCount,
  type PendingFollowUp,
  type PendingFollowUpEdit,
  type PendingFollowUpPlace,
  type WorkingSession,
} from "@schlessera/brain-ui-kit";
import { useChatStore } from "../../stores/chat-store.js";
import {
  useFollowUpStore,
  type PendingFollowUp as StoredFollowUp,
} from "../../stores/follow-up-store.js";
import { editDirty, editSendable, type FollowUpEdit } from "../../stores/follow-up-edit.js";
import { noticeText } from "../../stores/follow-up-notice.js";
import { ownImageCount } from "../../lib/photo-set.js";
import { useSoftKeyboard } from "../../hooks/use-soft-keyboard.js";
import { useNow } from "../../hooks/use-now.js";
import { useWorkingSessions } from "../../hooks/use-working-sessions.js";

const NONE: readonly StoredFollowUp[] = [];

/** How often the pills' ages (`running · 2m`) are redrawn. Nothing is announced by it. */
const AGE_TICK_MS = 30_000;

/** What a message with no words carries, so its pill and popover still say something. */
function carried(f: StoredFollowUp): string {
  const sets = (f.attachmentFiles ?? []).flatMap((file) => file.photoSet ?? []);
  const images = ownImageCount(f);
  const files = (f.fileCount ?? 0) - sets.length;
  const parts = [
    ...sets.map((set) => photoCount(set.count)),
    images ? `${images} ${images === 1 ? "image" : "images"}` : "",
    files ? `${files} ${files === 1 ? "file" : "files"}` : "",
  ].filter(Boolean);
  return parts.join(", ");
}

/**
 * The kit's view of one stored follow-up. The host's few-word label (#1004)
 * is passed through when it has one; without it the kit prints the start of
 * the text.
 */
export function pendingView(f: StoredFollowUp): PendingFollowUp {
  return {
    id: f.id,
    text: f.text.trim() ? f.text : carried(f) || f.text,
    ...(f.label?.trim() ? { label: f.label } : {}),
    // The host cannot be asked about one it has not reported.
    ...(f.confirmed ? {} : { busy: "sending" as const }),
    ...(f.editable ? { editable: true } : {}),
  };
}

/** The kit's view of an open edit (#6571). */
function editView(edit: FollowUpEdit): PendingFollowUpEdit {
  return {
    id: edit.id,
    draft: edit.draft,
    ...(edit.state === "editing" ? {} : { busy: edit.state }),
    dirty: editDirty(edit),
    empty: !editSendable(edit),
    ...(edit.problem ? { problem: edit.problem } : {}),
    ...(edit.changed ? { changedTo: edit.base } : {}),
    ...(edit.left ? { left: edit.left } : {}),
  };
}

/**
 * The shared row between the transcript and the composer (D52 §3).
 *
 * The left half is working sessions (#950): the root's trackers (#948) in
 * D52 §4's order, as the kit's `SessionStrip`. Activating one opens its
 * session through `onOpenTracker`, which reattaches it and moves focus as
 * §4 rules. At ≥1280 (`wide`) the trackers live in the Sessions pane, so
 * the left half is empty and keeps its column.
 *
 * The right half is the open session's follow-ups that the agent has not
 * received yet (#1002). Where the host allows it, each can be deleted from
 * the list a pill opens (#6568), its text edited there (#6571), and moved to
 * run earlier or later (#6569). A refusal that arrives after that list closed
 * is said above the row instead.
 *
 * With the soft keyboard up each half collapses to one summary, and once the
 * composer passes three lines the row hides first (R4), so the transcript
 * keeps its height; the summaries return as the composer shrinks.
 */
export const ChatComposerRow = memo(function ChatComposerRow({
  wide = false,
  onOpenTracker,
}: {
  wide?: boolean;
  onOpenTracker?: (sessionId: string) => void;
}) {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const pending = useFollowUpStore((s) => (sessionId ? s.pending[sessionId] : undefined)) ?? NONE;
  const announcement = useFollowUpStore((s) => s.announcement);
  const keyboard = useSoftKeyboard();
  const root = useBrainUiRoot();
  const voiceActive = useStore(root.connection.conversation.state, (s) => s.active);
  const voiceReview = useStore(root.connection.conversation.state, (s) => !!s.text);
  const shortScreen = useMediaQuery("(max-height: 580px)");
  const tracked = useWorkingSessions();
  const hidden = keyboard.open && keyboard.composerLines > 3;
  const collapseVoiceRow = voiceActive && voiceReview && shortScreen;
  const deletable = useFollowUpStore((s) => s.deletable);
  const removing = useFollowUpStore((s) => s.removing);
  const notice = useFollowUpStore((s) =>
    sessionId ? noticeText(s.notices[sessionId]) : undefined,
  );
  const edit = useFollowUpStore((s) => (sessionId ? s.edits[sessionId] : undefined));
  const waiting = useFollowUpStore((s) => (sessionId ? s.waiting[sessionId] : undefined));
  const followUps = useMemo(
    () =>
      hidden
        ? []
        : pending.map((f) => ({
            ...pendingView(f),
            ...(removing[f.id] ? { busy: "deleting" as const } : {}),
          })),
    [hidden, pending, removing],
  );
  const row = useRef<HTMLDivElement>(null);
  const dismissNotice = () => {
    if (sessionId) root.stores.followUp.getState().dismissNotice(sessionId);
  };
  const mine = announcement && announcement.sessionId === sessionId ? announcement : null;
  const working: WorkingSession[] = useMemo(
    () =>
      hidden || wide || !onOpenTracker
        ? []
        : tracked.shown.map((s) => ({ ...s, onOpen: () => onOpenTracker(s.id) })),
    [hidden, wide, tracked, onOpenTracker],
  );
  const now = useNow(working.length > 0 ? AGE_TICK_MS : 0);
  const clock = useNow(waiting ? 1_000 : 0);
  const edits = root.connection.followUpEdits;
  /** What a row is called, for the words of a refusal. */
  const labelOf = (id: string) => {
    const entry = followUps.find((f) => f.id === id);
    return entry && (entry.label ?? followUpLabel(entry.text));
  };
  return (
    <div
      ref={row}
      tabIndex={-1}
      className={
        collapseVoiceRow
          ? "px-4 outline-none md:px-6 [&_[data-session-strip]]:hidden! [&_[data-pending-follow-ups]]:hidden!"
          : "px-4 outline-none md:px-6"
      }
    >
      {notice && !hidden ? (
        <div className="mx-auto mb-3 max-w-[720px]" data-follow-up-notice="">
          <InlineToast
            text={notice}
            target=""
            effect=""
            tone="amber"
            icon="attention"
            undoLabel="Dismiss"
            onUndo={() => {
              dismissNotice();
              // Its control goes with the focus on it. The row takes it, so the
              // next Tab goes on from here and no soft keyboard opens.
              row.current?.focus();
            }}
            announce={false}
          />
        </div>
      ) : null}
      <ComposerRow
        left={
          <SessionStrip sessions={working} now={now} keyboardOpen={keyboard.open || voiceActive} />
        }
        right={
          <PendingFollowUps
            followUps={followUps}
            keyboardOpen={keyboard.open || voiceActive}
            announcement={mine?.text}
            announcementKey={mine?.seq}
            onDelete={
              deletable && sessionId
                ? (id) => {
                    const label = labelOf(id);
                    if (label) root.connection.withdrawFollowUp(sessionId, id, label);
                  }
                : undefined
            }
            {...(deletable && sessionId
              ? {
                  onMove: (id: string, to: PendingFollowUpPlace) => {
                    const label = labelOf(id);
                    if (label) root.connection.moveFollowUp(sessionId, id, to, label);
                  },
                  onEdit: (id: string) => {
                    const label = labelOf(id);
                    if (label) edits.begin(sessionId, id, label);
                  },
                  edit: edit && !hidden ? editView(edit) : undefined,
                  onEditChange: (text: string) => edits.type(sessionId, text),
                  onEditSave: () => edits.save(sessionId),
                  onEditCancel: () => edits.cancel(sessionId),
                  onEditMove: () => {
                    if (!edit) return;
                    root.stores.chat.getState().requestComposerInsert(edit.draft);
                    edits.cancel(sessionId);
                  },
                }
              : {})}
            waiting={
              // A clock that has just started to tick still shows the time it stopped at.
              waiting
                ? {
                    id: waiting.id,
                    seconds: (waiting.until - Math.max(clock, waiting.since)) / 1_000,
                  }
                : undefined
            }
            notice={notice}
            onNoticeDismiss={dismissNotice}
          />
        }
      />
    </div>
  );
});
