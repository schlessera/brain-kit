import {
  COMPACT_HISTORY_CAPABILITY,
  FOLLOW_UP_QUEUE_CAPABILITY,
  HISTORY_PAGING_CAPABILITY,
  INCREMENTAL_HISTORY_CAPABILITY,
  NETWORK_GRANTS_CAPABILITY,
  NETWORK_TURNS_CAPABILITY,
} from "@schlessera/brain-ui-sdk/protocol";
import { sendSessionHistory } from "../history.js";
import { resendPendingApprovals, resendPendingAsks, resendWithheldResolutions } from "../resend.js";
import { requireOwnedSession } from "../session-recovery.js";
import { ChatRetiredError } from "../chat-lifecycle.js";
import { chatHoldsGoogleData } from "../bridge-capabilities/turn-error.js";
import type { ClientMessageHandler } from "./context.js";

export const handleSessionResume: ClientMessageHandler<"session_resume"> = async (
  { host, ws, connection },
  msg,
) => {
  const { coordinator, catalog } = host;
  let lookupError: string | undefined;
  // A chat outside the caller's account is answered as an unknown one, before any of it is replayed (#5931).
  if (
    !(await requireOwnedSession(host, ws, connection, msg.sessionId, true, undefined, (error) => {
      lookupError = error instanceof Error ? error.message : "Failed to load session";
    }))
  ) {
    // A load error's text can repeat a chat's history: in a chat that holds Google data the log keeps none (#5612
    // item 28, review F4).
    const logged =
      lookupError !== undefined && chatHoldsGoogleData(host, msg.sessionId)
        ? undefined
        : lookupError;
    host.reportSessionResume(
      msg.sessionId,
      connection.authorization.valid ? "error" : "unauthorized",
      lookupError === undefined ? { error: "Session could not be verified" } : { error: logged },
    );
    if (lookupError !== undefined)
      host.reportTurnFailed("SESSION_LOAD_ERROR", { sessionId: msg.sessionId }, logged);
    return;
  }
  const page =
    connection.capabilities?.[HISTORY_PAGING_CAPABILITY] && msg.limit && msg.pageId
      ? msg
      : undefined;
  const earlier = page?.beforeIndex !== undefined;
  if (!earlier)
    host.sendMessage(ws, {
      type: "session_info",
      sessionId: msg.sessionId,
      isNew: false,
      providerId: catalog.getStoredProviderId(msg.sessionId) ?? undefined,
      backendId: catalog.getStoredBackendId(msg.sessionId) ?? undefined,
    });

  /** Tell the client which turn runs now; false when none does. */
  const sendRunning = () => {
    const turn = coordinator.bySession.get(msg.sessionId);
    if (!turn || turn.lastResult !== null) return false;
    host.sendMessage(ws, {
      type: "status",
      status: "thinking",
      detail: "Session in progress",
      turnId: turn.turnId,
      sessionId: msg.sessionId,
    });
    return true;
  };

  // One log line per resume, whichever way it ends (#1328).
  let resumeReported = false;
  try {
    const backend = await host.registry.getBackendForSession(
      catalog.getStoredBackendId(msg.sessionId),
    );
    const published = await host.publishHistory(
      msg.sessionId,
      backend,
      () => connection.authorization.valid,
      (messages) => {
        sendSessionHistory(
          ws,
          msg.sessionId,
          host.prepareHistory(msg.sessionId, messages, false, ws),
          host.catalog.readStateRoom?.(msg.sessionId),
          host.catalog.readContextSize?.(msg.sessionId),
          page,
          connection.authorization.principalId,
          {
            resume:
              connection.capabilities?.[INCREMENTAL_HISTORY_CAPABILITY] === true ? msg : undefined,
            compact: connection.capabilities?.[COMPACT_HISTORY_CAPABILITY] === true,
            bridgeToolPrefix: backend.bridgeToolPrefix,
          },
        );
        host.reportSessionResume(msg.sessionId, "loaded", { messages: messages.length });
        resumeReported = true;
        // An older read (including a changed-range replacement) must never
        // re-announce a card, play a queue or settle the running turn.
        if (earlier) return;
        // Session-owned display records, replayed by stable id; never backend context.
        // A failure here never blocks the pending cards below.
        try {
          if (host.googleOwner?.(connection.principal))
            for (const answer of host.googleReadGrants?.answers(msg.sessionId) ?? []) {
              host.sendMessage(ws, {
                type: "google_read_answered",
                sessionId: msg.sessionId,
                turnId: answer.turnId,
                answer,
              });
            }
        } catch {
          /* The records stay stored; the next resume replays them. */
        }
        try {
          if (host.googleOwner?.(connection.principal))
            for (const answer of host.googleReadGrants?.calendarAnswers(msg.sessionId) ?? []) {
              host.sendMessage(ws, {
                type: "google_calendar_answered",
                sessionId: msg.sessionId,
                turnId: answer.turnId,
                answer,
              });
            }
        } catch {
          /* A missing display record never blocks the pending cards. */
        }
        // Replacing history may remove live cards: restore pending requests
        // after all chunks, then the whole waiting follow-up queue.
        resendPendingApprovals(host, ws, connection.principal.id, msg.sessionId);
        resendPendingAsks(host, ws, connection.principal.id, msg.sessionId);
        // A read card's withheld mark this tab may have missed, or never saw before a reload (#5604 item 56), from the
        // host's memory and this chat's audit lines, which keep it past a restart or an eviction (#5604 item 67).
        resendWithheldResolutions(host, ws, connection.principal.id, msg.sessionId);
        if (connection.capabilities?.[FOLLOW_UP_QUEUE_CAPABILITY] === true) {
          host.sendMessage(ws, host.followUpQueueFrame(msg.sessionId));
        }
        if (connection.capabilities?.[NETWORK_GRANTS_CAPABILITY] === true) {
          host.sendNetworkGrants(ws, msg.sessionId, connection.authorization.principalId);
        }
        if (connection.capabilities?.[NETWORK_TURNS_CAPABILITY] === true) {
          for (const frame of host.networkTurns?.frames(msg.sessionId) ?? [])
            host.sendMessage(ws, frame);
        }
        // Read the current turn after history, including any queued turn
        // that replaced the one running when the asynchronous read began.
        if (!sendRunning())
          host.sendMessage(ws, {
            type: "status",
            status: "idle",
            detail: "Session loaded",
            sessionId: msg.sessionId,
          });
      },
    );
    if (!published) {
      host.reportSessionResume(msg.sessionId, "unauthorized");
      return;
    }
  } catch (err) {
    if (!connection.authorization.valid) {
      host.reportSessionResume(msg.sessionId, "unauthorized");
      return;
    }
    // Retired while its history was read (#3230): absent, not a load failure.
    if (err instanceof ChatRetiredError) {
      host.reportSessionResume(msg.sessionId, "error", { error: "retired" });
      host.sendMessage(ws, {
        type: "error",
        code: "SESSION_NOT_FOUND",
        sessionId: msg.sessionId,
        message:
          "This conversation is not available on this host. Start a New conversation; your draft is kept.",
      });
      return;
    }
    // The history read's error can repeat what the chat holds: in a chat that holds Google data the log keeps its
    // outcome and code, never its text (#5612 item 28, review F4). The client is told the host's own words either way.
    const message = chatHoldsGoogleData(host, msg.sessionId)
      ? undefined
      : err instanceof Error
        ? err.message
        : "Failed to load session";
    if (!resumeReported) host.reportSessionResume(msg.sessionId, "error", { error: message });
    host.reportTurnFailed("SESSION_LOAD_ERROR", { sessionId: msg.sessionId }, message);
    host.sendMessage(ws, {
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message:
        "The host could not load this conversation. No work was started; your draft is kept.",
      sessionId: msg.sessionId,
    });
    // The error is about the read, not the turn: one may have started while it was pending (#6278).
    if (!earlier) sendRunning();
  }
};
