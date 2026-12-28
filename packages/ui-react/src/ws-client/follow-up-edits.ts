import type {
  ClientMessage,
  ServerFollowUpRefused,
  ServerFollowUpText,
} from "@schlessera/brain-ui-sdk/protocol";
import { MAX_PROMPT_CHARS } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
import { editDirty } from "../stores/follow-up-edit.js";

/** While the reader types, the host is told at most this often that the edit goes on. */
const EDIT_RENEW_MS = 15_000;
/** The socket's frame budget has refilled by then. */
const LIMITED_MS = 1_000;

const OFFLINE = "The app is not connected.";
const TOO_LONG = `A message can have at most ${MAX_PROMPT_CHARS.toLocaleString("en-US")} characters.`;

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
  /** What each open edit last told the host, by edit id, and what it still has to. */
  interface Hold {
    /** When it last said that it goes on. */
    at: number;
    /** It could not be said: there was no connection. */
    owed?: boolean;
    /** It asked for the whole text, which has not come yet. */
    asking?: boolean;
    /** The reader has typed since, which `timer` will say. */
    typed?: boolean;
    /** When the reader last typed. */
    typedAt?: number;
    timer?: ReturnType<typeof setTimeout>;
  }
  const holds = new Map<string, Hold>();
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
    const last = holds.get(edit.editId);
    clearTimeout(last?.timer);
    const sent = send({
      type: "follow_up_hold",
      sessionId,
      followUpId: edit.id,
      editId: edit.editId,
      ...(how === "renew" ? { textVersion: edit.version } : {}),
    });
    holds.set(edit.editId, {
      at: Date.now(),
      typedAt: last?.typedAt,
      ...(sent ? {} : { owed: true }),
      ...(how === "ask" ? { asking: true } : {}),
    });
    if (sent && how === "ask") store().editAsked(sessionId);
    return sent;
  }

  /**
   * Say what is still to be said about an edit by then: nothing, if nobody typed
   * or waits. What it last asked for may have been `refused`: it is asked again.
   */
  function later(sessionId: string, last: Hold, ms: number, refused = false): void {
    clearTimeout(last.timer);
    last.timer = setTimeout(() => {
      last.timer = undefined;
      // Asking for the text says that the edit goes on, too.
      if (store().edits[sessionId]?.state === "saving" || (refused && last.asking))
        hold(sessionId, "ask");
      else if (last.typed) hold(sessionId, "renew");
    }, ms);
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
    if (last) last.typedAt = Date.now();
    if (!last || last.typed || edit.left || edit.state !== "editing") return;
    const wait = last.at + EDIT_RENEW_MS - Date.now();
    last.typed = true;
    if (wait <= 0) hold(sessionId, "renew");
    else if (!last.timer) later(sessionId, last, wait);
  }

  function save(sessionId: string): void {
    const edit = store().edits[sessionId];
    if (!edit || edit.left || edit.state !== "editing") return;
    if (!editDirty(edit)) {
      cancel(sessionId);
      return;
    }
    // The host refuses it too, but one too long for a frame is never read as a save.
    if (edit.draft.length > MAX_PROMPT_CHARS) {
      store().editProblem(sessionId, TOO_LONG);
      return;
    }
    // It goes out instead of what was still to be said. Typing after it counts anew.
    const last = holds.get(edit.editId);
    clearTimeout(last?.timer);
    if (last) holds.set(edit.editId, { at: last.at });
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
    const last = holds.get(frame.editId);
    if (last) last.asking = false;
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

  /**
   * A refusal that names nothing may have been any edit's frame in flight. What
   * waits for an answer asks again: a save is not offered again before, or the
   * answer to the first would end the second. What was typed lately is said
   * again. Its renewal goes out up to one interval after it.
   */
  function limited(): void {
    for (const [sessionId, edit] of Object.entries(store().edits)) {
      const last = holds.get(edit.editId);
      if (!last || edit.left) continue;
      if (last.typedAt && Date.now() - last.typedAt < 2 * EDIT_RENEW_MS) last.typed = true;
      later(sessionId, last, LIMITED_MS, true);
    }
  }

  /** After a queue report: ask again what a closed connection left open, and let go of edits that ended. */
  function reported(sessionId: string): void {
    const edit = store().edits[sessionId];
    if (edit && !edit.left) {
      if (edit.lost === "ask") hold(sessionId, "ask");
      else if (holds.get(edit.editId)?.owed) hold(sessionId, "renew");
    }
    prune();
  }

  function dispose(): void {
    for (const editId of [...holds.keys()]) forget(editId);
  }

  return { begin, type, save, cancel, textArrived, refused, limited, reported, dispose };
}

export type FollowUpEdits = ReturnType<typeof createFollowUpEdits>;
