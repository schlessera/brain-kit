import type {
  ClientDraftSaveAndSend,
  DraftSaveFailure,
  ServerDraftSaveReceipt,
} from "@schlessera/brain-ui-sdk/protocol";
import { DraftAuthError, DraftError, invalid } from "../../drafts/errors.js";
import {
  checkedDraftId,
  checkedIdempotencyKey,
  draftSaveContent,
  preconditionRequired,
  reference,
} from "../../drafts/save-request.js";
import type { SaveDraftInput } from "../../drafts/store.js";
import { jsonBytes, MAX_WS_MESSAGE_BYTES } from "../shrink.js";
import { handleChatMessageFrame } from "./chat-message.js";
import type { ClientMessageHandler } from "./context.js";

/**
 * The save this command asks for, once it is certain that it stores the very
 * message the command sends. Anything else is a 400 with nothing stored: a
 * refused message must come back from its snapshot exactly as it was written.
 */
function boundSave(msg: ClientDraftSaveAndSend): SaveDraftInput {
  if (msg.ifMatch === undefined) throw preconditionRequired();
  const { message } = msg;
  reference(message.requestId, "message.requestId");
  const input: SaveDraftInput = {
    ifMatch: msg.ifMatch,
    idempotencyKey: checkedIdempotencyKey(msg.idempotencyKey),
    ...draftSaveContent(msg.save as unknown as Record<string, unknown>),
  };
  if (message.draftRef) throw invalid("The host names the draft revision of this message itself.");
  if (message.handoff || message.historyOwnerId)
    throw invalid("This message cannot be sent with its save.");
  if ((message.sessionId ?? null) !== input.sessionId)
    throw invalid("The message and the draft are of different chats.");
  const own = (input.snapshots ?? []).filter((s) => s.requestId === message.requestId);
  if (own.length !== 1 || own[0]!.state !== "dispatched")
    throw invalid("The save must hold one dispatched snapshot of this message.");
  const { text, fileIds } = own[0]!;
  const files = (message.attachmentRefs ?? []).map((ref) => ref.fileId);
  if (
    message.text !== text ||
    files.join() !== fileIds.join() ||
    message.files?.length ||
    // An image frame its snapshot does not name would be lost with a refusal.
    message.attachments?.some((frame) => !frame.fileId || !fileIds.includes(frame.fileId))
  )
    throw invalid("The message is not the one its snapshot holds.");
  return input;
}

/** A refusal as `PUT /api/drafts/:draftId` answers it, or null for a fault of the host's own. */
function refusal(error: unknown): { status: number; error: DraftSaveFailure } | null {
  if (error instanceof DraftError) return { status: error.status, error: { ...error.body } };
  if (error instanceof DraftAuthError)
    return { status: 401, error: { error: "Authentication required", authRequired: true } };
  return null;
}

/**
 * One Send in one frame (#6281). The save runs exactly as its `PUT` would and
 * is answered first. Its message then takes the whole `chat_message` path,
 * from the revision just stored, and gets that path's own answers.
 */
export const handleDraftSaveAndSend: ClientMessageHandler<"draft_save_and_send"> = async (
  ctx,
  msg,
) => {
  const { host, ws, connection } = ctx;
  const { requestId } = msg.message;
  const receipt = (answer: Omit<ServerDraftSaveReceipt, "type" | "draftId" | "requestId">) => {
    const frame: ServerDraftSaveReceipt = {
      type: "draft_save_receipt",
      draftId: msg.draftId,
      requestId,
      ...answer,
    };
    // The host's version whole, or not at all: the frame bound would cut it (`shrinkForReplication`).
    if (frame.error?.current && jsonBytes(frame) > MAX_WS_MESSAGE_BYTES) {
      const { current: _current, ...error } = frame.error;
      host.sendMessage(ws, { ...frame, error, currentOmitted: true });
    } else host.sendMessage(ws, frame);
  };
  let result: { saved: { revision: number; updatedAt: number }; repeated: boolean };
  try {
    const draftId = checkedDraftId(msg.draftId);
    const input = boundSave(msg);
    if (!host.drafts) throw invalid("This host keeps no drafts.");
    result = await host.drafts.saveForSend(connection.principal.id, draftId, input, {
      requestId,
      command: JSON.stringify([msg.ifMatch, msg.save, msg.message]),
    });
  } catch (error) {
    const refused = refusal(error);
    if (refused) {
      receipt(refused);
      return;
    }
    // Identity only: draft text never reaches a log.
    host.log.emit({
      severityText: "ERROR",
      body: "draft save of a combined send failed",
      attributes: { error: error instanceof Error ? error.name : "unknown" },
    });
    receipt({ status: 500, error: { error: "INTERNAL_ERROR" } });
    return;
  }
  const { saved, repeated } = result;
  receipt({ status: 200, saved, ...(repeated ? { repeated } : {}) });
  // The host had this command before, and whatever it did with the message is done. A login
  // that ended while the save was written is refused by the message's own path.
  if (repeated) return;
  await handleChatMessageFrame(ctx, {
    ...msg.message,
    draftRef: { draftId: msg.draftId, revision: saved.revision },
  });
};
