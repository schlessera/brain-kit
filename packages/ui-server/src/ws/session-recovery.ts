/** A retained browser ID is not proof that this host still owns the chat, or that the chat is the caller's. */
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { WSContext } from "./clients.js";
import type { ConnectionState } from "./dispatch.js";
import type { WsHost } from "./host.js";
import { readSessionRecovery } from "./recovery.js";
import type { RunningTurn } from "./turns.js";
import { withinStorageBudget } from "../db/settlement.js";

/**
 * What a caller is told of a session this host does not have for it (#3176): one that does not exist, one that was
 * retired (#3230), and one outside the caller's account (#5931) are told the same, field for field.
 */
export function sessionNotFound(sessionId: string, requestId?: string): ServerMessage {
  return {
    type: "error",
    sessionId,
    ...(requestId ? { requestId } : {}),
    code: "SESSION_NOT_FOUND",
    message:
      "This conversation is not available on this host. Start a New conversation; your draft is kept.",
  };
}

/**
 * Whether `principalId` may act on session `sessionId` (#5931): the catalog's `sessionOwnedBy`, `chatOwnedBy` over
 * the chat's ownership records, which chat deletion and the HTTP chat routes use too. Every message that acts on a
 * session asks this, and nothing else: `session_resume`, `chat_message`, `cancel` and a handoff's source.
 *
 * A chat with no ownership record (one from before typed chats were bound to their creator, #3337, or one only a
 * backend holds) is the owner's account's in the host's auth mode, and a creator binding outweighs another
 * account's earlier voice records (#5940): `chatOwnedBy` decides both, from the mode `createApp` gives the
 * catalog. A catalog that keeps no ownership, or was not told the mode, answers nothing for such a chat, and it is
 * admitted as before. A read that fails refuses this message only, and is logged by its class.
 */
export function mayActOnSession(
  host: Pick<WsHost, "catalog" | "log">,
  sessionId: string,
  principalId: string,
): boolean {
  try {
    return host.catalog.sessionOwnedBy?.(sessionId, principalId) !== false;
  } catch (error) {
    host.log.emit({
      severityText: "WARN",
      body: "chat ownership unreadable; a message acting on the chat was refused as for an unknown chat",
      attributes: {
        "session.id": sessionId,
        "error.class": error instanceof Error ? error.name : "unknown",
      },
    });
    return false;
  }
}

/**
 * A chat is announced before its row commits, so its owner's first reads can arrive ahead of it (#6829). While
 * `principalId`'s own new chat has no committed row, this is the wait for the one write that creates it, within the
 * storage budget; undefined when there is nothing to wait for, another account's chat and an unknown one alike. It
 * never rejects and it decides nothing: a write that failed or is overdue leaves the chat as absent as it is, so the
 * caller asks its authorization and its ownership again after it.
 */
export function announcedSession(
  host: Pick<WsHost, "catalog" | "log">,
  sessionId: string,
  principalId: string,
): Promise<void> | undefined {
  let pending: Promise<void> | undefined;
  try {
    pending = host.catalog.pendingSession?.(sessionId);
  } catch {
    return undefined; // The catalog cannot be read: the caller's own check meets that, and reports it.
  }
  if (!pending || !mayActOnSession(host, sessionId, principalId)) return undefined;
  return withinStorageBudget(pending, "New chat registration").catch(() => {});
}

/**
 * Whether `principalId` may act on a running turn (#5931): by its session's owners, or, before the turn's session is
 * named, by the principal that started it, whose typed request will be that session's creator binding. The one
 * account rule decides both (`chatOwnedBy`, `WsHost.turnAudience`).
 */
export function mayActOnTurn(
  host: WsHost,
  turn: Pick<RunningTurn, "sessionId" | "principalId">,
  principalId: string,
): boolean {
  return turn.sessionId
    ? mayActOnSession(host, turn.sessionId, principalId)
    : host.turnAudience(turn.principalId)(principalId);
}

/**
 * `requireKnownSession`, and then the caller's account must own the session (#5931): one outside it is answered
 * exactly as one that does not exist, before anything of it is read or sent.
 */
export async function requireOwnedSession(
  host: WsHost,
  ws: WSContext,
  connection: ConnectionState,
  sessionId: string,
  allowImportedHistory = false,
  requestId?: string,
  onLoadError?: (error: unknown) => void,
): Promise<boolean> {
  if (
    !(await requireKnownSession(
      host,
      ws,
      connection,
      sessionId,
      allowImportedHistory,
      requestId,
      onLoadError,
    ))
  )
    return false;
  if (mayActOnSession(host, sessionId, connection.authorization.principalId)) return true;
  host.sendMessage(ws, sessionNotFound(sessionId, requestId));
  return false;
}

export async function requireKnownSession(
  host: WsHost,
  ws: WSContext,
  connection: ConnectionState,
  sessionId: string,
  allowImportedHistory = false,
  requestId?: string,
  onLoadError?: (error: unknown) => void,
): Promise<boolean> {
  try {
    // A newly emitted session_info may still have a catalog stub in flight.
    await withinStorageBudget(
      Promise.resolve(host.catalog.settled?.()),
      "Session admission settlement",
    );
    if (connection.authorization.expiresAt <= Date.now()) host.expireAuthorizationContexts();
    if (host.closing || connection.closed || !connection.authorization.valid) return false;
    // A retired chat is gone for every caller, however its id was retained (#3230).
    if (host.catalog.chatRetired?.({ sessionId })) {
      host.sendMessage(ws, sessionNotFound(sessionId, requestId));
      return false;
    }
    // Older catalogs may expose ownership without the optional existence read.
    const exists = existsInCatalog(host, sessionId);
    if (exists === true) return true;
    if (exists === false) {
      const recovery = await readSessionRecovery(host, sessionId, connection.principal);
      if (connection.authorization.expiresAt <= Date.now()) host.expireAuthorizationContexts();
      if (
        host.closing ||
        connection.closed ||
        !connection.authorization.valid ||
        recovery.kind === "unauthorized"
      )
        return false;
      if (recovery.kind === "ok" && !host.catalog.chatRetired?.({ sessionId })) {
        if (allowImportedHistory) return true;
        // Imported history is real, but a read cannot invent a catalog/profile binding.
        host.sendMessage(ws, {
          type: "error",
          code: "CONVERSATION_STORAGE",
          sessionId,
          ...(requestId ? { requestId } : {}),
          message:
            "This chat has imported history but is not registered for live work. Start a New conversation; your draft is kept.",
        });
        return false;
      }
    }
    host.sendMessage(
      ws,
      exists === false
        ? sessionNotFound(sessionId, requestId)
        : {
            type: "error",
            sessionId,
            ...(requestId ? { requestId } : {}),
            code: "SESSION_LOAD_ERROR",
            message:
              "The host cannot verify this conversation. No work was started; your draft is kept.",
          },
    );
  } catch (error) {
    if (connection.authorization.expiresAt <= Date.now()) host.expireAuthorizationContexts();
    if (!host.closing && !connection.closed && connection.authorization.valid) {
      // Resume owns its outcome and metric; retain the cause without putting it on the wire.
      onLoadError?.(error);
      host.sendMessage(ws, {
        type: "error",
        sessionId,
        ...(requestId ? { requestId } : {}),
        code: "SESSION_LOAD_ERROR",
        message:
          "The host could not verify this conversation. No work was started; your draft is kept.",
      });
    }
  }
  return false;
}

function existsInCatalog(host: WsHost, sessionId: string): boolean | undefined {
  return (
    host.catalog.hasSession?.(sessionId) ??
    (host.catalog.getStoredBackendId(sessionId) !== null ? true : undefined)
  );
}
