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

// A cursor only attests the exact bounded suffix already sent to this
// account. A fresh publication may have changed any row within that range.
function historyPage(
  messages: SessionHistoryMessage[],
  sessionId: string,
  owner: string | null,
  request: ClientSessionResume,
  bound: (message: SessionHistoryMessage) => EncodedRow,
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
  const measured = new Map<number, EncodedRow>();
  let remaining = 4 * HISTORY_CHUNK_BYTES;
  if (next || previous) {
    for (let i = next ? candidateStart : candidateEnd; i < totalMessages; i++) {
      const row = bound(messages[i]!);
      if (i >= candidateEnd) previous?.update(row.json);
      else if (row.bytes <= remaining) {
        measured.set(i, row);
        remaining -= row.bytes;
      }
      next?.update(row.json);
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
 * A row that is too long keeps its answered questions first (#6960), as
 * `bridgeToolPrefix` of its backend names them.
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
  request?: ClientSessionResume,
  owner: string | null = null,
  {
    resume,
    compact = false,
    bridgeToolPrefix,
  }: {
    resume?: Pick<ClientSessionResume, "sinceIndex" | "headDigest">;
    compact?: boolean;
    bridgeToolPrefix?: string | null;
  } = {},
): void {
  // Its age on the host's clock as it is sent, so a client can place it on its own (#5695).
  if (contextSize)
    contextSize = { ...contextSize, ageMs: Math.max(0, Date.now() - contextSize.observedAt) };
  const bound = (message: SessionHistoryMessage, maxBytes = HISTORY_CHUNK_BYTES - 2) =>
    shrinkAndSerialize(message, maxBytes, bridgeToolPrefix);
  const page = request && historyPage(messages, sessionId, owner, request, bound);
  // A page is not an answer to a proof. One that opens a chat with all of its
  // rows still carries their digest, so a later resume can prove them.
  const digested = page && (page.fields.startIndex || request.beforeIndex) ? undefined : resume;
  const rows = digested && messages.map((m) => bound(m));
  const reply = rows && incrementalReply(sessionId, rows, page ? {} : digested);
  let chunkIndex = page?.fields.startIndex ?? reply?.startIndex ?? 0;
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
      () => ',"messages":[' + batch.join(",") + "]",
    );
    sendSerialized(ws, { json, bytes: frame.bytes - 2 + batchBytes });
    chunkIndex += batch.length;
    batch = [];
    batchBytes = 2;
  };

  for (let i = chunkIndex; i < (page?.end ?? messages.length); i++) {
    const original = messages[i]!;
    let message = rows?.[i] ?? page?.measured.get(i) ?? bound(original);
    // A digested row is sent as digested: exceptional metadata on the first
    // frame leaves it to the next one instead of cutting it further. A page
    // has no empty chunk, so there the cut row makes the digest unusable.
    if (
      batch.length
        ? batchBytes + 1 + message.bytes > limit()
        : rows && !page && message.bytes + 2 > limit()
    ) {
      flush();
      frame = envelope(false);
    }
    if (message.bytes + 2 > limit() && limit() < HISTORY_CHUNK_BYTES)
      message = bound(original, limit() - 2);
    if (message.bytes + 2 > limit()) throw new RangeError("History message exceeds byte limit");
    if (compact) message = compactRow(message);
    batchBytes += message.bytes + (batch.length ? 1 : 0);
    batch.push(message.json);
  }
  flush();
  forgetJournal(ws, sessionId);
}
