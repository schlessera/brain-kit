import type {
  ClientMessage,
  ServerFollowUpRefused,
  ServerFollowUpText,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { editDirty } from "../stores/follow-up-edit.js";

/** While the reader types, the host is told at most this often that the edit goes on. */
const EDIT_RENEW_MS = 15_000;

const OFFLINE = "The app is not connected.";
const RATE_LIMITED = "Too many requests at once. Try again.";

/**
 * Editing a pending follow-up (#6571): what goes out for an open edit, and
 * when. The host holds the follow-up for a limited time after each sign of
 * typing; nothing else keeps an edit up, so one that was forgotten lets the
 * queue go on. What is typed is the store's (`FollowUpEdit`).
 */
export function createFollowUpEdits(
  root: Pick<BrainUiServices, "stores">,
  send: (message: ClientMessage) => boolean,
) {
  /** When each open edit last told the host it goes on, by edit id, and the word still owed. */
  const holds = new Map<
    string,
    { at: number; timer?: ReturnType<typeof setTimeout>; owed?: boolean }
  >();
  const store = () => root.stores.followUp.getState();

  function forget(editId: string): void {
    clearTimeout(holds.get(editId)?.timer);
    holds.delete(editId);
  }

  /** Let go of every edit that has ended. */
  function prune(): void {
    const open = new Set(
      Object.values(store().edits)
        .filter((edit) => !edit.left)
        .map((edit) => edit.editId),
    );
    for (const editId of [...holds.keys()]) if (!open.has(editId)) forget(editId);
  }

  /** Hold the follow-up. Without a version the host answers with its whole text. */
  function hold(sessionId: string, how: "ask" | "renew"): boolean {
    const edit = store().edits[sessionId];
    if (!edit || edit.left) return false;
    clearTimeout(holds.get(edit.editId)?.timer);
    const sent = send({
      type: "follow_up_hold",
      sessionId,
      followUpId: edit.id,
      editId: edit.editId,
      ...(how === "renew" ? { textVersion: edit.version } : {}),
    });
    holds.set(edit.editId, { at: Date.now(), ...(sent ? {} : { owed: true }) });
    return sent;
  }

  /** Open an editor on a follow-up. `label` is what the reader sees it called. */
  function begin(sessionId: string, followUpId: string, label: string): void {
    const before = store().edits[sessionId];
    if (before && !editDirty(before)) cancel(sessionId);
    if (!store().beginEdit(sessionId, followUpId, label)) return;
    if (hold(sessionId, "ask")) return;
    // It would be edited without the host knowing: better said now than at Save.
    store().refuseEdit({
      sessionId,
      editId: store().edits[sessionId]!.editId,
      code: "not_pending",
      message: OFFLINE,
    });
  }

  function type(sessionId: string, text: string): void {
    store().editDraft(sessionId, text);
    const edit = store().edits[sessionId];
    const last = edit && holds.get(edit.editId);
    if (!last || last.timer || edit.left) return;
    const wait = last.at + EDIT_RENEW_MS - Date.now();
    if (wait <= 0) hold(sessionId, "renew");
    else last.timer = setTimeout(() => hold(sessionId, "renew"), wait);
  }

  function save(sessionId: string): void {
    const edit = store().edits[sessionId];
    if (!edit || edit.left || edit.state !== "editing") return;
    if (!editDirty(edit)) {
      cancel(sessionId);
      return;
    }
    clearTimeout(holds.get(edit.editId)?.timer);
    store().savingEdit(sessionId);
    const sent = send({
      type: "follow_up_replace",
      sessionId,
      followUpId: edit.id,
      editId: edit.editId,
      textVersion: edit.version,
      text: edit.draft,
    });
    if (!sent) store().editProblem(sessionId, OFFLINE);
  }

  /** Give the edit up. A host that cannot be told lets the hold run out. */
  function cancel(sessionId: string): void {
    const edit = store().edits[sessionId];
    if (!edit) return;
    forget(edit.editId);
    if (!edit.left)
      send({ type: "follow_up_release", sessionId, followUpId: edit.id, editId: edit.editId });
    store().endEdit(sessionId);
  }

  function textArrived(frame: ServerFollowUpText): void {
    store().editText(frame);
    prune();
    // Asking for it took a hold. An edit that is over, given up here or saved
    // before its answer was lost, needs none.
    const { sessionId, followUpId, editId } = frame;
    if (store().edits[sessionId]?.editId !== editId)
      send({ type: "follow_up_release", sessionId, followUpId, editId });
  }

  function refused(frame: ServerFollowUpRefused): void {
    store().refuseEdit(frame);
    if (frame.code === "changed" && store().edits[frame.sessionId]?.editId === frame.editId)
      hold(frame.sessionId, "ask");
    prune();
  }

  /** A refusal that names nothing may have been any edit's request in flight. */
  function limited(): void {
    for (const [sessionId, edit] of Object.entries(store().edits)) {
      if (edit.state !== "editing") store().editProblem(sessionId, RATE_LIMITED);
      const last = holds.get(edit.editId);
      if (last && !last.timer && store().edits[sessionId]?.state === "editing")
        last.timer = setTimeout(() => hold(sessionId, "renew"), EDIT_RENEW_MS);
    }
    prune();
  }

  /** After a queue report: ask again what a closed connection left open, and let go of edits that ended. */
  function reported(sessionId: string): void {
    const edit = store().edits[sessionId];
    if (edit && !edit.left) {
      if (edit.lost === "ask") {
        if (hold(sessionId, "ask")) store().editAsked(sessionId);
      } else if (holds.get(edit.editId)?.owed) hold(sessionId, "renew");
    }
    prune();
  }

  function dispose(): void {
    for (const editId of [...holds.keys()]) forget(editId);
  }

  return { begin, type, save, cancel, textArrived, refused, limited, reported, dispose };
}

export type FollowUpEdits = ReturnType<typeof createFollowUpEdits>;
