import {
  FOLLOW_UP_ACTIONS_CAPABILITY,
  FOLLOW_UP_WITHDRAWN_REASON,
  type FollowUpRefusalCode,
  type ServerFollowUpRefused,
} from "@schlessera/brain-ui-sdk/protocol";
import { MAX_PROMPT_CHARS } from "@schlessera/brain-ui-sdk/schemas";
import { QUEUE_MAX_BYTES } from "../limits.js";
import { acceptQueueEnd } from "../recovery.js";
import { mayActOnSession } from "../session-recovery.js";
import { followUpEditable, queuedBytes, queuedFollowUpBytes } from "../turns.js";
import type { ClientMessageHandler, HandlerContext } from "./context.js";

const REFUSALS: Record<FollowUpRefusalCode, string> = {
  started: "Its turn has already started.",
  not_pending: "This follow-up is no longer pending.",
  not_editable: "The text of this follow-up cannot be changed.",
  changed: "Its text was changed somewhere else in the meantime.",
  empty: "A message needs some text. Delete the follow-up if you no longer want it.",
  too_long: `A message can have at most ${MAX_PROMPT_CHARS.toLocaleString("en-US")} characters.`,
  queue_full: "This session's queue has no room for a text this long.",
  anchor_gone: "The follow-up it was to go before is no longer pending.",
  unavailable: "This server does not change follow-ups now.",
};

/** What every change to a pending follow-up names. */
interface Asked {
  sessionId: string;
  followUpId: string;
  editId?: string;
  moveId?: string;
}

/** Whether this connection is offered the changes: one that cannot read a refusal is not, and gets no answer. */
export const followUpsOffered = ({ connection }: HandlerContext): boolean =>
  connection.capabilities?.[FOLLOW_UP_ACTIONS_CAPABILITY] === true;

/** A chat outside the caller's account is answered as an unknown one is (#5931). */
const mayAct = ({ host, connection }: HandlerContext, sessionId: string): boolean =>
  mayActOnSession(host, sessionId, connection.authorization.principalId);

function refuse(
  { host, ws }: HandlerContext,
  { sessionId, followUpId, editId, moveId }: Asked,
  action: ServerFollowUpRefused["action"],
  code: FollowUpRefusalCode,
): void {
  host.sendMessage(ws, {
    type: "follow_up_refused",
    sessionId,
    followUpId,
    action,
    ...(editId ? { editId } : {}),
    ...(moveId ? { moveId } : {}),
    code,
    message: REFUSALS[code],
  });
}

/**
 * Delete one pending follow-up before the agent receives it (#6568). It leaves
 * the queue exactly as one a cancel drops: its lease settles the work and the
 * late answer it carries, and its bytes and references go with the entry.
 */
export const handleFollowUpWithdraw: ClientMessageHandler<"follow_up_withdraw"> = (ctx, msg) => {
  if (!followUpsOffered(ctx)) return;
  const { host } = ctx;
  const { sessionId, followUpId } = msg;
  const taken = mayAct(ctx, sessionId)
    ? host.coordinator.takeFollowUp(sessionId, followUpId)
    : { refused: "not_pending" as const };
  if ("refused" in taken) {
    refuse(ctx, { sessionId, followUpId }, "withdraw", taken.refused);
    return;
  }
  const { entry } = taken;
  entry.releaseAuthorization();
  host.coordinator.queueChanged(sessionId, {
    dropped: { entries: [entry], reason: FOLLOW_UP_WITHDRAWN_REASON },
  });
  acceptQueueEnd(host, sessionId, entry.revision);
};

/**
 * Run one pending follow-up at another place in the queue (#6569). The queue is
 * the run order, so nothing else about it changes: not an edit that holds it,
 * and not what runs now. An unmoved one is reported as well, since a client
 * that showed the move early waits for the answer.
 */
export const handleFollowUpMove: ClientMessageHandler<"follow_up_move"> = (ctx, msg) => {
  if (!followUpsOffered(ctx)) return;
  const { host } = ctx;
  const { sessionId } = msg;
  const moved = mayAct(ctx, sessionId)
    ? host.coordinator.moveFollowUp(sessionId, msg.followUpId, msg.to)
    : { refused: "not_pending" as const };
  if ("refused" in moved) {
    refuse(ctx, msg, "move", moved.refused);
    return;
  }
  const { entry, last, queue } = moved;
  host.coordinator.queueChanged(sessionId, { moved: { entry, moveId: msg.moveId } });
  if (queue.at(-1) !== last) acceptQueueEnd(host, sessionId, last.revision);
};

/** The follow-up an edit names, or a refusal sent and nothing. */
function editable(
  ctx: HandlerContext,
  msg: Asked & { textVersion?: number },
  action: "hold" | "replace",
) {
  const found = mayAct(ctx, msg.sessionId)
    ? ctx.host.coordinator.findFollowUp(msg.sessionId, msg.followUpId)
    : { refused: "not_pending" as const };
  const refused =
    "refused" in found
      ? found.refused
      : !followUpEditable(found.entry)
        ? "not_editable"
        : msg.textVersion !== undefined && msg.textVersion !== (found.entry.textVersion ?? 0)
          ? "changed"
          : undefined;
  if (refused) refuse(ctx, msg, action, refused);
  return refused || "refused" in found ? undefined : found;
}

/**
 * An open edit holds its follow-up (#6571): beginning one is answered with the
 * whole text, keeping one up only when it is refused.
 */
export const handleFollowUpHold: ClientMessageHandler<"follow_up_hold"> = (ctx, msg) => {
  if (!followUpsOffered(ctx)) return;
  const found = editable(ctx, msg, "hold");
  if (!found) return;
  const { sessionId, followUpId, editId } = msg;
  const { entry } = found;
  ctx.host.coordinator.holdFollowUp(sessionId, entry, editId);
  if (msg.textVersion !== undefined) return;
  ctx.host.sendMessage(ctx.ws, {
    type: "follow_up_text",
    sessionId,
    followUpId,
    editId,
    text: entry.text,
    textVersion: entry.textVersion ?? 0,
  });
};

/** An edit was given up (#6571). One that is unknown, or whose follow-up has left, holds nothing. */
export const handleFollowUpRelease: ClientMessageHandler<"follow_up_release"> = (ctx, msg) => {
  if (!followUpsOffered(ctx) || !mayAct(ctx, msg.sessionId)) return;
  const { coordinator } = ctx.host;
  const found = coordinator.findFollowUp(msg.sessionId, msg.followUpId);
  if ("entry" in found) coordinator.releaseFollowUp(msg.sessionId, found.entry, msg.editId);
};

/**
 * Save an edit (#6571). The slot takes its next entry in one synchronous step,
 * and so does this: the turn runs with the new text, or it had started and the
 * save is refused. Everything else about the entry stays: its place, its files,
 * when it was sent and what it may do.
 */
export const handleFollowUpReplace: ClientMessageHandler<"follow_up_replace"> = (ctx, msg) => {
  if (!followUpsOffered(ctx)) return;
  const found = editable(ctx, msg, "replace");
  if (!found) return;
  const { host } = ctx;
  const { slot, entry } = found;
  const { sessionId, editId, text } = msg;
  const carries = [entry.attachments, entry.files, entry.attachmentFiles].some((l) => l?.length);
  const size =
    queuedBytes(slot) - queuedFollowUpBytes(entry) + queuedFollowUpBytes({ ...entry, text });
  const code =
    !text.trim() && !carries
      ? "empty"
      : text.length > MAX_PROMPT_CHARS
        ? "too_long"
        : size > QUEUE_MAX_BYTES
          ? "queue_full"
          : undefined;
  if (code) {
    refuse(ctx, msg, "replace", code);
    return;
  }
  entry.text = text;
  entry.textVersion = (entry.textVersion ?? 0) + 1;
  entry.label = undefined;
  entry.edits?.delete(editId);
  host.labels?.followUpQueued(sessionId, entry);
  host.coordinator.queueChanged(sessionId, { edited: { entry, editId } });
};
