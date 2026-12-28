import { FOLLOW_UP_WITHDRAWN_REASON } from "@schlessera/brain-ui-sdk/protocol";
import type {
  QueuedFollowUpView,
  ServerFollowUpText,
  ServerSessionQueue,
} from "@schlessera/brain-ui-sdk/protocol";

/**
 * An open edit of a pending follow-up (#6571). The host holds the follow-up
 * while it is open; what is typed lives here until the host has saved it, so
 * closing the list, a lost connection or the follow-up's own start loses none
 * of it.
 */
export interface FollowUpEdit {
  /** Names this edit to the host in every frame about it. */
  editId: string;
  /** The follow-up. */
  id: string;
  /** What the reader called it, for the words of a refusal. */
  label: string;
  /** The text the draft started from, and its version on the host. */
  base: string;
  version: number;
  draft: string;
  /** `opening` until the host sends the whole text, `saving` until it answers. */
  state: "opening" | "editing" | "saving";
  /** Its text was asked for on this connection, which also holds it, and has not come yet. */
  asking?: true;
  /** It carries images or files, so it may be saved without words. */
  carries: boolean;
  /** What was last asked to be saved. The host can still answer it after it was given up on. */
  sent?: string;
  /** Why the last save did not happen. */
  problem?: string;
  /** `base` was written somewhere else after this edit began. */
  changed?: boolean;
  /** Its follow-up has left the queue; the draft is all that is left. Says what happened. */
  left?: string;
  /** What it last asked for may never have reached the host, which is to be asked about it, or was. */
  lost?: "ask" | "asked";
}

/** There is something in it that is saved nowhere. */
export const editDirty = (edit: FollowUpEdit): boolean => edit.draft !== edit.base;

/** The host has yet to answer something about it that was asked on this connection. */
export const editWaits = (edit: FollowUpEdit): boolean =>
  edit.lost !== "ask" && (edit.asking === true || edit.state === "saving");

/** The composer's own rule: a message has words, or carries something. */
export const editSendable = (edit: FollowUpEdit): boolean =>
  edit.draft.trim() !== "" || edit.carries;

export function openEdit(
  entry: QueuedFollowUpView,
  label: string,
  editId: string = crypto.randomUUID(),
): FollowUpEdit {
  // The host may have reported only the head of a long text. That is never edited.
  const whole = !entry.textTruncated;
  return {
    editId,
    id: entry.id,
    label,
    base: whole ? entry.text : "",
    version: entry.textVersion ?? 0,
    draft: whole ? entry.text : "",
    state: whole ? "editing" : "opening",
    carries: Boolean(entry.attachmentCount || entry.fileCount),
  };
}

/**
 * The host sent the whole text. Null when it shows that a save whose answer
 * was lost did happen: the edit is done. A save nobody asked about is only
 * answered by its own answer: this text was sent before the host had read it.
 */
export function editTextArrived(
  edit: FollowUpEdit,
  frame: ServerFollowUpText,
): FollowUpEdit | null {
  const { text, textVersion: version } = frame;
  const { lost: _asked, problem: _old, ...rest } = edit;
  if (edit.state === "opening")
    return { ...rest, state: "editing", base: text, draft: text, version };
  const newer = version !== edit.version;
  if (edit.state === "saving") {
    if (edit.lost !== "asked") return edit;
    if (newer && text === edit.sent) return null;
    if (!newer)
      return {
        ...rest,
        state: "editing",
        problem: "Your change did not reach the host. Save it again.",
      };
  }
  if (!newer) return edit;
  return {
    ...rest,
    state: "editing",
    base: text,
    version,
    ...(editDirty(edit) ? { changed: true } : { draft: text }),
  };
}

/**
 * What a queue report means for the open edit: `saved` when it answers its
 * save, null when the edit is over with nothing to keep.
 */
export function editReported(
  edit: FollowUpEdit,
  frame: ServerSessionQueue,
  deletedHere: boolean,
): FollowUpEdit | null {
  const entry = frame.followUps.find((f) => f.id === edit.id);
  if (frame.edited?.editId === edit.editId && edit.sent !== undefined) {
    if (edit.state === "saving" || edit.draft === edit.sent) return null;
    // The save was taken for lost, and the reader typed on.
    const { problem: _old, changed: _known, ...rest } = edit;
    return { ...rest, base: edit.sent, version: entry?.textVersion ?? edit.version + 1 };
  }
  if (entry || edit.left) return edit;
  // A deletion asked for here may have come too late: the agent has the old text then.
  const started = frame.started?.id === edit.id;
  if (!editDirty(edit) || (deletedHere && !started)) return null;
  const dropped = frame.dropped?.find((f) => f.id === edit.id);
  return leftBehind(
    edit,
    started
      ? "Its turn has already started."
      : dropped?.reason === FOLLOW_UP_WITHDRAWN_REASON
        ? "The follow-up was deleted somewhere else."
        : "The follow-up is no longer pending.",
  );
}

/** The follow-up is gone and its unsaved text is not: only the words are kept. */
export function leftBehind(edit: FollowUpEdit, reason: string): FollowUpEdit {
  const { problem: _old, changed: _known, asking: _over, lost, ...rest } = edit;
  // A save whose answer was lost may have been made.
  const unknown = edit.state === "saving" && lost !== undefined;
  return {
    ...rest,
    state: "editing",
    left: `${unknown ? "Your change may not have been saved." : "Your change was not saved."} ${reason}`,
  };
}
