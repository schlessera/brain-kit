import type { ServerRetryReceipt, SharedFileMeta } from "@schlessera/brain-ui-sdk/protocol";
import { resolveChatFiles, withTrackFiles } from "../../tracks/read.js";
import {
  includesAttachments,
  pictureCount,
  type MessageAttachment,
} from "../../attachments/context.js";
import { resolveAttachmentRefs } from "../../attachments/resolve.js";
import { asCarried, restoreCarriedReferences } from "../../attachments/carry.js";
import { privateStateAdmissionFailure } from "../bridge-capabilities/turn-error.js";
import { handleChatMessage } from "../run-session.js";
import type { ClientMessageHandler } from "./context.js";

export const handleRetryStatus: ClientMessageHandler<"retry_status"> = async (
  { host, ws, connection },
  msg,
) => {
  const { catalog } = host;
  try {
    // Retained retries and their invalidations commit off the event loop (#2850).
    await catalog.settled?.();
    host.sendMessage(
      ws,
      catalog.retryReceipt?.(
        msg.sessionId,
        msg.requestId,
        connection.authorization.principalId,
      ) ?? {
        type: "retry_receipt",
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        state: "unknown",
      },
    );
  } catch {
    host.sendMessage(ws, {
      type: "retry_receipt",
      sessionId: msg.sessionId,
      requestId: msg.requestId,
      state: "unknown",
    });
  }
};

export const handleRetryTurn: ClientMessageHandler<"retry_turn"> = async (
  { host, ws, connection },
  msg,
) => {
  const { coordinator, catalog } = host;
  const refuse = async (
    message: string,
    cause: Pick<ServerRetryReceipt, "code" | "failure"> = {},
  ) => {
    const receipt = {
      type: "retry_receipt" as const,
      sessionId: msg.sessionId,
      requestId: msg.requestId,
      state: "refused" as const,
      message,
      ...cause,
    };
    try {
      const stored = await catalog.refuseRetry?.(
        msg.sessionId,
        msg.requestId,
        connection.authorization.principalId,
        message,
      );
      host.sendMessage(
        ws,
        stored?.state === "refused" ? { ...stored, ...cause } : (stored ?? receipt),
      );
    } catch {
      host.sendMessage(ws, receipt);
    }
  };
  try {
    // Read and reserve against every retained request and invalidation
    // submitted before this frame (#2850). One submitted during the file
    // check below came with an accepted message, which the admission
    // check after it refuses.
    await catalog.settled?.();
    // Replay a receipt even while its turn runs. A repeated request id
    // cannot become a queued follow-up, including after reconnect.
    const prior = catalog.retryReceipt?.(
      msg.sessionId,
      msg.requestId,
      connection.authorization.principalId,
    );
    if (prior && prior.state !== "unknown") {
      host.sendMessage(ws, prior);
      return;
    }
    if (
      coordinator.bySession.has(msg.sessionId) ||
      coordinator.startingBySession.has(msg.sessionId)
    ) {
      await refuse("This session is busy. Wait for the current turn to finish.");
      return;
    }
    if (coordinator.activeRuns() >= host.maxConcurrentSessions()) {
      await refuse("The server is busy. Wait for a turn to finish and try again.");
      return;
    }
    const original = catalog.peekRetry?.(msg.sessionId);
    let files: SharedFileMeta[] | undefined;
    let attachmentFiles: MessageAttachment[] | undefined;
    if (
      (original?.request.files?.length || original?.request.attachmentRefs?.length) &&
      original.turnId === msg.failedTurnId &&
      original.principalId === connection.authorization.principalId
    ) {
      // As for a new message (#4502): the original stays retained, and its Retry works once private state verifies.
      const refused = await privateStateAdmissionFailure(host);
      if (refused) {
        await refuse(refused.message, { code: refused.code, failure: refused.failure });
        return;
      }
      try {
        files = await resolveChatFiles(host.brainPath, original.request.files);
        if (files.length && !original.prompt.includes(withTrackFiles("", files))) {
          await refuse(
            "An original track changed. Start a new message with the current file instead.",
          );
          return;
        }
        // A retry has no draft: its originals must already belong to a message of this session. A handoff
        // destination whose own references were never written gets them written again first (#5708).
        await restoreCarriedReferences(
          host,
          msg.sessionId,
          (original.request.attachmentRefs ?? []).map((ref) => ref.fileId),
        );
        attachmentFiles = await resolveAttachmentRefs(
          host.brainPath,
          host.drafts ?? undefined,
          original.request.attachmentRefs,
          { sessionId: msg.sessionId },
          original.request.attachments ?? [],
        );
        // A handoff's first message carried its originals in their carried shape; its Retry replays that shape.
        // One with a frame went inline with it, as a Retry-on's retained image does (#5692), and keeps doing so.
        if (original.request.source === "handoff") {
          const framed = new Set(
            (original.request.attachments ?? []).flatMap((image) =>
              image.fileId ? [image.fileId] : [],
            ),
          );
          attachmentFiles = attachmentFiles.map((file) =>
            framed.has(file.fileId) ? file : asCarried(file),
          );
        }
        if (attachmentFiles.length && !includesAttachments(original.prompt, attachmentFiles)) {
          await refuse(
            "An attached original changed. Start a new message with the current file instead.",
          );
          return;
        }
      } catch {
        await refuse("An original file is unavailable. Attach it again in a new message.");
        return;
      }
      if (!connection.authorization.valid) return;
      // File reads yield; repeat admission before consuming eligibility.
      if (
        coordinator.bySession.has(msg.sessionId) ||
        coordinator.startingBySession.has(msg.sessionId) ||
        coordinator.activeRuns() >= host.maxConcurrentSessions()
      ) {
        await refuse("The session or server became busy. Try again when it is free.");
        return;
      }
    }
    const reserved = await catalog.reserveRetry?.(
      msg.sessionId,
      msg.failedTurnId,
      msg.requestId,
      connection.authorization.principalId,
      files || attachmentFiles ? original!.prompt : undefined,
    );
    if (!reserved) {
      await refuse("This server cannot retain the original request for Retry.");
      return;
    }
    // A Retry-on destination's first message stays one when retried (#5692): its row says so live, as replay will.
    let retried: { offset: number; sentAt?: number } | null = null;
    if (reserved.request)
      try {
        retried = catalog.retriedMessage?.(msg.sessionId, msg.failedTurnId) ?? null;
      } catch {
        retried = null;
      }
    host.sendMessage(ws, {
      ...reserved.receipt,
      ...(reserved.request
        ? {
            ...(retried ? { retried } : {}),
            ...(files?.length ? { files } : {}),
            text: reserved.request.text,
            attachmentCount: pictureCount(reserved.request.attachments),
            source: reserved.request.source ?? "typed",
            ...(reserved.request.thinkingLevel !== undefined
              ? { thinkingLevel: reserved.request.thinkingLevel }
              : {}),
          }
        : {}),
    });
    if (reserved.request) {
      await handleChatMessage(host, ws, {
        ...reserved.request,
        authorization: connection.authorization,
        requestId: msg.requestId,
        attachments: reserved.request.attachments ?? [],
        files,
        ...(attachmentFiles?.length ? { attachmentFiles } : {}),
        replayPrompt: reserved.prompt,
        isRetry: true,
        ...(retried ? { retried } : {}),
        // The original's own send time, kept with it (#5692); absent when it was retained without one.
        ...(reserved.original?.sentAt !== undefined ? { sentAt: reserved.original.sentAt } : {}),
      });
    }
  } catch {
    // A failed database write must not execute an unacknowledged retry.
    await refuse("The server could not confirm this retry. Check delivery before trying again.");
  }
};
