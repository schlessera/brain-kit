/**
 * Session handoff (#61, docs/decisions/session-handoff.md).
 *
 * A conversation never changes backend. Continuing it elsewhere creates a
 * NEW session on the chosen backend, seeded with a summary the user reviewed
 * and the brain files they kept as references. Three pieces live here:
 *
 * - **Preparation** (`handoff_prepare`): one model run on the SOURCE
 *   session's own backend that drafts the summary. It is nonpersistent and
 *   toolless, attributed to the source session in Activity as a
 *   `handoff preparation` run, and its cost joins the source's total without
 *   counting a turn.
 * - **Creation** (`chat_message.handoff`): the host checks the source and
 *   every reference under the current principal, refuses a destination on
 *   the source's own backend, then starts the destination through ordinary
 *   routing with the reviewed text as its first user message.
 * - **Idempotency** (`handoff_status`): the client-minted `handoffId` is the
 *   key. A repeated key returns the destination it already created, or
 *   `pending` while that creation is in flight, and never a second session.
 *
 * Nothing else transfers: no native history, no approvals or remembered
 * grants, no running work. The destination's turns follow its own profile's
 * policy. The source's user attachments the owner kept checked do transfer
 * (#5708, docs/decisions/handoff-attachments.md): by reference to the stored
 * originals, checked like a composer attachment for the destination
 * (`resolveCarriedAttachments`), and referenced by the destination's first
 * message once it has a name.
 * Google provenance does transfer (#5547): the summary may quote Google
 * results the source holds, so the destination is marked with the source's
 * accounts when its link is recorded, and its first turn is admitted for them
 * before inference. What it inherits is read once, as the handoff starts, and
 * a retried link write records that, never the source's rows by then (#5612
 * part A2's review F3). A source that holds Google results is not summarized:
 * the summary run has no relay, so no recipient can be named for them. A
 * source that is itself a destination whose link no write recorded is
 * neither summarized nor handed off until one does (`refuseUnlinkedHandoff`).
 */
import { stat } from "node:fs/promises";
import {
  HANDOFF_UNANSWERED_NOTE,
  composeHandoffText,
  composeRetriedHandoffText,
  HANDOFF_MAX_CHARS,
  HANDOFF_MAX_REFERENCES,
  HANDOFF_RETRY_NOT_FIRST,
  SHARE_MAX_FILES,
  SHARE_MAX_TOTAL_BYTES,
  type ClientChatMessage,
  type TurnFailure,
  type ClientHandoffPrepare,
  type SessionHistoryMessage,
  type SharedFileMeta,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge, ServerMessage } from "@schlessera/brain-ui-sdk/server";
import { hostToolFrame } from "../agent/host-tool-names.js";
import { isBrowseablePath, safeResolve } from "../files/walker.js";
import { resolveCarriedAttachments, restoreCarriedReferences } from "../attachments/carry.js";
import { withFrames, type MessageAttachment } from "../attachments/context.js";
import { envelopeBytes } from "../attachments/photo-sets.js";
import { createTurnRecorder, type TurnRecorder } from "../activity/recorder.js";
import { GOOGLE_CHAT_RUN_ERROR_REASON } from "../activity/google-spans.js";
import type { WSContext } from "./clients.js";
import type { ConnectionState } from "./dispatch.js";
import type { WsHost } from "./host.js";
import { privateStateAdmissionFailure } from "./bridge-capabilities/turn-error.js";
import { handleChatMessage, resolveRunBilling } from "./run-session.js";
import type { WorkerHostQualificationHandoff } from "@schlessera/brain-host-runtime/internal";
import {
  requireWorkerHostRecorded,
  requireWorkerHostRecordedForTurn,
} from "../agent/worker-host.js";
import { handoffProvenance, refuseUnlinkedHandoff, writeHandoffLink } from "./handoff-links.js";
import { mayActOnSession, mayActOnTurn } from "./session-recovery.js";
import type { HandoffLink } from "./turns.js";
import type { RetainedRetry, ReservedRetry } from "./retry-requests.js";
import { resolveChatFiles, withTrackFiles } from "../tracks/read.js";
import { estimateDecodedBase64Bytes } from "./attachments.js";
import { MAX_PROMPT_CHARS } from "@schlessera/brain-ui-sdk/schemas";

/**
 * Whether every turn before the last user message went unanswered (#5692): each ended in a failure, or answered
 * nothing. Judged per turn, since a backend may keep one turn's messages apart (a tool call, then the failure). The
 * last turn is the request's own, which failed.
 */
function earlierTurnsUnanswered(messages: readonly SessionHistoryMessage[]): boolean {
  const last = messages.map((message) => message.role).lastIndexOf("user");
  let turn: SessionHistoryMessage[] = [];
  const unanswered = (replies: readonly SessionHistoryMessage[]) =>
    replies.some((message) => message.failure !== undefined) ||
    replies.every((message) => !message.content.trim() && message.toolCalls.length === 0);
  for (let index = 0; index < last; index++) {
    const message = messages[index]!;
    if (message.role !== "user") {
      turn.push(message);
      continue;
    }
    if (!unanswered(turn)) return false;
    turn = [];
  }
  return unanswered(turn);
}

/** The Activity name of the summary run on the source session. */
const HANDOFF_PREPARATION_RUN_NAME = "handoff preparation";
/** Upper bound on one preparation run, independent of the turn timeout. */
const HANDOFF_PREPARATION_TIMEOUT_MS = 120_000;
/** Most transcript characters handed to the summarizer, newest kept. */
const HANDOFF_TRANSCRIPT_BUDGET_CHARS = 40_000;
/** What a handoff from a chat this server does not have for the caller is told (#5931). */
const UNKNOWN_SOURCE = "The source chat isn't known to this server.";
/** How often a refused Retry-on's release is written before it is given up, and the pause between tries (#5692). */
const RELEASE_RETRY_ATTEMPTS = 3;
const RELEASE_RETRY_DELAY_MS = 1_000;
/** A Retry-on whose retained request is gone or was consumed: `reserveRetry`'s own refusal (#5692). */
const RETRY_UNAVAILABLE = "The original request is unavailable or is no longer the latest turn.";

/**
 * Whether a handoff key's handoff is the caller's (#5939): its destination's, once one is named, else the account of
 * the principal that started it, the rule a running turn follows (`mayActOnTurn`). A key no handoff holds is
 * unknown, and anyone may be told so.
 */
function handoffIsCallers(
  host: WsHost,
  destination: string | null,
  pending: { principalId: string } | undefined,
  principalId: string,
): boolean {
  if (destination) return mayActOnSession(host, destination, principalId);
  return (
    !pending ||
    mayActOnTurn(host, { sessionId: null, principalId: pending.principalId }, principalId)
  );
}

const SUMMARY_SYSTEM_PROMPT = [
  "You are writing a handoff: a summary of a conversation so that a different assistant can continue it in a new chat.",
  "The new assistant will see ONLY your summary, so state the goal, the decisions and facts established, open questions and the next step.",
  "Write plain text in the conversation's language. No preamble, no headings about yourself, no tool use.",
  `Stay under ${HANDOFF_MAX_CHARS} characters. Reply with the summary only.`,
].join(" ");

type ReferenceState = "readable" | "missing" | "unreadable";

/**
 * Whether the destination may be offered each referenced brain file. The
 * same check the file browser applies: contained in the brain, an existing
 * file, and not tooling (dot paths, databases, lockfiles).
 */
async function checkHandoffReferences(
  brainPath: string | undefined,
  references: readonly string[],
): Promise<Array<{ path: string; state: ReferenceState }>> {
  const out: Array<{ path: string; state: ReferenceState }> = [];
  for (const path of references) {
    if (!brainPath || !isBrowseablePath(path)) {
      out.push({ path, state: "unreadable" });
      continue;
    }
    try {
      const abs = await safeResolve(path, brainPath);
      const info = await stat(abs);
      out.push({ path, state: info.isFile() ? "readable" : "unreadable" });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      out.push({ path, state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable" });
    }
  }
  return out;
}

function refuse(
  host: WsHost,
  ws: WSContext,
  msg: Pick<ClientChatMessage, "requestId">,
  message: string,
  failure?: TurnFailure,
): void {
  host.sendMessage(ws, {
    type: "error",
    code: "HANDOFF_REJECTED",
    message,
    ...(failure ? { failure } : {}),
    ...(msg.requestId ? { requestId: msg.requestId } : {}),
  });
}

/**
 * Reference the carried originals from the destination (#5708). Settles true once the write committed, false when it
 * failed; never rejects. An original the write could no longer reference (its source deleted and the file collected
 * since) leaves only that file's reads refused, and is logged.
 */
function carryAttachments(
  host: WsHost,
  sourceSessionId: string,
  sessionId: string,
  files: readonly MessageAttachment[],
): Promise<boolean> {
  const fileIds = files.map((file) => file.fileId);
  const report = (body: string, count: number) =>
    host.log.emit({
      severityText: "WARN",
      body,
      attributes: { "session.id": sessionId, "attachment.count": count },
    });
  const settle = (carried: readonly string[]) => {
    if (carried.length < fileIds.length)
      report(
        "handoff attachments no longer stored; the destination's turns can't read them",
        fileIds.length - carried.length,
      );
    return true;
  };
  const failed = () => {
    report(
      "handoff attachments not referenced by the destination; a read of one writes it again first",
      fileIds.length,
    );
    return false;
  };
  try {
    if (!host.drafts) return Promise.resolve(failed());
    return Promise.resolve(
      host.drafts.carryAttachments({ sourceSessionId, sessionId, fileIds }),
    ).then(settle, failed);
  } catch {
    return Promise.resolve(failed());
  }
}

/**
 * Create a handoff destination, or return the one this key already made.
 * The in-flight entry is claimed synchronously, before the first await, so
 * two copies of one request (a retry racing a slow first attempt) cannot
 * both pass the duplicate check.
 */
export async function startHandoff(
  host: WsHost,
  ws: WSContext,
  msg: ClientChatMessage & {
    handoff: NonNullable<ClientChatMessage["handoff"]>;
    /** When the host received the frame (#5713), before the checks below ran. */
    sentAt?: number;
  },
  connection: ConnectionState,
): Promise<void> {
  const { handoff } = msg;
  const { coordinator, catalog } = host;
  if (msg.sessionId)
    return refuse(host, ws, msg, "A handoff starts a new chat; it can't continue an existing one.");
  // The source's originals travel as `handoff.attachmentRefs`, which the host checks against the source (#5708);
  // a composer's own attachments, files and exchanges never ride along.
  if (
    msg.attachments?.length ||
    msg.files?.length ||
    msg.attachmentRefs?.length ||
    msg.localExchanges?.length
  ) {
    return refuse(
      host,
      ws,
      msg,
      "A handoff carries only its reviewed text, references and the source chat's attached files.",
    );
  }
  // Retry on another profile (#5692): the source's retained failed request rides along by reference. With no
  // reviewed text it is sent alone, verbatim, which only a chat's first message may be.
  const retryOf = handoff.retryOfTurnId;
  const verbatim = retryOf !== undefined && !msg.text.trim();
  if (!msg.text.trim() && !verbatim)
    return refuse(host, ws, msg, "The handoff is empty. Write what the new chat should know.");
  if (verbatim && (handoff.references.length || handoff.attachmentRefs?.length))
    return refuse(
      host,
      ws,
      msg,
      "A retried message is sent as it was. Review it to add references or files.",
    );
  if (
    retryOf !== undefined &&
    (!catalog.peekRetry || !catalog.reserveRetry || !catalog.releaseRetry)
  )
    return refuse(host, ws, msg, "This server can't retry a message on another profile.");
  if (msg.text.length > HANDOFF_MAX_CHARS)
    return refuse(host, ws, msg, `Shorten the handoff to ${HANDOFF_MAX_CHARS} characters.`);
  if (!catalog.recordHandoff || !catalog.findHandoff)
    return refuse(host, ws, msg, "This server can't record handoffs.");

  let existing: string | null;
  try {
    existing = catalog.findHandoff(handoff.handoffId);
  } catch {
    return refuse(
      host,
      ws,
      msg,
      "The server couldn't check this handoff. Check again before retrying.",
    );
  }
  const principalId = connection.authorization.principalId;
  // Another account's key names no destination, and is no key this caller can start under: it is refused as from
  // an unknown source, before anything is registered (#5939).
  if (existing) {
    if (!handoffIsCallers(host, existing, undefined, principalId))
      return refuse(host, ws, msg, UNKNOWN_SOURCE);
    host.sendMessage(ws, {
      type: "handoff_receipt",
      handoffId: handoff.handoffId,
      state: "created",
      sessionId: existing,
    });
    return;
  }
  if (coordinator.handoffs.has(handoff.handoffId)) {
    const pending = coordinator.handoffs.get(handoff.handoffId)!;
    if (!handoffIsCallers(host, pending.sessionId ?? null, pending, principalId))
      return refuse(host, ws, msg, UNKNOWN_SOURCE);
    host.sendMessage(ws, {
      type: "handoff_receipt",
      handoffId: handoff.handoffId,
      state: pending.sessionId ? "created" : "pending",
      ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
    });
    return;
  }
  const entry: { sessionId?: string; principalId: string } = { principalId };
  coordinator.registerHandoff(handoff.handoffId, entry);
  let handedOver = false;
  let recorded = false;
  let settled = false;
  /** The retained request this Retry-on consumed (#5692); given back if no destination comes of it. */
  let reserved: ReservedRetry | undefined;
  const releaseReservation = () => {
    const original = reserved?.original;
    if (!original || entry.sessionId) return;
    reserved = undefined;
    // The only copy is the one in hand: a write that fails is tried again by itself, a few times, before the
    // request is given up and why is logged. Retry is then unavailable; the message can still be sent again.
    const attempt = (left: number): void => {
      void Promise.resolve(
        catalog.releaseRetry?.(handoff.sourceSessionId, handoff.handoffId, original),
      ).catch((error: unknown) => {
        if (left > 0) {
          setTimeout(() => attempt(left - 1), RELEASE_RETRY_DELAY_MS);
          return;
        }
        host.log.emit({
          severityText: "ERROR",
          body: "retry-on reservation not released; the source's Retry stays unavailable",
          attributes: {
            "session.id": handoff.sourceSessionId,
            "handoff.id": handoff.handoffId,
            error: error instanceof Error ? error.message : String(error),
          },
        });
      });
    };
    attempt(RELEASE_RETRY_ATTEMPTS - 1);
  };
  const release = () => {
    // Fail closed: a destination that exists but whose link could not be
    // stored keeps its key here, so a retry still finds it rather than
    // starting a second one. It lasts as long as the process does.
    if (entry.sessionId && !recorded) return;
    coordinator.releaseHandoff(handoff.handoffId, entry);
  };
  try {
    const sourceBackendId = catalog.getStoredBackendId(handoff.sourceSessionId);
    // A source outside the caller's account is refused as an unknown one: nothing is read or linked (#5931).
    if (!sourceBackendId || !mayActOnSession(host, handoff.sourceSessionId, principalId))
      return refuse(host, ws, msg, UNKNOWN_SOURCE);
    // A source whose own link no write recorded holds Google data no mark says yet (#5612 part A2's review F2).
    const unlinked = await refuseUnlinkedHandoff(host, handoff.sourceSessionId);
    if (unlinked) return refuse(host, ws, msg, unlinked.message);
    const providers = await host.registry.listAllProviders();
    const destination = msg.providerId
      ? providers.find((profile) => profile.id === msg.providerId)
      : undefined;
    const backend = destination
      ? await host.registry.getBackendForProfile(destination.id)
      : undefined;
    if (!destination || !backend) return refuse(host, ws, msg, "Choose an available profile.");
    // Before any reference is read, as for a message with files (#4502); a handoff keeps its one code.
    if (handoff.references.length || handoff.attachmentRefs?.length || retryOf !== undefined) {
      const refused = await privateStateAdmissionFailure(host);
      if (refused) return refuse(host, ws, msg, refused.message, refused.failure);
    }
    const references = [...new Set(handoff.references)].slice(0, HANDOFF_MAX_REFERENCES);
    const checked = await checkHandoffReferences(host.brainPath, references);
    const blocked = checked.filter((reference) => reference.state !== "readable");
    if (blocked.length) {
      return refuse(
        host,
        ws,
        msg,
        `Not readable by ${backend.id}: ${blocked.map((reference) => reference.path).join(", ")}. Remove it and try again.`,
      );
    }
    // The retained failed request a Retry-on carries (#5692), read as Retry reads it: its own turn, its own
    // principal. It is reserved only once everything below has been checked, and nothing reads it from the client.
    let retained: RetainedRetry | null = null;
    let trackFiles: SharedFileMeta[] | undefined;
    if (retryOf !== undefined) {
      await catalog.settled?.();
      if (destination.id === catalog.getStoredProviderId(handoff.sourceSessionId))
        return refuse(host, ws, msg, "Use Retry to send it again on the same profile.");
      retained = catalog.peekRetry!(handoff.sourceSessionId);
      if (!retained || retained.turnId !== retryOf || retained.principalId !== principalId)
        return refuse(host, ws, msg, RETRY_UNAVAILABLE);
      if (retained.request.files?.length) {
        try {
          trackFiles = await resolveChatFiles(host.brainPath, retained.request.files);
        } catch {
          return refuse(
            host,
            ws,
            msg,
            "An original file is unavailable. Attach it again in a new message.",
          );
        }
        if (trackFiles.length && !retained.prompt.includes(withTrackFiles("", trackFiles)))
          return refuse(
            host,
            ws,
            msg,
            "An original track changed. Start a new message with the current file instead.",
          );
      }
    }
    // The source's checked originals and the retained request's own, each once.
    const carriedRefs = [
      ...(handoff.attachmentRefs ?? []),
      ...(retained?.request.attachmentRefs ?? []).filter(
        (ref) => !handoff.attachmentRefs?.some((own) => own.fileId === ref.fileId),
      ),
    ];
    // The source's originals, checked against the source and this principal, then admitted as the destination
    // would admit a composer attachment. Nothing is created when one fails.
    let attachmentFiles: MessageAttachment[];
    try {
      attachmentFiles = await resolveCarriedAttachments({
        brainRoot: host.brainPath,
        store: host.attachmentLimits ? (host.drafts ?? undefined) : undefined,
        refs: carriedRefs,
        sourceSessionId: handoff.sourceSessionId,
        principalId,
        destinationBackendId: backend.id,
        restore: (fileIds) => restoreCarriedReferences(host, handoff.sourceSessionId, fileIds),
      });
    } catch (error) {
      return refuse(
        host,
        ws,
        msg,
        error instanceof Error ? error.message : "The attached files couldn't be checked.",
      );
    }
    // A retained request's image originals went with their frames: they keep doing so (#5692), and only the rest
    // travel frameless as carried originals do.
    const frames = retained?.request.attachments ?? [];
    if (frames.length) attachmentFiles = attachmentFiles.map((file) => withFrames(file, frames));
    // Image frames go only to a backend that takes them: it would drop them after the request was consumed.
    if (retained?.request.attachments?.length && !backend.capabilities.attachments)
      return refuse(
        host,
        ws,
        msg,
        `${backend.id} can't take this message's images. Choose another profile.`,
      );
    // One message envelope, as a composer message has (#5692): the checked originals, the retained request's own,
    // its track files and its frames that no original charges.
    if (retained) {
      const uncharged = frames.filter((image) => !image.fileId);
      const bytes =
        (trackFiles ?? []).reduce((n, f) => n + f.bytes, 0) +
        envelopeBytes(attachmentFiles) +
        uncharged.reduce((n, f) => n + estimateDecodedBase64Bytes(f.data), 0);
      if (
        (trackFiles?.length ?? 0) + attachmentFiles.length + uncharged.length > SHARE_MAX_FILES ||
        bytes > SHARE_MAX_TOTAL_BYTES
      )
        return refuse(
          host,
          ws,
          msg,
          "The attached files and the message's own are more than one message takes. Uncheck some.",
        );
    }
    // Where the source stood, so its forward marker keeps its place as the
    // source continues. Unreadable history is not a reason to refuse.
    let sourceTurns: number | null = null;
    /** Every user message the source replays is the retained request, or a Retry of it. */
    let onlyRequest = false;
    try {
      const sourceBackend = await host.registry.getBackendForSession(sourceBackendId);
      const history = await sourceBackend.getHistory(handoff.sourceSessionId);
      await host.historySettled();
      const prepared = host.prepareHistory(handoff.sourceSessionId, history);
      const asks = prepared.filter((message) => message.role === "user");
      sourceTurns = asks.length;
      // The same request every time, and never answered: an answered turn makes even the same words a new request.
      // An empty text (images only) is no identity, so it is proven only once.
      onlyRequest =
        retained !== null &&
        asks.length > 0 &&
        (retained.request.text.trim() !== "" || asks.length === 1) &&
        asks.every((message) => message.content === retained!.request.text) &&
        earlierTurnsUnanswered(prepared);
    } catch {
      /* the marker goes at the end */
    }
    // Only a chat's first message goes over verbatim: any later one needs the earlier chat's context reviewed. Proven
    // by content, never by a count: a transcript may merge consecutive messages into one row, and the host's own
    // record of what was sent must hold nothing else either.
    let recordedOther = true;
    try {
      recordedOther = retained
        ? (catalog.recordsOtherText?.(handoff.sourceSessionId, retained.request.text) ?? true)
        : true;
    } catch {
      /* unreadable: not proven first */
    }
    if (verbatim && (!onlyRequest || recordedOther))
      return refuse(host, ws, msg, HANDOFF_RETRY_NOT_FIRST);
    if (!connection.authorization.valid) return;
    // The text the destination's first message carries: the reviewed handoff, then the retained request after it.
    const handoffText = composeHandoffText(msg.text, references);
    // A first message that was itself a handoff (a chained Retry-on) keeps its shape: a reviewed handoff stays a card,
    // and a Retry-on's first message keeps where its own request starts. Only the user's own text is a plain message.
    // A reviewed handoff's offset is its whole text: no request of the user's follows it, so it renders as its card,
    // and its send time is still recorded with it.
    let chainedOffset = 0;
    if (verbatim && retained?.request.source === "handoff") {
      let chained: { offset: number } | null;
      try {
        chained = catalog.retriedMessage?.(handoff.sourceSessionId, retained.turnId) ?? null;
      } catch {
        return refuse(host, ws, msg, "The server couldn't check the original message. Try again.");
      }
      chainedOffset = chained ? chained.offset : retained.request.text.length;
    }
    const composed = retained
      ? verbatim
        ? { text: retained.request.text, offset: chainedOffset }
        : composeRetriedHandoffText(handoffText, retained.request.text)
      : { text: handoffText, offset: 0 };
    // A first message longer than any message may be could never be retained or retried itself.
    if (composed.text.length > MAX_PROMPT_CHARS)
      return refuse(
        host,
        ws,
        msg,
        "The handoff and the message together are longer than one message takes. Shorten the handoff.",
      );
    if (retained) {
      // Consumed here, exactly once across Retry and Retry-on, with the handoff key as its request id.
      reserved = await catalog.reserveRetry!(
        handoff.sourceSessionId,
        retained.turnId,
        handoff.handoffId,
        principalId,
        retained.prompt,
      );
      if (reserved.receipt.state !== "accepted" || !reserved.original) {
        const message = reserved.receipt.message ?? RETRY_UNAVAILABLE;
        reserved = undefined;
        return refuse(host, ws, msg, message);
      }
      if (!connection.authorization.valid) {
        releaseReservation();
        return;
      }
    }
    // A host that began shutting down while the reservation committed starts no turn and runs no settle hook: the
    // request is given back here. Nothing is awaited from here to the turn's start, so this is the last word.
    if (reserved && host.closing) {
      releaseReservation();
      return refuse(host, ws, msg, "The server is shutting down. Try again once it is back.");
    }
    // What the destination inherits, read now: every write of its link records this, never the source's rows later.
    const inherited = handoffProvenance(host, handoff.sourceSessionId);
    handedOver = true;
    const sentAt = retained ? retained.sentAt : msg.sentAt;
    await handleChatMessage(host, ws, {
      authorization: connection.authorization,
      text: composed.text,
      // The retained image frames go as they were sent; their originals then travel with them (`inline`).
      attachments: retained?.request.attachments ?? [],
      ...(trackFiles?.length ? { files: trackFiles } : {}),
      ...(attachmentFiles.length ? { attachmentFiles } : {}),
      ...(retained
        ? {
            // Delivered late: the destination's turn is a retry of the original (#5713), never stamped now.
            isRetry: true,
            retried: {
              offset: composed.offset,
              ...(retained.sentAt !== undefined ? { sentAt: retained.sentAt } : {}),
            },
          }
        : {}),
      providerId: destination.id,
      // The destination is a new conversation: it takes the requested speed (#4310).
      ...(msg.outputSpeed ? { outputSpeed: msg.outputSpeed } : {}),
      source: "handoff",
      ...(msg.client ? { client: msg.client } : {}),
      ...(sentAt !== undefined ? { sentAt } : {}),
      ...(msg.requestId ? { requestId: msg.requestId } : {}),
      ...(msg.draftId ? { draftId: msg.draftId } : {}),
      ...((msg.thinkingLevel ?? retained?.request.thinkingLevel) !== undefined
        ? { thinkingLevel: msg.thinkingLevel ?? retained?.request.thinkingLevel }
        : {}),
      handoffHooks: {
        sourceSessionId: handoff.sourceSessionId,
        onNamed: (sessionId) => {
          entry.sessionId = sessionId;
          // A question the source deferred does not move with it (#5691): its card ends there.
          coordinator.endAwaitingAsks(handoff.sourceSessionId);
          // The destination's own message references, so its turns may read the originals it was sent, and a
          // deleted source no longer protects them (#5708). Submitted before any tool call can ask for a read; a
          // read or Retry that finds one missing writes it again first (`restoreCarriedReferences`).
          if (attachmentFiles.length)
            void carryAttachments(host, handoff.sourceSessionId, sessionId, attachmentFiles);
          // The key stays held until the link commits (#2850): until then a
          // retry finds this destination here rather than in the catalog.
          // The destination's later turns wait for the link and the source's
          // Google marks it carries, and are refused while no write has
          // recorded them, each retrying it first (#5612 item 16,
          // `refuseUnlinkedHandoff`).
          const onRecorded = () => {
            recorded = true;
            if (settled) release();
          };
          const written = {
            handoffId: handoff.handoffId,
            sourceSessionId: handoff.sourceSessionId,
            sourceTurns,
            inherited,
          };
          const link: HandoffLink = {
            ...written,
            onRecorded,
            recorded: writeHandoffLink(host, sessionId, written),
          };
          coordinator.holdHandoffLink(sessionId, link);
          void link.recorded.then((stored) => {
            if (stored) {
              // A retry may hold this destination by now: any write of this handoff records the same link.
              const held = coordinator.handoffLinks.get(sessionId);
              if (held?.handoffId === handoff.handoffId)
                coordinator.releaseHandoffLink(sessionId, held);
              onRecorded();
              return;
            }
            host.log.emit({
              severityText: "WARN",
              body: "handoff link not recorded; the destination's turns are refused until a retry records it",
              attributes: { "session.id": sessionId, "handoff.id": handoff.handoffId },
            });
          });
        },
        onSettled: () => {
          settled = true;
          // Refused before a destination existed: the source's Retry, or another Retry-on, still works (#5692).
          releaseReservation();
          release();
        },
      },
    });
  } catch (err) {
    releaseReservation();
    if (!handedOver)
      refuse(
        host,
        ws,
        msg,
        err instanceof Error ? err.message : "The new chat couldn't be started.",
      );
    else
      host.log.emit({
        severityText: "ERROR",
        body: "handoff creation failed",
        attributes: {
          "handoff.id": handoff.handoffId,
          error: err instanceof Error ? err.message : String(err),
        },
      });
  } finally {
    if (!handedOver) release();
  }
}

/**
 * Answer what became of a handoff key, without creating anything. Another account's key is answered as an unknown
 * one (#5939).
 */
export function handoffStatus(
  host: WsHost,
  ws: WSContext,
  handoffId: string,
  principalId: string,
): void {
  let sessionId: string | null = null;
  try {
    sessionId = host.catalog.findHandoff?.(handoffId) ?? null;
  } catch {
    /* unreadable: fall through to the in-memory answer */
  }
  let pending = host.coordinator.handoffs.get(handoffId);
  sessionId ??= pending?.sessionId ?? null;
  if (!handoffIsCallers(host, sessionId, pending, principalId)) {
    sessionId = null;
    pending = undefined;
  }
  host.sendMessage(ws, {
    type: "handoff_receipt",
    handoffId,
    state: sessionId ? "created" : pending ? "pending" : "none",
    ...(sessionId ? { sessionId } : {}),
  });
}

/**
 * The replayed history up to, not including, its (turns + 1)th user message:
 * the snapshot boundary, counted the way a live view and a replay agree.
 */
export function throughTurns(
  messages: readonly SessionHistoryMessage[],
  turns: number,
): SessionHistoryMessage[] {
  let seen = 0;
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]!.role === "user" && ++seen > turns) return messages.slice(0, index);
  }
  return [...messages];
}

/** The prompt the summarizer reads: the snapshot as a plain transcript, newest kept. */
function handoffTranscript(
  messages: readonly SessionHistoryMessage[],
  budget = HANDOFF_TRANSCRIPT_BUDGET_CHARS,
): string {
  const lines: string[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    const content = message.content.trim();
    if (!content) continue;
    const line = `${message.role === "user" ? "User" : "Assistant"}: ${content}`;
    if (used + line.length > budget) {
      if (lines.length === 0) lines.unshift(line.slice(line.length - budget));
      break;
    }
    lines.unshift(line);
    used += line.length + 2;
  }
  return lines.join("\n\n");
}

/**
 * Abort every preparation a closing connection started; nobody can read
 * their result. The slot stays occupied until `prepareHandoff` has seen the
 * backend unwind, so reconnecting cannot stack runs past the cap.
 */
export function abortHandoffPreparations(host: WsHost, owner: unknown): void {
  for (const preparation of host.coordinator.handoffPreparations.values()) {
    if (preparation.owner === owner) preparation.abort.abort();
  }
}

export function cancelHandoffPreparation(host: WsHost, handoffId: string, owner: unknown): void {
  const preparation = host.coordinator.handoffPreparations.get(handoffId);
  if (preparation && preparation.owner === owner) preparation.abort.abort();
}

/**
 * Draft a handoff summary with one run on the source session's backend.
 * Never throws; the requesting connection always gets one `handoff_draft`.
 */
export async function prepareHandoff(
  host: WsHost,
  ws: WSContext,
  msg: ClientHandoffPrepare,
  connection: ConnectionState,
): Promise<void> {
  const { coordinator, catalog } = host;
  let failureReason: string | undefined;
  const answer = (
    frame: Omit<Extract<ServerMessage, { type: "handoff_draft" }>, "type" | "handoffId">,
  ) => {
    if (frame.state === "failed") failureReason = frame.message;
    if (!connection.closed)
      host.sendMessage(ws, { type: "handoff_draft", handoffId: msg.handoffId, ...frame });
  };
  if (coordinator.handoffPreparations.has(msg.handoffId)) {
    return answer({
      state: "failed",
      message: "A summary for this handoff is already being drafted.",
    });
  }
  const sourceBackendId = catalog.getStoredBackendId(msg.sourceSessionId);
  // A source outside the caller's account is answered as an unknown one: its history is never read (#5931).
  if (
    !sourceBackendId ||
    !mayActOnSession(host, msg.sourceSessionId, connection.authorization.principalId)
  )
    return answer({ state: "failed", message: "This chat isn't known to this server." });
  if (coordinator.activeRuns() >= host.maxConcurrentSessions()) {
    return answer({ state: "failed", message: "The server is busy, so no summary was drafted." });
  }
  const abort = new AbortController();
  coordinator.registerHandoffPreparation(msg.handoffId, { abort, owner: connection });
  const releaseAuthorization = connection.authorization.retain();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, HANDOFF_PREPARATION_TIMEOUT_MS);
  let recorder: TurnRecorder | undefined;
  let workerHostQualification: WorkerHostQualificationHandoff | undefined;
  /** What the run's Activity records in place of the reason its client is told, when that is the backend's own text. */
  let recordedReason: string | undefined;
  let outcome: "success" | "error" | "cancelled" | "timeout" = "error";
  try {
    const backend = await host.registry.getBackendForSession(sourceBackendId);
    if (backend.capabilities.autonomous !== true) {
      return answer({
        state: "failed",
        message: `${backend.id} can't draft a summary on this server.`,
      });
    }
    const runId = crypto.randomUUID();
    if (backend.id === "claude") {
      const qualified = await requireWorkerHostRecordedForTurn(
        host.brainPath ?? process.cwd(),
        "ordinary",
        host.activity?.runtime,
        {
          turnId: runId,
          signal: abort.signal,
          state: { identitySentinelDirectory: host.identitySentinelDirectory },
        },
      );
      workerHostQualification = qualified.handoff;
    } else {
      await requireWorkerHostRecorded(
        host.brainPath ?? process.cwd(),
        "ordinary",
        host.activity?.runtime,
        { identitySentinelDirectory: host.identitySentinelDirectory },
      );
    }
    // A source that is a destination whose link no write recorded holds Google data no mark says yet (#5612 part
    // A2's review F2): the link is retried, and the summary refused while it still is not recorded.
    const unlinked = await refuseUnlinkedHandoff(host, msg.sourceSessionId, abort.signal);
    if (unlinked) return answer({ state: "failed", message: unlinked.message });
    // The summary run has no proven recipient, so the policy hides every
    // provider folder from it. A chat not born with them hidden may hold what
    // an earlier turn read there (#2726): refused before its history is read.
    if (await host.governedTurns?.unprovenHistory(msg.sourceSessionId)) {
      return answer({
        state: "failed",
        message:
          "This chat can't be summarized: the governance policy's provider rules hide folders from the summary run, " +
          "and the server can't show that this chat kept them hidden from every turn. Start a new conversation instead; this one is kept unchanged.",
      });
    }
    // The summary run is not on a turn's inference relay, so no model provider can be named for the Google results
    // the chat holds (#5547): the host's one check refuses it before its history is read, and records why.
    const googleRefused = async () =>
      !!host.googleHistory &&
      !!(await host.googleHistory.admit(
        {
          turnId: runId,
          principalId: connection.authorization.principalId,
          sessionId: () => msg.sourceSessionId,
          posture: "interactive",
          signal: abort.signal,
          policy: () => null,
          routing: async () => "recipient_unproven" as const,
          tainted: () => true,
          trainingRecipient: () => null,
        },
        [msg.sourceSessionId],
      ));
    const GOOGLE_REFUSED =
      "This chat holds Google results, and the summary run's model provider can't be named, so the owner's " +
      "confirmation that it does not train on their data can't apply to it. Write the handoff summary yourself; this chat is kept unchanged.";
    if (await googleRefused()) return answer({ state: "failed", message: GOOGLE_REFUSED });
    let history: SessionHistoryMessage[];
    try {
      const replayed = await backend.getHistory(msg.sourceSessionId);
      await host.historySettled();
      history = host.prepareHistory(msg.sourceSessionId, replayed);
    } catch {
      return answer({ state: "failed", message: "Couldn't load this chat's history." });
    }
    const transcript = handoffTranscript(throughTurns(history, msg.turns));
    if (!transcript)
      return answer({
        state: "failed",
        message: "There is nothing in this chat to summarize yet.",
      });
    // The summary run is not on a turn's inference relay, so no recipient is
    // proven for it; a chat that showed provider folders keeps them (#2695).
    const shown = [
      ...new Set(
        ((await host.governedTurns?.exposures([msg.sourceSessionId])) ?? []).map(
          (exposure) => exposure.recipient,
        ),
      ),
    ].sort();
    if (shown.length)
      return answer({
        state: "failed",
        message: `This chat showed folders that the governance policy reserves for ${shown.join(", ")}, so it can't be summarized on a route that can't be proven to reach the same provider. Write the handoff summary yourself.`,
      });
    const profileId = catalog.getStoredProviderId(msg.sourceSessionId) ?? undefined;
    const billing = await resolveRunBilling(host.registry, backend.id, profileId);
    // Again, once the transcript is captured and immediately before the run starts (#5547 review F2): a source turn
    // still running may have received its first Google result while the history was read. Nothing is awaited
    // between this and the run.
    if (await googleRefused()) return answer({ state: "failed", message: GOOGLE_REFUSED });
    recorder = host.activity
      ? createTurnRecorder(
          {
            store: host.activity.store,
            ...(host.activity.runtime ? { runtime: host.activity.runtime } : {}),
            ...(host.activity.governance ? { governance: host.activity.governance } : {}),
            onWrite: () => host.activity!.stream.pump(),
            log: host.log,
            // The source chat's Google mark, read as every turn's recorder reads it (#5537, #5612 item 7).
            ...(host.activity.governanceDb ? { governanceDb: host.activity.governanceDb } : {}),
            ...(host.activity.governanceWrites
              ? { governanceWrites: host.activity.governanceWrites }
              : {}),
          },
          {
            turnId: runId,
            sessionId: msg.sourceSessionId,
            principalId: connection.authorization.principalId,
            name: HANDOFF_PREPARATION_RUN_NAME,
            ...billing,
          },
        )
      : undefined;
    let text = "";
    let costUsd: number | undefined;
    let failed: string | undefined;
    const bridge: BackendBridge = {
      emit: (frame) => {
        if (frame.type === "session_info") return; // nonpersistent: never a session
        recorder?.observeFrame(hostToolFrame(frame, backend.bridgeToolPrefix));
        if (frame.type === "text_delta") text += frame.text;
        if (frame.type === "result") {
          if (typeof frame.costUsd === "number") costUsd = frame.costUsd;
          if (frame.outcome === "error" || (frame.outcome === undefined && frame.isError))
            failed = frame.failure?.message ?? "The summary run failed.";
        }
        if (frame.type === "error") failed = frame.message;
      },
      activity: (event) => recorder?.observeActivity(event),
      // Toolless by construction; anything that asks is refused, never parked.
      checkpointPermission: () => {},
      requestPermission: async () => ({
        behavior: "deny",
        message: "A handoff summary uses no tools.",
      }),
      askUser: async () => {
        throw new Error("A handoff summary asks no questions.");
      },
    };
    // The last await (the Google check after billing) is behind us: revocation,
    // expiry or a stop that landed during it must keep the model from starting at all.
    host.expireAuthorizationContexts();
    if (!connection.authorization.valid) {
      outcome = "cancelled";
      return;
    }
    if (abort.signal.aborted) {
      outcome = "cancelled";
      return answer({ state: "cancelled" });
    }
    try {
      await backend.startTurn({
        prompt: `Summarize this conversation for the handoff.\n\n<conversation>\n${transcript}\n</conversation>`,
        ...(profileId ? { profileId } : {}),
        signal: abort.signal,
        bridge,
        turnId: runId,
        ...(workerHostQualification ? { workerHostQualification } : {}),
        autonomous: {
          origin: "autonomous",
          persistence: "none",
          allowedTools: [],
          systemPromptAppend: SUMMARY_SYSTEM_PROMPT,
        },
        enforceAllowedTools: true,
        noGrantSurface: true,
      });
    } catch (err) {
      failed ??= err instanceof Error ? err.message : String(err);
    }
    if (costUsd !== undefined) catalog.addSessionCost?.(msg.sourceSessionId, costUsd);
    if (abort.signal.aborted) {
      outcome = timedOut ? "timeout" : "cancelled";
      return answer(
        timedOut
          ? {
              state: "failed",
              runId,
              message: "The summary took too long.",
              ...(costUsd !== undefined ? { costUsd } : {}),
            }
          : { state: "cancelled", runId, ...(costUsd !== undefined ? { costUsd } : {}) },
      );
    }
    // A question the source still awaits an answer to does not move with the
    // handoff (#5691): the draft says so, in fixed words that quote nothing.
    const unanswered = coordinator
      .awaitingAsks()
      .some((awaiting) => awaiting.sessionId === msg.sourceSessionId);
    const note = unanswered ? `\n\n${HANDOFF_UNANSWERED_NOTE}` : "";
    const summary = text.trim()
      ? `${text.trim().slice(0, HANDOFF_MAX_CHARS - note.length)}${note}`
      : "";
    if (failed || !summary) {
      outcome = "error";
      // `failed` is the backend's own text, which can repeat what the model read: a source chat that holds Google
      // data keeps the host's fixed reason in Activity, never that text (#5537's rule, #5612 item 7). Its client is
      // still told what the backend said.
      if (failed !== undefined && recorder?.holdsGoogleData())
        recordedReason = GOOGLE_CHAT_RUN_ERROR_REASON;
      return answer({
        state: "failed",
        runId,
        message: failed ?? "The summary came back empty.",
        ...(costUsd !== undefined ? { costUsd } : {}),
      });
    }
    outcome = "success";
    return answer({
      state: "ready",
      text: summary,
      runId,
      ...(costUsd !== undefined ? { costUsd } : {}),
    });
  } catch (err) {
    answer({
      state: "failed",
      message: err instanceof Error ? err.message : "The summary couldn't be drafted.",
    });
  } finally {
    workerHostQualification?.invalidate();
    clearTimeout(timer);
    recorder?.finish(outcome, recordedReason ?? failureReason);
    releaseAuthorization();
    coordinator.releaseHandoffPreparation(msg.handoffId, abort);
  }
}
