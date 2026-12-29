import type {
  ContextSizeObservation,
  SessionHistoryMessage,
  StateRoomObservation,
} from "@schlessera/brain-ui-sdk/protocol";
import { type WSContext, sendSerialized } from "./clients.js";
import { HISTORY_CHUNK_BYTES, MAX_WS_MESSAGE_BYTES, shrinkAndSerialize } from "./shrink.js";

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
): void {
  // Its age on the host's clock as it is sent, so a client can place it on its own (#5695).
  if (contextSize)
    contextSize = { ...contextSize, ageMs: Math.max(0, Date.now() - contextSize.observedAt) };
  let batch: ReturnType<typeof shrinkAndSerialize<SessionHistoryMessage>>[] = [];
  let batchBytes = 2; // The empty messages array, including its brackets.
  // Reserve the entire envelope first. Exceptional metadata leaves a
  // smaller per-message shrink budget, without clipping a whole batch of
  // otherwise representable messages or losing the first frame's metadata.
  const envelope = (first: boolean) =>
    shrinkAndSerialize({
      type: "session_history" as const,
      sessionId,
      messages: [] as SessionHistoryMessage[],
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
      () => ',"messages":[' + batch.map((m) => m.json).join(",") + "]",
    );
    sendSerialized(ws, { json, bytes: frame.bytes - 2 + batchBytes });
    batch = [];
    batchBytes = 2;
  };

  for (const original of messages) {
    let message = shrinkAndSerialize(original, HISTORY_CHUNK_BYTES - 2);
    if (batch.length && batchBytes + 1 + message.bytes > limit()) {
      flush();
      frame = envelope(false);
    }
    if (message.bytes + 2 > limit() && limit() < HISTORY_CHUNK_BYTES)
      message = shrinkAndSerialize(original, limit() - 2);
    if (message.bytes + 2 > limit()) throw new RangeError("History message exceeds byte limit");
    batchBytes += message.bytes + (batch.length ? 1 : 0);
    batch.push(message);
  }
  flush();
}
