import { createHash } from "node:crypto";
import type {
  ClientSessionResume,
  ContextSizeObservation,
  SessionHistoryMessage,
  StateRoomObservation,
} from "@schlessera/brain-ui-sdk/protocol";
import { type WSContext, sendSerialized } from "./clients.js";
import { HISTORY_CHUNK_BYTES, MAX_WS_MESSAGE_BYTES, shrinkAndSerialize } from "./shrink.js";

// A cursor only attests the exact bounded suffix already sent to this
// account. A fresh publication may have changed any row within that range.
function historyPage(
  messages: SessionHistoryMessage[],
  sessionId: string,
  owner: string | null,
  request: ClientSessionResume,
) {
  const { limit, pageId, beforeIndex, rangeDigest } = request;
  if (!limit || !pageId) return;
  const totalMessages = messages.length;
  const older = beforeIndex !== undefined;
  const candidateEnd = beforeIndex ?? totalMessages;
  const validRange =
    totalMessages >= 300 && (!older || (beforeIndex < totalMessages && rangeDigest !== undefined));
  const candidateStart = validRange ? Math.max(0, candidateEnd - limit) : 0;
  const proof = (start: number) =>
    createHash("sha256").update(JSON.stringify([owner, sessionId, start, totalMessages]));
  const previous = validRange && older ? proof(beforeIndex) : undefined;
  const next = candidateStart ? proof(candidateStart) : undefined;
  // Verify the published suffix and build its replacement in one pass. Keep
  // only the page being sent, bounded even when all 100 rows are near the
  // message limit. Exceptional pages remeasure the overflow as they stream.
  const measured = new Map<number, { json: string; bytes: number }>();
  let remaining = 4 * HISTORY_CHUNK_BYTES;
  if (next || previous) {
    for (let i = next ? candidateStart : candidateEnd; i < totalMessages; i++) {
      const { json, bytes } = shrinkAndSerialize(messages[i]!, HISTORY_CHUNK_BYTES - 2);
      if (i >= candidateEnd) previous?.update(json);
      else if (bytes <= remaining) {
        measured.set(i, { json, bytes });
        remaining -= bytes;
      }
      next?.update(json);
    }
  }
  const prepend = previous !== undefined && previous.digest("hex") === rangeDigest;
  const end = prepend ? candidateEnd : totalMessages;
  const startIndex = older && !prepend ? 0 : candidateStart;
  return {
    end,
    measured,
    fields: {
      pageId,
      mode: prepend ? ("prepend" as const) : ("replace" as const),
      startIndex,
      totalMessages,
      hasMore: startIndex > 0,
      ...(startIndex ? { rangeDigest: next!.digest("hex") } : {}),
    },
  };
}

/**
 * Send a structured history to one socket as one or more `session_history`
 * frames. Each message is size-bounded, then batched into byte-limited chunks
 * so no single frame exceeds the socket's per-message limit (which would drop
 * the connection and wedge the reconnect loop). The first frame replaces the
 * client transcript; continuation frames carry `append: true`. An empty
 * history still emits one (empty, replacing) frame so the client settles.
 * A tool output the bound cut is marked `outputCut`, and one that was a JSON
 * text is withheld rather than sent cut (#4652, `shrinkAndSerialize`).
 * `messages` is the backend's record and is never written.
 *
 * Every frame carries `sessionId` so a client with multiple sessions open can
 * demux it: a history load for a background session must never replace the
 * transcript in view (a reconnect or an out-of-order getHistory otherwise
 * silently overwrites the wrong pane).
 */
export function sendSessionHistory(
  ws: WSContext,
  sessionId: string,
  messages: SessionHistoryMessage[],
  stateRoom?: StateRoomObservation,
  contextSize?: ContextSizeObservation,
  request?: ClientSessionResume,
  owner: string | null = null,
): void {
  // Its age on the host's clock as it is sent, so a client can place it on its own (#5695).
  if (contextSize)
    contextSize = { ...contextSize, ageMs: Math.max(0, Date.now() - contextSize.observedAt) };
  const page = request && historyPage(messages, sessionId, owner, request);
  let chunkIndex = page?.fields.startIndex ?? 0;
  let batch: string[] = [];
  let batchBytes = 2; // The empty messages array, including its brackets.
  // Reserve the entire envelope first. Exceptional metadata leaves a
  // smaller per-message shrink budget, without clipping a whole batch of
  // otherwise representable messages or losing the first frame's metadata.
  const envelope = (first: boolean) =>
    shrinkAndSerialize({
      type: "session_history" as const,
      sessionId,
      messages: [] as SessionHistoryMessage[],
      ...(page ? { ...page.fields, chunkIndex } : {}),
      ...(first && stateRoom ? { stateRoom } : {}),
      ...(first && contextSize ? { contextSize } : {}),
      ...(first ? {} : { append: true }),
    });
  let frame = envelope(true);
  const limit = () => Math.min(HISTORY_CHUNK_BYTES, MAX_WS_MESSAGE_BYTES - frame.bytes + 2);
  const flush = () => {
    // A quoted property delimiter cannot occur unescaped inside a JSON
    // string. Use a function replacement so dollar sequences stay literal.
    const json = frame.json.replace(
      ',"messages":[]',
      () => ',"messages":[' + batch.join(",") + "]",
    );
    sendSerialized(ws, { json, bytes: frame.bytes - 2 + batchBytes });
    chunkIndex += batch.length;
    batch = [];
    batchBytes = 2;
  };

  for (let i = chunkIndex; i < (page?.end ?? messages.length); i++) {
    const original = messages[i]!;
    let message = page?.measured.get(i) ?? shrinkAndSerialize(original, HISTORY_CHUNK_BYTES - 2);
    if (batch.length && batchBytes + 1 + message.bytes > limit()) {
      flush();
      frame = envelope(false);
    }
    if (message.bytes + 2 > limit() && limit() < HISTORY_CHUNK_BYTES)
      message = shrinkAndSerialize(original, limit() - 2);
    if (message.bytes + 2 > limit()) throw new RangeError("History message exceeds byte limit");
    batchBytes += message.bytes + (batch.length ? 1 : 0);
    batch.push(message.json);
  }
  flush();
}
