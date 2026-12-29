import { createHash } from "node:crypto";
import {
  type ClientSessionResume,
  compactHistoryRow,
  type ContextSizeObservation,
  historyDigestRow,
  historyDigestSession,
  type SessionHistoryMessage,
  type StateRoomObservation,
} from "@schlessera/brain-ui-sdk/protocol";
import { forgetJournal, type WSContext, sendSerialized } from "./clients.js";
import { HISTORY_CHUNK_BYTES, MAX_WS_MESSAGE_BYTES, shrinkAndSerialize } from "./shrink.js";

type EncodedRow = ReturnType<typeof shrinkAndSerialize<SessionHistoryMessage>>;

/** The row's compact encoding, when it has one: the parts it repeats are the bounded row's own. */
function compactRow(row: EncodedRow): EncodedRow {
  const compact = compactHistoryRow(row.value);
  if (compact === row.value) return row;
  const json = JSON.stringify(compact);
  return { value: row.value, json, bytes: Buffer.byteLength(json) };
}

/**
 * What an opted-in client gets instead of a plain full replay (#6277): the
 * digest of the whole bounded transcript and, when the rows it offered are
 * exactly the first `sinceIndex` of it, only the rows after them. Every row
 * takes part, so an edit anywhere in the offered prefix is a full replay.
 */
function incrementalReply(
  sessionId: string,
  rows: readonly EncodedRow[],
  { sinceIndex, headDigest }: Pick<ClientSessionResume, "sinceIndex" | "headDigest">,
) {
  const hash = createHash("sha256").update(historyDigestSession(sessionId));
  let startIndex = 0;
  rows.forEach((row, index) => {
    hash.update(historyDigestRow(row.value));
    if (index + 1 === sinceIndex && hash.copy().digest("hex") === headDigest)
      startIndex = sinceIndex;
  });
  return {
    ...(startIndex === 0
      ? {}
      : startIndex === rows.length
        ? { unchanged: true }
        : { incremental: true }),
    startIndex,
    totalMessages: rows.length,
    headDigest: hash.digest("hex"),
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
 *
 * `resume` is the request of a client that declared `incrementalHistory`
 * (#6277, `incrementalReply`); without it the frames are the full replay every
 * earlier client reads. `compact` leaves out text a row's parts repeat, for a
 * client that declared `compactHistory` (#6280); digests and size bounds are
 * those of the whole rows.
 */
export function sendSessionHistory(
  ws: WSContext,
  sessionId: string,
  messages: SessionHistoryMessage[],
  stateRoom?: StateRoomObservation,
  contextSize?: ContextSizeObservation,
  resume?: Pick<ClientSessionResume, "sinceIndex" | "headDigest">,
  compact = false,
): void {
  // Its age on the host's clock as it is sent, so a client can place it on its own (#5695).
  if (contextSize)
    contextSize = { ...contextSize, ageMs: Math.max(0, Date.now() - contextSize.observedAt) };
  const rows = resume && messages.map((m) => shrinkAndSerialize(m, HISTORY_CHUNK_BYTES - 2));
  const reply = rows && incrementalReply(sessionId, rows, resume);
  let batch: EncodedRow[] = [];
  let batchBytes = 2; // The empty messages array, including its brackets.
  // Reserve the entire envelope first. Exceptional metadata leaves a
  // smaller per-message shrink budget, without clipping a whole batch of
  // otherwise representable messages or losing the first frame's metadata.
  const envelope = (first: boolean) =>
    shrinkAndSerialize({
      type: "session_history" as const,
      sessionId,
      messages: [] as SessionHistoryMessage[],
      ...(first ? reply : {}),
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

  for (let index = reply?.startIndex ?? 0; index < messages.length; index++) {
    const original = messages[index]!;
    let message = rows?.[index] ?? shrinkAndSerialize(original, HISTORY_CHUNK_BYTES - 2);
    // A digested row is sent as digested: exceptional metadata on the first
    // frame leaves it to the next one instead of cutting it further.
    if (
      batch.length ? batchBytes + 1 + message.bytes > limit() : rows && message.bytes + 2 > limit()
    ) {
      flush();
      frame = envelope(false);
    }
    if (message.bytes + 2 > limit() && limit() < HISTORY_CHUNK_BYTES)
      message = shrinkAndSerialize(original, limit() - 2);
    if (message.bytes + 2 > limit()) throw new RangeError("History message exceeds byte limit");
    if (compact) message = compactRow(message);
    batchBytes += message.bytes + (batch.length ? 1 : 0);
    batch.push(message);
  }
  flush();
  forgetJournal(ws, sessionId);
}
