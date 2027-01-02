import {
  SAFETY_READ_CAPABILITIES,
  IMAGE_MARKUP_CAPABILITY,
} from "@schlessera/brain-ui-sdk/protocol";
import { principalKey as answerQueueKey } from "../principal-key.js";
import { upgradeWebSocket, websocket as honoWebsocket } from "hono/bun";
import type { MiddlewareHandler } from "hono";
import {
  APPROVAL_RESEND_CAPABILITY,
  APPROVAL_UPDATES_CAPABILITY,
  ASK_RECEIPTS_CAPABILITY,
  ATTACHMENT_READS_CAPABILITY,
  CHAT_DELETION_CAPABILITY,
  COMPOSER_FILES_CAPABILITY,
  PHOTO_SETS_CAPABILITY,
  COMPACT_HISTORY_CAPABILITY,
  DRAFT_SAVE_AND_SEND_CAPABILITY,
  EXPLICIT_RESUME_PARAM,
  FOLLOW_UP_ACTIONS_CAPABILITY,
  HANDOFF_ATTACHMENTS_CAPABILITY,
  HANDOFF_RETRY_CAPABILITY,
  HANDOFF_SUMMARY_CAPABILITY,
  HELLO_BOOTSTRAP_CAPABILITY,
  INBOX_CATCH_UP_CAPABILITY,
  INCREMENTAL_HISTORY_CAPABILITY,
  HISTORY_PAGING_CAPABILITY,
  LIVENESS_CAPABILITY,
  NETWORK_APPROVAL_SCOPES_CAPABILITY,
  NETWORK_GRANTS_CAPABILITY,
  NETWORK_TURNS_CAPABILITY,
  PROTOCOL_REV,
  SESSION_RECOVERY_CAPABILITY,
  type BootstrapRequest,
  type ClientHello,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  parseClientMessage,
  MAX_CLIENT_TURN_RECEIPT_BYTES,
} from "@schlessera/brain-ui-sdk/schemas";
import { withTurnScope } from "./frames.js";
import { resendPendingInteractive } from "./resend.js";
import { supportsSessionRecovery } from "./recovery.js";
import type { Principal } from "../db/principals.js";
import type { AppEnv } from "../app-env.js";

import { sendSessionHistory } from "./history.js";
import { handleClientMessage, type ConnectionState } from "./dispatch.js";
import { abortHandoffPreparations } from "./handoff.js";
import type { WsHost } from "./host.js";
import type { WSContext } from "./clients.js";

// Shared codecs reset for each message: no per-connection sliding window
// retains earlier plaintext or its dictionary. This does not hide lengths
// within a single frame. Keep the existing audience and frame bounds.
export const websocket: typeof honoWebsocket = Object.assign({}, honoWebsocket, {
  perMessageDeflate: { compress: "shared", decompress: "shared" },
} satisfies Pick<Bun.WebSocketHandler<unknown>, "perMessageDeflate">);

/** The frames `client_hello.bootstrap` may carry (#6278). */
const BOOTSTRAP_TYPES: ReadonlySet<unknown> = new Set<BootstrapRequest["type"]>([
  "session_resume",
  "activity_subscribe",
  "inbox_subscribe",
  "safety_read",
  "safety_subscribe",
]);

const CONNECTION_LIMIT_CLOSE_CODE = 4008;
const CONNECTION_LIMIT_CLOSE_REASON = "Connection limit reached";
const REVOKED_BEFORE_ADMISSION_CLOSE_CODE = 1008;
const REVOKED_BEFORE_ADMISSION_CLOSE_REASON = "Sessions invalidated";

/**
 * The socket lifecycle handlers for one host, separate from the Hono upgrade
 * that wraps them.
 *
 * Split out so the real frame path is reachable from a test without standing
 * up an HTTP server: `createWsHandlers(host).onMessage(...)` runs exactly what
 * production runs, which is what makes an assertion about a dropped frame an
 * assertion about the shipped code rather than about a re-implementation.
 */
export function createWsHandlers(
  host: WsHost,
  principal: Principal,
  /** The upgrade's `explicitResume=1` (#6278): this client resumes its chat itself. */
  explicitResume = false,
) {
  // One bucket per connection, created here so it lives and dies with the
  // socket rather than in a map keyed by something a peer controls.
  const limiter = host.newRateLimiter();
  const receiptLimiter = host.newRateLimiter();
  // Authentication can await before it reaches this handler. Re-read durable
  // validity as the coordinator constructs and synchronously registers the
  // context, so there is no unregistered authorization state to lose.
  const authorization = host.coordinator.openAuthorization({
    principalId: principal.id,
    expiresAt: principal.expiresAt,
    valid: host.isPrincipalValid(principal),
  });
  // Per-connection negotiation state: what revision this client declared.
  // Lives with the socket, like the limiter.
  const connection: ConnectionState = {
    principal,
    authorization,
  };
  let greeted = false;

  /**
   * Run what a first `client_hello` asks for (#6278). Each request is a frame
   * of its own to everything after this: metered, validated, authorized,
   * answered and cleaned up as if it had arrived alone after the hello.
   */
  function bootstrap(hello: ClientHello, ws: WSContext): void {
    const first = !greeted;
    greeted = true;
    if (!first || !hello.bootstrap) return;
    // Another account's requests are not this one's: the hello it got says so.
    if (hello.bootstrap.principalKey !== answerQueueKey(principal.id)) {
      host.reportDroppedFrame("bootstrap_principal");
      return;
    }
    for (const request of hello.bootstrap.requests) {
      if (BOOTSTRAP_TYPES.has(request.type))
        handlers.onMessage(new MessageEvent("message", { data: JSON.stringify(request) }), ws);
      else {
        host.reportDroppedFrame("parse_error", "Unknown bootstrap request");
        host.sendMessage(ws, {
          type: "error",
          code: "PARSE_ERROR",
          message: "Unknown bootstrap request",
        });
      }
    }
  }

  const handlers = {
    async onOpen(_evt: Event, ws: WSContext) {
      if (!connection.authorization.valid) {
        connection.authorization.release();
        ws.close!(REVOKED_BEFORE_ADMISSION_CLOSE_CODE, REVOKED_BEFORE_ADMISSION_CLOSE_REASON);
        return;
      }
      if (
        !host.clients.add(ws, principal.id, {
          onRemove: () => {
            connection.authorization.release();
            host.safetyHistory?.unsubscribe((ws.raw ?? ws) as object);
            host.conversations?.viewerClosed(ws);
          },
        })
      ) {
        connection.authorization.release();
        host.reportRefusedConnection();
        // Hono's WSContext always exposes close(); the local structural socket
        // type keeps it optional because send-only test/dispatch fakes never
        // exercise connection admission.
        ws.close!(CONNECTION_LIMIT_CLOSE_CODE, CONNECTION_LIMIT_CLOSE_REASON);
        return;
      }
      host.log.emit({ severityText: "INFO", body: "client connected" });
      const { coordinator, catalog } = host;

      // Only a turn of this very login can keep its existing editor
      // active across a reconnect. Never disclose another login's ids or
      // treat a missing ownership or lifecycle check as positive evidence.
      const runningSessionIds: string[] = [];
      if (host.chatDeletion && catalog.chatRetired && catalog.sessionOwnedBy) {
        for (const turn of coordinator.running) {
          const sessionId = turn.sessionId;
          if (!sessionId || turn.principalId !== principal.id || turn.lastResult !== null) continue;
          try {
            if (
              !catalog.chatRetired({ sessionId }) &&
              catalog.sessionOwnedBy(sessionId, principal.id) === true
            )
              runningSessionIds.push(sessionId);
          } catch {
            // Omit this hint. The client will check the chat independently.
          }
        }
      }
      const livePersona = host.conversations?.livePersona(principal);
      // Per-host review (#5979) only where this principal may review at all.
      const hostReview = host.safetyHistory
        ? host.ownerSafetyReviews?.hostReviewOffer(principal)
        : null;
      // Handshake first (rev 2, additive): protocol revision + coarse
      // capabilities, so the client can gate behavior instead of sniffing.
      host.sendMessage(ws, {
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        principalKey: answerQueueKey(principal.id),
        ...(runningSessionIds.length ? { runningSessionIds } : {}),
        ...(host.safetyHistory
          ? {
              safetyCapabilities:
                host.ownerSafetyReviews?.capabilities(principal) ?? SAFETY_READ_CAPABILITIES,
            }
          : {}),
        ...(hostReview ? { safetyHostReview: hostReview } : {}),
        capabilities: {
          ...(host.safetyHistory
            ? {
                sessionSafetyHistory: true,
                sessionSafetyEntryCorrelation: true,
                sessionSafetyAdmissionEvidence: true,
                sessionSafetyNonDelivery: true,
                sessionSafetyAttribution: true,
                // Repository read provenance on request (#3615).
                sessionSafetyRepositoryProvenance: true,
                // "Trust this repository" from one verified immutable read (#3615).
                sessionSafetyRepositoryRules:
                  host.ownerSafetyReviews?.repositoryRules(principal) ?? false,
                sessionSafetyFutureRules: host.ownerSafetyReviews?.futureRules(principal) ?? false,
                // "Save rule" for one host (#5985): future rules plus the per-host review.
                sessionSafetyHostFutureRules:
                  !!hostReview && (host.ownerSafetyReviews?.futureRules(principal) ?? false),
                sessionSafetyHostRules: host.ownerSafetyReviews?.hostRules(principal) ?? false,
                // Domain rules from the Public Suffix List the host ships (#5976).
                sessionSafetyDomainRules: host.ownerSafetyReviews?.domainRules(principal) ?? false,
              }
            : {}),
          multiSession: true,
          // `session_resume` may prove rows the client holds (#6277).
          [INCREMENTAL_HISTORY_CAPABILITY]: true,
          // Replayed rows may leave out text their parts repeat (#6280).
          [COMPACT_HISTORY_CAPABILITY]: true,
          // `client_hello.bootstrap` runs with the hello (#6278).
          [HELLO_BOOTSTRAP_CAPABILITY]: true,
          [HISTORY_PAGING_CAPABILITY]: true,
          askUser: true,
          askUserList: true,
          askUserRank: true,
          askUserForm: true,
          // Rev 5 (#910): ask answers need a submissionId and get a receipt;
          // ping is answered with pong.
          [ASK_RECEIPTS_CAPABILITY]: true,
          [LIVENESS_CAPABILITY]: true,
          chatRequestAck: true,
          ...(host.sessionProfiles ? { sessionProfiles: true } : {}),
          location: true,
          // Advertised only when this host records activity — a client on an
          // activity-less host knows subscribing would be pointless.
          ...(host.activity
            ? {
                activity: true,
                ...(host.activity.store.writeClientReceipt ? { clientTurnReceipts: true } : {}),
              }
            : {}),
          ...(host.inbox ? { inbox: true, [INBOX_CATCH_UP_CAPABILITY]: true } : {}),
          // Offered to clients that declare it in client_hello (#957).
          toolResolution: true,
          // In-place card updates & revision echo (#4966); explicit scopes & grant list (#3595).
          [APPROVAL_UPDATES_CAPABILITY]: true,
          [NETWORK_APPROVAL_SCOPES_CAPABILITY]: true,
          // `approval_resend` announces one pending approval again, with its turn (#5599).
          [APPROVAL_RESEND_CAPABILITY]: true,
          ...(host.activity?.governanceDb ? { [NETWORK_GRANTS_CAPABILITY]: true } : {}),
          // `network_turns` to connections that declare it (#6570).
          ...(host.networkTurns ? { [NETWORK_TURNS_CAPABILITY]: true } : {}),
          ...(host.catalog.dialogueRead ? { sessionDialogue: true } : {}),
          // `session_queue` to connections that declare it (#1002).
          followUpQueue: true,
          // `follow_up_withdraw` from connections that declare it (#6568).
          [FOLLOW_UP_ACTIONS_CAPABILITY]: true,
          ...(host.conversations ? { liveConversation: true, conversationPause: true } : {}),
          // `draft_save_and_send` is one Send in one frame (#6281).
          ...(host.drafts ? { sessionDrafts: true, [DRAFT_SAVE_AND_SEND_CAPABILITY]: true } : {}),
          // POST /api/drafts/:draftId/files stores originals and
          // chat_message.attachmentRefs is accepted (#3153).
          ...(host.attachmentLimits ? { [COMPOSER_FILES_CAPABILITY]: true } : {}),
          ...(host.attachmentLimits?.maxPhotoSetBytes ? { [PHOTO_SETS_CAPABILITY]: true } : {}),
          // GET /api/sessions/:id/attachment-reads answers, and `attachment_read`
          // reaches connections that declare the flag (#3589).
          ...(host.attachmentLimits ? { [ATTACHMENT_READS_CAPABILITY]: true } : {}),
          // chat_message.handoff.attachmentRefs is honored (#5708).
          ...(host.attachmentLimits ? { [HANDOFF_ATTACHMENTS_CAPABILITY]: true } : {}),
          // chat_message.handoff.retryOfTurnId is honored (#5692).
          ...(host.catalog.peekRetry && host.catalog.reserveRetry && host.catalog.releaseRetry
            ? { [HANDOFF_RETRY_CAPABILITY]: true }
            : {}),
          // `handoff_prepare` is never carried out here, trusted or not (#3135).
          ...(host.refuseFrame?.("handoff_prepare") ? { [HANDOFF_SUMMARY_CAPABILITY]: false } : {}),
          // GET /api/sessions/:id/recovery answers, and replays carry
          // host-proven turn ids (#964).
          ...(supportsSessionRecovery(host) ? { [SESSION_RECOVERY_CAPABILITY]: true } : {}),
          // POST /api/chat-deletions answers, and `chat_retired` reaches declaring clients (#3230).
          ...(host.chatDeletion ? { [CHAT_DELETION_CAPABILITY]: true } : {}),
        },
        // Beside `capabilities`, whose values every shipped client parses
        // as booleans (#979).
        // The effective service's profile only when one is effective, beside
        // every registered profile and how a Start resolves one (#3616).
        ...(host.conversations ? host.conversations.helloFields() : {}),
        // Additive (#3617): the selected persona, for human sessions only.
        ...(livePersona ? { livePersona } : {}),
        ...(host.drafts ? { sessionDraftLimits: { ...host.drafts.limits } } : {}),
        ...(host.attachmentLimits ? { attachmentLimits: { ...host.attachmentLimits } } : {}),
      });
      host.conversations?.viewerOpened(ws, connection, principal, livePersona);

      // Snapshot-on-connect only for the single-running-session case (backward
      // compatible). With zero or several running sessions the client rehydrates
      // itself per-session via session_resume, and live frames (sessionId-scoped)
      // fan out to it once it joins the broadcast set. Only a turn of this
      // connection's account counts: another account's turn is not shown (#4594).
      const runningTurns = [...coordinator.running].filter(
        (t) => t.sessionId && host.turnAudience(t.principalId)(principal.id),
      );
      if (runningTurns.length === 1) {
        const turn = runningTurns[0];
        const sid = turn.sessionId!;
        host.sendMessage(
          ws,
          // Stamp the live turn identity: a reconnecting client must learn the
          // current turnId, or the correlation guarantee dies at the reconnect
          // it exists for.
          withTurnScope(
            {
              type: "session_info",
              sessionId: sid,
              isNew: false,
              providerId: turn.providerId ?? catalog.getStoredProviderId(sid) ?? undefined,
              backendId: catalog.getStoredBackendId(sid) ?? turn.backend.id,
            },
            turn,
          ),
        );
        const finishSnapshot = () => {
          const current = coordinator.bySession.get(sid);
          host.sendMessage(ws, {
            type: "status",
            sessionId: sid,
            ...(current && current.lastResult === null
              ? { status: "thinking", detail: "Session in progress", turnId: current.turnId }
              : { status: "idle", detail: "Session loaded" }),
          });
          resendPendingInteractive(host, ws, principal.id);
        };
        // The client asks for the history it shows; a second copy would only repeat it (#6278).
        if (explicitResume) {
          finishSnapshot();
          return;
        }
        // Snapshot-on-connect owns a lease separate from the socket: a close
        // while history loads must not make this work invisible to revocation.
        const releaseAuthorization = connection.authorization.retain();
        try {
          const backend = await host.registry.getBackendForSession(
            catalog.getStoredBackendId(sid) ?? turn.backend.id,
          );
          await host.publishHistory(
            sid,
            backend,
            () => connection.authorization.valid,
            (history) => {
              if (history.length > 0)
                sendSessionHistory(
                  ws,
                  sid,
                  host.prepareHistory(sid, history, false, ws),
                  host.catalog.readStateRoom?.(sid),
                  host.catalog.readContextSize?.(sid),
                  undefined,
                  null,
                  {
                    compact: connection.capabilities?.[COMPACT_HISTORY_CAPABILITY] === true,
                    bridgeToolPrefix: backend.bridgeToolPrefix,
                  },
                );
              finishSnapshot();
            },
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          host.log.emit({
            severityText: "ERROR",
            body: "snapshot-on-connect failed",
            attributes: { error: message },
          });
          if (connection.authorization.valid) {
            host.sendMessage(ws, {
              type: "error",
              code: "SESSION_LOAD_ERROR",
              message: "Unable to load conversation history. Try again; your draft is kept.",
              sessionId: sid,
            });
            finishSnapshot();
          }
        } finally {
          releaseAuthorization();
        }
        return;
      }

      host.sendMessage(ws, {
        type: "status",
        status: "idle",
        detail: `Connected to ${host.appName}`,
      });
      resendPendingInteractive(host, ws, principal.id);
    },

    onMessage(evt: MessageEvent, ws: WSContext) {
      if (connection.authorization.valid && connection.authorization.expiresAt <= Date.now()) {
        host.expireAuthorizationContexts();
      }
      if (!connection.authorization.valid) {
        host.reportDroppedFrame("revoked_principal");
        return;
      }
      // Boundary validation (rev 2): byte cap + JSON decode + schema, in one
      // place. No more casting client JSON to ClientMessage.
      //
      // Text frames only: hono's Bun adapter hands binary frames over as the
      // underlying POOLED ArrayBuffer (byteOffset/byteLength discarded), so a
      // binary frame cannot be decoded correctly here. The protocol is JSON
      // text; reject anything else rather than parse a slab.
      // Full payload/schema parsing stays metered. A bounded lexical
      // discriminator probe puts optional receipts on a separate bucket;
      // they cannot consume voice/chat credit or trigger voice gap handling.
      const receipt = isClientReceipt(evt.data);
      const bucket = receipt ? receiptLimiter : limiter;
      if (bucket && !bucket.take().allowed) {
        host.reportDroppedFrame(receipt ? "client_turn_receipt_rate_limited" : "rate_limited");
        if (receipt) return;
        // A metered-away frame may have been audio: a live conversation
        // must not continue on an incomplete record (#957).
        host.conversations?.frameDropped(connection);
        host.sendMessage(ws, {
          type: "error",
          code: "RATE_LIMITED",
          message: "Too many frames; slow down.",
        });
        return;
      }

      const raw = evt.data;
      if (typeof raw !== "string") {
        host.reportDroppedFrame("binary_frame");
        host.sendMessage(ws, {
          type: "error",
          code: "PARSE_ERROR",
          message: "Binary frames are not supported; send JSON text",
        });
        return;
      }
      const parsed = parseClientMessage(raw);
      if (!parsed.ok) {
        // The reason is the parser's own bounded message, never the frame:
        // the payload is caller-supplied and capped at 12 MB.
        host.reportDroppedFrame("parse_error", parsed.error);
        if (receipt || parsed.frameType === "client_turn_receipt") return;
        host.sendMessage(ws, { type: "error", code: "PARSE_ERROR", message: parsed.error });
        return;
      }
      // Parsing is synchronous, but dispatch deliberately starts on a
      // microtask. Keep this shared authority discoverable across that gap —
      // including after an ordinary disconnect removes the admitted client.
      // runSession adds its own reference before this one is released, so a
      // chat startup remains continuously revocable through routing/billing.
      const releaseAuthorization = connection.authorization.retain();
      // handleClientMessage is async — a rejection must not escape as an
      // unhandled rejection with no frame sent.
      void Promise.resolve()
        .then(() => handleClientMessage(host, ws, parsed.message, connection))
        .catch((err) => {
          // This used to swallow the cause entirely: the client got a generic
          // frame and the server kept no record of what threw.
          host.log.emit({
            severityText: "ERROR",
            body: "client message handler failed",
            attributes: {
              "frame.type": parsed.message.type,
              error: err instanceof Error ? err.message : String(err),
            },
          });
          if (parsed.message.type === "client_turn_receipt") return;
          host.sendMessage(ws, {
            type: "error",
            code: "INTERNAL_ERROR",
            message: "Failed to handle message",
            ...(parsed.message.type === "chat_message" && parsed.message.requestId
              ? { requestId: parsed.message.requestId }
              : parsed.message.type === "draft_save_and_send"
                ? { requestId: parsed.message.message.requestId }
                : {}),
          });
        })
        .finally(() => {
          releaseAuthorization();
        });
      if (parsed.message.type === "client_hello") bootstrap(parsed.message, ws);
    },

    onClose(evt: CloseEvent, ws: WSContext) {
      // Closure is not authorization: a frame parsed before this callback can
      // still be mid-dispatch, and an activity_subscribe landing after the
      // cleanup below would re-register the dead socket and keep the activity
      // poller awake. Authorization stays whatever it is; this says the
      // transport is gone.
      connection.closed = true;
      host.log.emit({ severityText: "INFO", body: "client disconnected" });
      // No onError here on purpose: hono's Bun adapter never dispatches it
      // (only open/message/close reach these handlers), so a transport failure
      // is only visible as an abnormal close code. 1000/1001 are the two
      // clean endings (normal closure, going away); anything else — before it
      // was recorded — looked exactly like a clean disconnect.
      const code = (evt as { code?: unknown }).code;
      if (typeof code === "number" && code !== 1000 && code !== 1001) {
        host.reportAbnormalClose(code);
      }
      host.clients.remove(ws);
      // A summary nobody can receive would only spend (#61).
      abortHandoffPreparations(host, connection);
      connection.authorization.release();
      host.activity?.stream.dropConnection(ws);
      host.inbox?.dropConnection(ws);
      // Capture ends with the socket; the conversation stays resumable as a
      // new epoch and its submitted work keeps running.
      host.conversations?.dropConnection(connection);
      // Turns keep running in the background. Once the LAST client of a
      // turn's account leaves, reject only the requests that need a live
      // client RIGHT NOW (location, mask). Approvals and ask-user cards
      // survive the disconnect and are re-delivered on reconnect — a phone
      // drops its socket at every screen lock, and denying pending approvals
      // on that signal killed real work.
      // The turn timeout remains their upper bound.
      // A markup editor needs one of ITS principal's connections that can
      // draw (#3975): once the last of those leaves, nobody can answer it.
      host.coordinator.drainMarkup(
        (p) => !host.clients.anyDeclares(IMAGE_MARKUP_CAPABILITY, p.principalId),
        "Client disconnected",
      );
      // A secret card (#5703) survives, as an ask-user card does: the owner may be copying the token from
      // another app on a phone whose socket dropped. A capable client's hello re-sends it; the turn's end
      // or timeout still withdraws it.
      // Only a connection of the turn's account can answer it (#4594).
      for (const turn of host.coordinator.running) {
        if (host.clients.hasClients(host.turnAudience(turn.principalId))) continue;
        host.coordinator.drainClientBoundForTurn(turn, "Client disconnected");
      }
    },

    /** The HTTP upgrade failed, so no socket lifecycle callback will clean up. */
    onUpgradeFailed() {
      connection.authorization.release();
    },
  };
  return handlers;
}

/** Build the Hono WebSocket upgrade handler bound to one host. */
export function createWsUpgrade(host: WsHost): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const principal = c.get("principal");
    if (!principal) {
      return c.json({ error: "Authentication required" }, 401);
    }
    const handlers = createWsHandlers(host, principal, c.req.query(EXPLICIT_RESUME_PARAM) === "1");
    const upgrade = upgradeWebSocket(() => handlers);
    try {
      return await upgrade(c, async () => {
        handlers.onUpgradeFailed();
        await next();
      });
    } catch (err) {
      handlers.onUpgradeFailed();
      throw err;
    }
  };
}

/** Routing only, never schema acceptance: the full parser still validates it.
 * Unidentifiable/oversized frames retain the conservative general guard. */
function isClientReceipt(raw: unknown): boolean {
  // This bounds lexical work in UTF-16 units; parseClientMessage separately
  // enforces the receipt acceptance limit in encoded bytes, after metering.
  if (typeof raw !== "string" || raw.length > MAX_CLIENT_TURN_RECEIPT_BYTES) return false;
  // Scan only top-level string tokens. Never JSON-decode unmetered input;
  // nested or quoted type text cannot borrow the receipt bucket. The full
  // parser alone decides whether the frame is valid, after metering.
  const tokens = raw.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g);
  let depth = 0,
    key = "",
    expectsKey = false,
    expectsValue = false,
    receipt = false;
  const ascii = (token: string) =>
    token
      .slice(1, -1)
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  for (const [token] of tokens) {
    if (token === "{" || token === "[") {
      depth++;
      if (depth === 1) expectsKey = token === "{";
      continue;
    }
    if (token === "}" || token === "]") {
      depth--;
      continue;
    }
    if (depth !== 1) continue;
    if (token === ",") {
      expectsKey = true;
      expectsValue = false;
      continue;
    }
    if (token === ":") {
      expectsValue = true;
      continue;
    }
    if (expectsKey) {
      key = token.startsWith('"') ? ascii(token) : "";
      expectsKey = false;
      continue;
    }
    if (expectsValue) {
      if (key === "type") receipt = token.startsWith('"') && ascii(token) === "client_turn_receipt";
      expectsValue = false;
    }
  }
  return receipt;
}
