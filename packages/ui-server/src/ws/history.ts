import { createHash } from "node:crypto";
import type {
  ClientSessionResume,
  ContextSizeObservation,
  SessionHistoryMessage,
  StateRoomObservation,
} from "@schlessera/brain-ui-sdk/protocol";
import { type WSContext, sendTo } from "./clients.js";
import { HISTORY_CHUNK_BYTES, jsonBytes, shrinkForReplication } from "./shrink.js";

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
  const bounded = (index: number) => shrinkForReplication(messages[index]!, HISTORY_CHUNK_BYTES);
  function proof(start: number) {
    const hash = createHash("sha256").update(
      JSON.stringify([owner, sessionId, start, totalMessages]),
    );
    for (let i = start; i < totalMessages; i++) hash.update(JSON.stringify(bounded(i)));
    return hash.digest("hex");
  }
  const prepend =
    totalMessages >= 300 &&
    beforeIndex !== undefined &&
    beforeIndex < totalMessages &&
    rangeDigest !== undefined &&
    rangeDigest === proof(beforeIndex);
  const end = prepend ? beforeIndex : totalMessages;
  const startIndex =
    totalMessages >= 300 && (prepend || beforeIndex === undefined) ? Math.max(0, end - limit) : 0;
  return {
    end,
    fields: {
      pageId,
      mode: prepend ? ("prepend" as const) : ("replace" as const),
      startIndex,
      totalMessages,
      hasMore: startIndex > 0,
      ...(startIndex ? { rangeDigest: proof(startIndex) } : {}),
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
 * text is withheld rather than sent cut (#4652, `shrinkForReplication`).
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
  let batch: SessionHistoryMessage[] = [];
  let batchBytes = 0;
  let isFirst = true;
  const flush = () => {
    sendTo(ws, {
      type: "session_history",
      sessionId,
      messages: batch,
      ...(page ? { ...page.fields, chunkIndex } : {}),
      ...(isFirst && stateRoom ? { stateRoom } : {}),
      ...(isFirst && contextSize ? { contextSize } : {}),
      ...(isFirst ? {} : { append: true }),
    });
    chunkIndex += batch.length;
    isFirst = false;
    batch = [];
    batchBytes = 0;
  };

  for (let i = chunkIndex; i < (page?.end ?? messages.length); i++) {
    const original = messages[i]!;
    // Reserve the frame wrapper separately: bounding a message to the entire
    // frame cap caused sendTo to shrink its parent history array a second time.
    const message = shrinkForReplication(original, HISTORY_CHUNK_BYTES);
    const size = jsonBytes(message) + 1; // comma between messages
    if (batch.length > 0 && batchBytes + size > HISTORY_CHUNK_BYTES) flush();
    batch.push(message);
    batchBytes += size;
  }
  flush();
}
