import { isAskDeferredOutput } from "@schlessera/brain-ui-sdk/tool-contracts";
import { sameSavedInput } from "../../lib/clipped-input.js";
import type { ChatMessage, ToolCall } from "../chat-state.js";
import { isLocalAnswer } from "./turn-reply.js";

// A reconnected answer may still bear a previous turn's stamp. Keep a
// call's own turn and its retired provider ID through immutable edits.
// These symbols are local correlation only, never JSON or approval authority.
const inputTurn = Symbol("inputTurn");
const initialId = Symbol("initialId");
// A replayed call whose answer has no turn yet has a tentative owner. Keep the
// call as history sent it, through any receipt or result applied since.
const savedCall = Symbol("savedCall");
// A request took this call by its name alone. The call can be another one,
// such as the main agent's when a nested tool asked.
const takenByRequest = Symbol("takenByRequest");
type Call = ToolCall & {
  [inputTurn]?: string;
  [initialId]?: string;
  [savedCall]?: ToolCall;
  [takenByRequest]?: true;
};

export function toolIdentity(id: string, turnId?: string, previous?: Call) {
  const turn = turnId ?? previous?.[inputTurn];
  const initial = previous && previous.id !== id ? previous.id : previous?.[initialId];
  return {
    ...(turn && { [inputTurn]: turn }),
    ...(initial && { [initialId]: initial }),
    ...(previous?.[takenByRequest] && { [takenByRequest]: true as const }),
  };
}

/** The identity of the card for a request, on the call it was matched to. */
export function requestIdentity(id: string, turnId?: string, previous?: Call) {
  return {
    ...toolIdentity(id, turnId, previous),
    ...(previous && previous.id !== id && { [takenByRequest]: true as const }),
  };
}

// Only for associating a displayed receipt. Never substitute this
// private correlation for the host binding on a restored card's reply.
export function receiptTurn(tool: Call, row: ChatMessage) {
  return (
    tool.approvalTurnId ?? tool.requestTurnId ?? tool[inputTurn] ?? row.turnId ?? row.streamTurnId
  );
}

export function withoutToolIdentity(tool: Call): ToolCall {
  const {
    [inputTurn]: _turn,
    [savedCall]: _saved,
    requestTurnId: _asked,
    laterTurn: _later,
    ...rest
  } = tool as Call & { laterTurn?: string };
  return withoutRetiredId(rest);
}

function withoutRetiredId(tool: Call): Call {
  const { [initialId]: _id, [takenByRequest]: _taken, ...rest } = tool;
  return rest;
}

/** The turn whose frames made this call, or that asked for it, when the host named one. */
export const callTurn = (tool: Call): string | undefined =>
  tool[inputTurn] ?? tool.approvalTurnId ?? tool.requestTurnId;

/** The newest card or call under an ID. An older turn's can stay above it. */
export const latestTool = (messages: readonly ChatMessage[], id: string): ToolCall | undefined =>
  messages
    .findLast((m) => m.toolCalls.some((t) => t.id === id))
    ?.toolCalls.findLast((t) => t.id === id);

type Location = { holder: number; index: number };
// `foreign`: the call only took this ID's place, and the request is another call's.
type Match = Location & { foreign?: true };
/** Whether a call that names no turn can be the one a request asks about. */
type Owns = (tool: ToolCall, row: ChatMessage) => boolean;

const seenAbove = (messages: ChatMessage[], holder: number, turnId?: string) =>
  messages
    .slice(0, holder + 1)
    .some(
      (m) =>
        (m.turnId ?? m.streamTurnId) === turnId ||
        m.toolCalls.some((t: Call) => t[inputTurn] === turnId),
    );

const supersededInTurn = (messages: ChatMessage[], tool: Call) =>
  messages
    .flatMap((m): Call[] => m.toolCalls)
    .findLast((t) => t.id === tool.id && t[inputTurn] === tool[inputTurn]) !== tool;

/** Whether a call ended with its reply. A question that waits has no answer yet. */
const hasEnded = (tool: ToolCall, row: ChatMessage) =>
  !row.isStreaming &&
  tool.status === "complete" &&
  tool.output !== undefined &&
  !isAskDeferredOutput(tool.output);

/**
 * Find the call itself, even across a diagnostic splitting the answer.
 * A provider can finalize the ID on completion or approval. Require one
 * compatible streaming call for this, and never reinterpret a duplicate,
 * a retired ID or a late frame for a newer call as a name match.
 */
export function findTool(
  messages: ChatMessage[],
  id: string | undefined,
  turnId?: string,
  // Without a name, only the ID can match.
  transition?: Partial<Pick<ToolCall, "name">> &
    Pick<ToolCall, "input"> & { approval?: boolean; owns?: Owns },
): Match | "stale" | undefined {
  const request = transition?.approval;
  let candidate: Location | undefined;
  let candidateBound = false;
  let ambiguous = false;
  let crossedPrompt = false;
  let laterTurn = false;
  let historyTurn: string | undefined;
  let retired: Match | "stale" | undefined;
  for (let holder = messages.length - 1; holder >= 0; holder--) {
    const message = messages[holder]!;
    // A cold replay can name a split answer only on its final step,
    // including in the next chunk. Never cross a prompt or a live row.
    historyTurn =
      message.fromHistory && message.role === "assistant"
        ? (message.turnId ?? message.streamTurnId ?? historyTurn)
        : undefined;
    if (message.role !== "assistant") {
      crossedPrompt ||= !isLocalAnswer(messages[holder + 1]);
      continue;
    }
    const tools = message.toolCalls;
    // Direct store callers can still append to the last call.
    if (id === undefined) return tools.length ? { holder, index: tools.length - 1 } : undefined;
    for (let index = tools.length - 1; index >= 0; index--) {
      const tool: Call = tools[index]!;
      const turn =
        callTurn(tool) ??
        historyTurn ??
        (tool.status === "streaming" ? undefined : (message.turnId ?? message.streamTurnId));
      // A saved answer without a turn is not a wildcard across a user
      // prompt. Keep explicit matches for live work above a queued prompt.
      // A replay can leave a saved call on the reply the page drew, which is
      // no saved row. There it is over once that reply is.
      const sameTurn =
        !turnId ||
        (turn
          ? turn === turnId
          : !crossedPrompt || !(message.fromHistory || (!request && hasEnded(tool, message))));
      const owned = tool.id !== id || !request || transition?.owns?.(tool, message) !== false;
      // The ID alone does not make an unnamed call this turn's. One the page
      // finished above a later prompt is no more a request's own than a saved one.
      if (
        sameTurn &&
        turnId &&
        !turn &&
        tool.id === id &&
        tool.status !== "streaming" &&
        (!owned || (request && crossedPrompt && tool.status !== "pending_approval"))
      )
        continue;
      if (retired) {
        // The call's own card still wins over one that took its place.
        if (sameTurn && tool.id === id) return { holder, index };
        continue;
      }
      if (tool.id === id || tool[initialId] === id) {
        // Starting a tool can stamp an entire previously unnamed row, also
        // the running one that a replay put this call on. A row above it can
        // still name no turn. The saved result did not thereby become this
        // new call. Require both a unique live start and different input
        // before skipping it.
        if (
          sameTurn &&
          candidateBound &&
          !ambiguous &&
          (candidate?.holder === holder || !(message.turnId ?? message.streamTurnId)) &&
          !tool[inputTurn] &&
          !tool[initialId] &&
          tool.status === "complete" &&
          tool.output !== undefined &&
          transition &&
          !sameSavedInput(tool.input, transition.input)
        )
          continue;
        if (sameTurn && tool.id === id) return { holder, index };
        if (sameTurn) {
          // Only a call that never asked can be taken, so this is the first
          // request under its own ID. Hold it back only as a repeat of the
          // same call: its own completion renamed it and it closed since,
          // other than by asking again on a newer row.
          const repeat =
            !tool[takenByRequest] &&
            !supersededInTurn(messages, tool) &&
            tool.readOnly &&
            tool.readOnly !== "unlisted" &&
            tool.name === transition?.name &&
            sameSavedInput(tool.input, transition.input);
          retired = request && !repeat ? { holder, index, foreign: true } : "stale";
          // Without a turn, an older card under this ID can be another call's.
          if (!turnId) return retired;
          continue;
        }
        // An older turn's ID cannot veto a newer turn's transition.
        // The host can restore a request on a new answer before its
        // tool arrives. Never replace or reopen a closed card. One whose
        // turn is unknown may be this request's own.
        if (
          request &&
          !turn &&
          tool.readOnly &&
          tool.readOnly !== "unlisted" &&
          owned &&
          (!candidateBound || ambiguous)
        )
          return "stale";
        if (candidate) continue;
        if (!request) return "stale";
        if (laterTurn) return undefined;
        // A turn seen only above this call is older: its request is late.
        // One not seen at all is newer than the turn that made this call.
        if (seenAbove(messages, holder, turnId)) return "stale";
        return turn || crossedPrompt ? undefined : "stale";
      }
      if (turnId && turn === turnId) laterTurn = true;
      if (sameTurn && tool.status === "streaming" && tool.name === transition?.name) {
        if (candidate) ambiguous = true;
        candidateBound = !!turnId && turn === turnId;
        candidate = { holder, index };
      }
    }
    if (turnId && (message.turnId ?? message.streamTurnId) === turnId) laterTurn = true;
  }
  return retired ?? (ambiguous ? undefined : candidate);
}

/**
 * The call a request is for. One whose ID another card took over gets the ID
 * back: that card keeps its own, and `messages` no longer ties the two. A
 * replay can show that card on several rows, so every one of them lets go.
 */
export function findRequest(
  messages: ChatMessage[],
  id: string,
  turnId: string | undefined,
  { name, input }: Pick<ToolCall, "name" | "input">,
  owns?: Owns,
): { messages: ChatMessage[]; call: Location | "stale" | undefined } {
  const call = findTool(messages, id, turnId, { name, input, approval: true, owns });
  if (!call || call === "stale" || !call.foreign) return { messages, call };
  const holds = (tool: Call) =>
    tool[initialId] === id && (!turnId || !tool[inputTurn] || tool[inputTurn] === turnId);
  const released = messages.map((row) =>
    row.toolCalls.some(holds)
      ? { ...row, toolCalls: row.toolCalls.map((t) => (holds(t) ? withoutRetiredId(t) : t)) }
      : row,
  );
  // This call's start was seen, so it is no other streaming call's either.
  return {
    messages: released,
    call: findTool(released, id, turnId, { input, approval: true, owns }),
  };
}

/**
 * A replay can replace the tool object even when the answer stays mounted.
 * Carry only correlation, never output or approval state. Use the matched
 * row for turnless chunks and a proven turn for moved or split answers.
 */
export function restoreToolIdentities(
  rows: ChatMessage[],
  previous: ChatMessage[],
  from = 0,
  end = rows.length,
) {
  const aliases = new Map<string, Map<string, Call>>();
  const owners = new Map<string, Map<string, Call>>();
  for (const row of previous) {
    if (!row.toolCalls.length) continue;
    for (const tool of row.toolCalls as Call[]) {
      if (!tool[inputTurn] && !tool[initialId]) continue;
      const owned = owners.get(row.id) ?? new Map<string, Call>();
      owned.set(tool.id, tool);
      owners.set(row.id, owned);
      const turn = tool[inputTurn];
      if (!turn || !tool[initialId]) continue;
      const calls = aliases.get(turn) ?? new Map<string, Call>();
      calls.set(tool.id, tool);
      aliases.set(turn, calls);
    }
  }

  if (!owners.size) return;
  let turn: string | undefined;
  for (let i = end - 1; i >= 0; i--) {
    const row = rows[i]!;
    // A new chunk can finish the previous chunk's last answer. Revisit
    // only its unstamped saved steps, never a prompt or retained live tail.
    if (i < from && (!turn || !row.fromHistory || row.role !== "assistant" || row.turnId)) break;
    turn =
      row.role === "assistant" ? (row.turnId ?? (row.fromHistory ? turn : undefined)) : undefined;
    if (!row.toolCalls.length) continue;
    const owner = owners.get(row.id);
    const moved = turn ? aliases.get(turn) : undefined;
    if (!owner && !moved && i >= from) continue;
    let changed = false;
    const toolCalls = row.toolCalls.map((tool: Call) => {
      // An ID match in an incomplete answer can only be provisional.
      // A later host stamp supersedes it, including any inherited alias
      // and whatever that turn's receipt or late result put on it.
      if (i < from && tool[savedCall] && tool[inputTurn] !== turn) {
        changed = true;
        tool = tool[savedCall];
      }
      if (tool[inputTurn] || tool[initialId]) return tool;
      const old = moved?.get(tool.id) ?? owner?.get(tool.id);
      if (!old || old.name !== tool.name || (turn && old[inputTurn] && turn !== old[inputTurn]))
        return tool;
      if (!turn && old.status === "complete" && !sameSavedInput(tool.input, old.input)) return tool;
      changed = true;
      return {
        ...tool,
        ...toolIdentity(tool.id, turn, old),
        ...(!turn && { [savedCall]: tool }),
      };
    });
    if (changed) rows[i] = { ...row, toolCalls };
  }
}
