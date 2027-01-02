/**
 * Size-bounding for outbound WebSocket frames.
 *
 * A single oversized frame — typically a multi-megabyte tool result (a big
 * `Read`/`Bash`/`Grep` output), a tool_use with a large input, or a tool
 * result whose content array holds thousands of blocks — can exceed the
 * socket's per-frame limit, drop the connection, and (because the client
 * reconnects and re-requests the same history) wedge into a reconnect loop.
 *
 * This helper shrinks JSON-serializable payloads towards
 * {@link MAX_WS_MESSAGE_BYTES} by head-truncating long strings AND
 * head-clipping long arrays, leaving small metadata (ids, types, statuses)
 * untouched. Both axes matter: string truncation alone leaves the cap
 * unenforced for a payload built of many short strings. The model already
 * received the full tool output server-side — this only bounds what the
 * browser renders. A protocol identity alone can still exceed the budget.
 * Senders must check the final byte count before writing.
 *
 * A history tool call whose output a pass cuts says so (#4652): the shadow
 * copy carries `outputCut: true`. An output that parsed as JSON before the
 * cut is withheld rather than cut, because a typed renderer parses it and a
 * JSON text cut mid-way parses as nothing; the renderer shows its cut state
 * instead of raw truncated JSON. A plain-text output keeps its elided head.
 *
 * A history row that is too long keeps its answered questions before its other
 * calls (#6960). A question is sent whole, with its answer, or not as answered.
 *
 * Ported from oh-my-pi's collab replication-shrink.
 */
import { ASK_KINDS, type AskKind, drawnBridgeTool } from "../agent/host-tool-names.js";
import { isAskDeferredPayload } from "@schlessera/brain-ui-sdk/tool-contracts";

/** Per-frame ceiling for server → client messages. Well under Bun's 16 MB
 * default and typical reverse-proxy WebSocket limits. */
export const MAX_WS_MESSAGE_BYTES = 512_000;

/** Target byte size for one `session_history` chunk. Below the frame cap so a
 * batch plus its wrapper stays comfortably under {@link MAX_WS_MESSAGE_BYTES}. */
export const HISTORY_CHUNK_BYTES = 400_000;

interface ShrinkPass {
  stringCap: number;
  arrayLimit: number;
  /** How many leading calls of a history row are kept, when not `arrayLimit`. */
  callLimit?: number;
  omitInputFields?: boolean;
}

/** One pass as the walk applies it, with the typed-output test shared across passes. */
interface WalkPass extends ShrinkPass {
  /** Whether a tool call's recorded output is a JSON text, decided once per call. */
  isTyped: (call: object, output: string) => boolean;
  isAsk: (call: unknown) => boolean;
  /** The answered questions of the row being sent, by call index; `whole` are kept as recorded. */
  answered: ReadonlySet<number>;
  whole: ReadonlySet<number>;
}

/**
 * Progressive shrink passes. Each tightens display strings and array tails;
 * the loop stops when the serialized UTF-8 payload fits. Identity strings
 * remain intact, and typed arrays never receive an untyped elision marker.
 */
const SHRINK_PASSES: readonly ShrinkPass[] = [
  { stringCap: 64 * 1024, arrayLimit: 256 },
  { stringCap: 16 * 1024, arrayLimit: 128 },
  { stringCap: 4 * 1024, arrayLimit: 64 },
  { stringCap: 1 * 1024, arrayLimit: 32 },
  { stringCap: 256, arrayLimit: 16 },
  { stringCap: 256, arrayLimit: 4 },
  { stringCap: 64, arrayLimit: 1 },
  // Even a single opaque key can exceed the budget. Only after all normal
  // passes fail, withhold input fields rather than forging shortened names.
  { stringCap: 64, arrayLimit: 1, omitInputFields: true },
];

/** The least a row can be beside the answered questions it keeps: none of its other calls. */
const QUESTIONS_ONLY: ShrinkPass = {
  stringCap: 64,
  arrayLimit: 1,
  callLimit: 0,
  omitInputFields: true,
};

const STRING_ELISION_RESERVE = 80;

/** JSON's UTF-8 wire size, including escaped control characters. */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

// These strings identify protocol objects rather than display text.
const IDENTITY_FIELDS = new Set([
  "id",
  "type",
  "kind",
  "role",
  "name",
  "sessionId",
  "turnId",
  "draftId",
  "requestId",
  "toolUseId",
  "parentToolUseId",
  "providerId",
  "backendId",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether a tool output is a JSON text: the only thing a typed renderer
 * parses (#4652). The host knows no renderer, so it asks the output itself,
 * as recorded and before any cut. Any JSON value counts, so no JSON text ever
 * reaches the browser cut mid-way.
 */
function parsesAsJson(output: string): boolean {
  try {
    JSON.parse(output);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mark a retained history tool call whose output this pass cut (#4652):
 * `outputCut: true`, and a typed output withheld instead of sent cut. The
 * walk has already cut every output longer than the pass's `stringCap`, so
 * the same comparison names those calls. Only the shadow copy changes.
 */
function markCutOutput(from: unknown, to: unknown, pass: WalkPass): void {
  if (!isRecord(from) || !isRecord(to)) return;
  if (typeof from.output !== "string" || from.output.length <= pass.stringCap) return;
  to.outputCut = true;
  if (pass.isTyped(from, from.output)) delete to.output;
}

const isStrings = (value: unknown) =>
  isRecord(value) && Object.values(value).every((item) => typeof item === "string");

/** Whether a recorded result of an ask holds the reader's answer, and not that it was dismissed or deferred. */
function holdsAnswer(kind: AskKind, output: string): boolean {
  let result: unknown;
  try {
    result = JSON.parse(output);
  } catch {
    return false;
  }
  if (!isRecord(result) || isAskDeferredPayload(result)) return false;
  switch (kind) {
    case "ask_user":
      // Pi has recorded the answers alone.
      return isStrings(result.answers) || isStrings(result);
    case "ask_user_list":
      return isStrings(result.answers);
    case "ask_user_rank":
      return Array.isArray(result.order);
    case "ask_user_form":
      return isRecord(result.answers) && Array.isArray(result.visibleNodes);
  }
}

/** A history row whose calls a pass can leave out. */
type HistoryRow = Record<string, unknown> & { toolCalls: unknown[] };
type HistoryCall = Record<string, unknown>;
const isHistoryRow = (value: unknown): value is HistoryRow =>
  isRecord(value) &&
  (value.role === "assistant" || value.role === "user") &&
  Array.isArray(value.toolCalls);

/**
 * The calls of a history row that a pass keeps, in recorded order, and its
 * parts. Parts refer to calls by index: a kept one is renumbered, and one
 * whose call is gone goes with it.
 */
function keepCalls(row: HistoryRow, pass: WalkPass) {
  const { arrayLimit, callLimit = arrayLimit, whole, answered, isAsk } = pass;
  const toolCalls: unknown[] = [];
  const keptAt = new Map<unknown, number>();
  let questions = 0;
  for (const [i, call] of row.toolCalls.entries()) {
    let kept: unknown;
    if (whole.has(i)) kept = call;
    else if (i < callLimit) {
      kept = shrinkWalk(call, pass);
      markCutOutput(call, kept, pass);
      // Half a question beside its answer would pass for the whole exchange.
      if (
        answered.has(i) &&
        JSON.stringify((kept as HistoryCall).input) !== JSON.stringify((call as HistoryCall).input)
      )
        kept = undefined;
    }
    if (kept === undefined) {
      if (isAsk(call)) questions++;
      continue;
    }
    keptAt.set(i, toolCalls.length);
    toolCalls.push(kept);
  }
  const parts = Array.isArray(row.parts)
    ? row.parts.flatMap((part: unknown, i): unknown[] => {
        const tool = isRecord(part) && part.kind === "tool";
        if (i >= arrayLimit && !(tool && whole.has(part.toolIndex as number))) return [];
        if (!tool) return [shrinkWalk(part, pass)];
        const toolIndex = keptAt.get(part.toolIndex);
        return toolIndex === undefined ? [] : [{ ...part, toolIndex }];
      })
    : undefined;
  return { toolCalls, parts, questions };
}

/**
 * Recursively walk `value`, head-truncating any string longer than
 * `stringCap` and head-clipping any array longer than `arrayLimit`. Returns a
 * freshly built deep clone; short strings/numbers/booleans pass through.
 */
function shrinkWalk(value: unknown, pass: WalkPass, opaque = false): unknown {
  const { stringCap, arrayLimit } = pass;
  if (typeof value === "string") {
    if (value.length <= stringCap) return value;
    let headLen = Math.max(0, stringCap - STRING_ELISION_RESERVE);
    // Never split a UTF-16 surrogate pair at the truncation boundary.
    const last = value.charCodeAt(headLen - 1);
    if (last >= 0xd800 && last <= 0xdbff) headLen--;
    return `${value.slice(0, headLen)}\n…[${value.length - headLen} chars elided]`;
  }
  if (Array.isArray(value)) {
    const keep = Math.min(value.length, arrayLimit);
    const out: unknown[] = new Array(keep);
    for (let i = 0; i < keep; i++) out[i] = shrinkWalk(value[i], pass, opaque);
    return out;
  }
  if (value && typeof value === "object") {
    if (opaque && pass.omitInputFields) return {};
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const row = !opaque && isHistoryRow(src) ? keepCalls(src, pass) : undefined;
    // Arbitrary tool input can exceed the cap through key count alone. Clip
    // its records recursively, while preserving fields on protocol objects.
    const keys = Object.keys(src);
    for (const k of opaque ? keys.slice(0, arrayLimit) : keys) {
      out[k] =
        row && k === "toolCalls"
          ? row.toolCalls
          : row?.parts && k === "parts"
            ? row.parts
            : !opaque && IDENTITY_FIELDS.has(k) && typeof src[k] === "string"
              ? src[k]
              : shrinkWalk(src[k], pass, opaque || k === "input");
    }
    const omitted = row ? (src as HistoryRow).toolCalls.length - row.toolCalls.length : 0;
    if (omitted && typeof out.content === "string") {
      const notice =
        `\n…[${omitted} tool calls elided]` +
        (row!.questions ? `\n…[${row!.questions} questions among them]` : "");
      out.content += notice;
      row!.parts?.push({ kind: "text", text: notice });
    }
    return out;
  }
  return value;
}

/**
 * Return `value` unchanged when its JSON serialization already fits
 * {@link MAX_WS_MESSAGE_BYTES}; otherwise return a deep-cloned shadow shrunk
 * along both string and array axes until it fits. The wire shape is preserved:
 * only string leaves and array tails change — discriminator fields, ids, and
 * other small metadata pass through untouched — except that a history tool
 * call whose output was cut gains `outputCut: true` and, when that output is
 * a JSON text, loses `output` (#4652). `value` itself is never written.
 */
export function shrinkForReplication<T>(value: T, maxBytes = MAX_WS_MESSAGE_BYTES): T {
  return shrinkAndSerialize(value, maxBytes).value;
}

function encode<T>(value: T) {
  const json = JSON.stringify(value);
  return { value, json, bytes: Buffer.byteLength(json) };
}

/** More than both copies of a row's notice take. */
const NOTICE_BYTES = 300;

/**
 * The answered questions of a long row that are sent whole (#6960): from the
 * first one on, each that still fits beside those before it. All other calls
 * and texts give way, so the row is measured at the least it can be.
 */
function questionsThatFit(row: HistoryRow, pass: WalkPass, maxBytes: number): Set<number> {
  const size = (whole: Set<number>) =>
    jsonBytes(shrinkWalk(row, { ...pass, ...QUESTIONS_ONLY, whole }));
  const whole = new Set<number>();
  let used = size(whole);
  /** Whether `used` is measured. An estimate is never too small. */
  let exact = true;
  for (const i of pass.answered) {
    const call = jsonBytes(row.toolCalls[i]) + 1;
    const parts = (Array.isArray(row.parts) ? row.parts : []).filter(
      (part) => isRecord(part) && part.kind === "tool" && part.toolIndex === i,
    );
    const own = call + parts.reduce((bytes, part) => bytes + jsonBytes(part) + 1, 0);
    if (used + own > maxBytes && !exact) {
      used = size(whole);
      exact = true;
    }
    if (used + own <= maxBytes) {
      used += own;
      exact = false;
    } else {
      // Only a shorter notice, or a smaller index, can still make room.
      if (used + call > maxBytes + NOTICE_BYTES) continue;
      const measured = size(new Set([...whole, i]));
      if (measured > maxBytes) continue;
      used = measured;
    }
    whole.add(i);
  }
  return whole;
}

/**
 * Keep the exact encoding used for the last size check, even on the final fallback pass.
 * `bridgeToolPrefix` is the one of the backend that recorded a history row, and says which
 * of its calls are questions.
 */
export function shrinkAndSerialize<T>(
  value: T,
  maxBytes = MAX_WS_MESSAGE_BYTES,
  bridgeToolPrefix?: string | null,
) {
  let measured = encode(value);
  if (measured.bytes <= maxBytes) return measured;
  // Parse each cut output once for the whole shrink, not once per pass.
  const typed = new WeakMap<object, boolean>();
  const isTyped = (call: object, output: string) => {
    let known = typed.get(call);
    if (known === undefined) typed.set(call, (known = parsesAsJson(output)));
    return known;
  };
  const askKind = (call: unknown) =>
    isRecord(call) && typeof call.name === "string"
      ? ASK_KINDS.find((kind) => kind === drawnBridgeTool(call.name as string, bridgeToolPrefix))
      : undefined;
  const answered = new Set<number>();
  if (isHistoryRow(value))
    for (const [i, call] of value.toolCalls.entries()) {
      const kind = askKind(call);
      if (!kind || !isRecord(call) || call.isError || call.outputCut) continue;
      if (typeof call.output === "string" && holdsAnswer(kind, call.output)) answered.add(i);
    }
  const walk: Omit<WalkPass, keyof ShrinkPass> = {
    isTyped,
    isAsk: (call) => askKind(call) !== undefined,
    answered,
    whole: new Set<number>(),
  };
  if (answered.size && isHistoryRow(value))
    walk.whole = questionsThatFit(value, { ...QUESTIONS_ONLY, ...walk }, maxBytes);

  for (const pass of walk.whole.size ? [...SHRINK_PASSES, QUESTIONS_ONLY] : SHRINK_PASSES) {
    measured = encode(shrinkWalk(value, { ...pass, ...walk }) as T);
    if (measured.bytes <= maxBytes) break;
  }
  return measured;
}
