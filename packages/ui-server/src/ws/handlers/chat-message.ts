import {
  SHARE_MAX_FILES,
  SHARE_MAX_TOTAL_BYTES,
  type SharedFileMeta,
} from "@schlessera/brain-ui-sdk/protocol";
import type { SentDraftRef } from "../../drafts/store.js";
import { resolveChatFiles } from "../../tracks/read.js";
import { type MessageAttachment } from "../../attachments/context.js";
import { envelopeBytes } from "../../attachments/photo-sets.js";
import { resolveAttachmentRefs } from "../../attachments/resolve.js";
import { estimateDecodedBase64Bytes, validateAttachments } from "../attachments.js";
import { privateStateAdmissionFailure } from "../bridge-capabilities/turn-error.js";
import { startHandoff } from "../handoff.js";
import { handleChatMessage } from "../run-session.js";
import type { ClientMessageHandler } from "./context.js";

export const handleChatMessageFrame: ClientMessageHandler<"chat_message"> = async (
  { host, ws, connection },
  msg,
) => {
  // The host's own receipt time, before attachments resolve (#5713).
  const sentAt = Date.now();
  if (msg.handoff) {
    await startHandoff(host, ws, { ...msg, handoff: msg.handoff, sentAt }, connection);
    return;
  }
  const attachmentResult = validateAttachments(msg.attachments);
  if (!attachmentResult.ok) {
    host.sendMessage(ws, {
      type: "error",
      code: "ATTACHMENT_REJECTED",
      ...(msg.requestId ? { requestId: msg.requestId } : {}),
      message: attachmentResult.reason,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
    });
    return;
  }
  // Nothing is read from the brain for a message no admission would take, and the refusal is the one it gives (#4502).
  if (msg.files?.length || msg.attachmentRefs?.length) {
    const refused = await privateStateAdmissionFailure(host);
    if (!connection.authorization.valid) return;
    if (refused) {
      host.sendMessage(ws, {
        type: "error",
        ...refused,
        ...(msg.requestId ? { requestId: msg.requestId } : {}),
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      });
      return;
    }
  }
  let files: SharedFileMeta[];
  let attachmentFiles: MessageAttachment[];
  try {
    files = await resolveChatFiles(host.brainPath, msg.files);
    if (msg.attachmentRefs?.length && !msg.draftRef)
      throw Error("Attached files need the saved draft they were uploaded to.");
    attachmentFiles = await resolveAttachmentRefs(
      host.brainPath,
      host.drafts ?? undefined,
      msg.attachmentRefs,
      {
        ...(msg.draftRef ? { draftId: msg.draftRef.draftId } : {}),
        ...(msg.requestId ? { requestId: msg.requestId } : {}),
      },
      attachmentResult.attachments,
    );
    // One envelope, images included: an image frame of an attached original
    // is charged once, by the original.
    const frames = attachmentResult.attachments.filter((a) => !a.fileId);
    const bytes =
      files.reduce((n, f) => n + f.bytes, 0) +
      envelopeBytes(attachmentFiles) +
      frames.reduce((n, f) => n + estimateDecodedBase64Bytes(f.data), 0);
    if (
      files.length + attachmentFiles.length + frames.length > SHARE_MAX_FILES ||
      bytes > SHARE_MAX_TOTAL_BYTES
    )
      throw Error("Attached files exceed the message limits.");
  } catch (error) {
    host.sendMessage(ws, {
      type: "error",
      code: "ATTACHMENT_REJECTED",
      message: error instanceof Error ? error.message : "Track attachment refused.",
      ...(msg.requestId ? { requestId: msg.requestId } : {}),
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
    });
    return;
  }
  if (!connection.authorization.valid) return;
  let shareSessionId = msg.sessionId;
  if (msg.shareId) {
    try {
      if (!host.inboxTools?.shares)
        throw new Error("This host does not support bound share filing");
      shareSessionId = await host.inboxTools.shares.resolveSession(
        connection.authorization.principalId,
        msg.shareId,
        msg.sessionId,
        () => !connection.closed && connection.authorization.valid,
      );
      // A repeated intake without an explicit continuation only recovers
      // the binding. Admission may have succeeded before its reply was lost.
      if (shareSessionId && !msg.sessionId) {
        host.sendMessage(ws, {
          type: "session_info",
          sessionId: shareSessionId,
          isNew: false,
          ...(msg.requestId ? { requestId: msg.requestId } : {}),
        });
        return;
      }
    } catch (error) {
      host.sendMessage(ws, {
        type: "error",
        code: "SESSION_BUSY",
        message: error instanceof Error ? error.message : "Share binding refused",
        ...(msg.requestId ? { requestId: msg.requestId } : {}),
      });
      return;
    }
  }
  // Read before anything of this login can end: the turn names its session later (#6813).
  let copy: SentDraftRef["copy"];
  const { drafts } = host;
  if (drafts && msg.draftRef && msg.requestId) {
    const sent = {
      draftRef: msg.draftRef,
      requestId: msg.requestId,
      text: msg.text,
      fileIds: (msg.attachmentRefs ?? []).map((ref) => ref.fileId),
    };
    let read = drafts.sentCopy(connection.authorization.principalId, sent);
    if (read === "ahead") {
      await drafts.settled?.();
      if (!connection.authorization.valid) return;
      read = drafts.sentCopy(connection.authorization.principalId, sent);
    }
    if (read !== "ahead") copy = read ?? undefined;
  }
  await handleChatMessage(host, ws, {
    authorization: connection.authorization,
    text: msg.text,
    ...(msg.historyOwnerId && !shareSessionId ? { historyOwnerId: msg.historyOwnerId } : {}),
    ...(msg.shareId ? { shareId: msg.shareId } : {}),
    sessionId: shareSessionId,
    attachments: attachmentResult.attachments,
    ...(files.length ? { files } : {}),
    ...(attachmentFiles.length ? { attachmentFiles } : {}),
    providerId: msg.providerId,
    // Only a new conversation chooses its speed (#4310).
    ...(msg.outputSpeed && !msg.sessionId && !shareSessionId
      ? { outputSpeed: msg.outputSpeed }
      : {}),
    client: msg.client,
    sentAt,
    // Only the host writes a late answer's message (#5691); a client's claim reads as typed.
    source: msg.source === "ask_answer" ? undefined : msg.source,
    draftId: msg.draftId,
    ...(msg.profileDraftId && !msg.sessionId ? { profileDraftId: msg.profileDraftId } : {}),
    // Ignored entirely by a host that does not store drafts.
    ...(msg.draftRef && host.drafts
      ? {
          draftRef: {
            draftId: msg.draftRef.draftId,
            revision: msg.draftRef.revision,
            ...(copy ? { copy } : {}),
          },
        }
      : {}),
    thinkingLevel: msg.thinkingLevel,
    requestId: msg.requestId,
    ...(msg.localExchanges?.length ? { localExchanges: msg.localExchanges } : {}),
  });
};
