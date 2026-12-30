import type { ChatMessage, ToolCall } from "../chat-state.js";

// A reconnected answer may still bear a previous turn's stamp. Keep a
// call's own turn and its retired provider ID through immutable edits.
// These symbols are local correlation only, never JSON or approval authority.
const inputTurn = Symbol("inputTurn");
const initialId = Symbol("initialId");
type Call = ToolCall & { [inputTurn]?: string; [initialId]?: string };

export function toolIdentity(id: string, turnId?: string, previous?: Call) {
  const turn = turnId ?? previous?.[inputTurn];
  const initial = previous && previous.id !== id ? previous.id : previous?.[initialId];
  return { ...(turn && { [inputTurn]: turn }), ...(initial && { [initialId]: initial }) };
}

export function withoutToolIdentity(tool: Call): ToolCall {
  const { [inputTurn]: _turn, [initialId]: _id, ...rest } = tool;
  return rest;
}

type Location = { holder: number; index: number };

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
  name?: string,
  request?: "approval",
): Location | "stale" | undefined {
  let candidate: Location | undefined;
  let ambiguous = false;
  let laterAnswer = false;
  let historyTurn: string | undefined;
  for (let holder = messages.length - 1; holder >= 0; holder--) {
    const message = messages[holder]!;
    // A cold replay can name a split answer only on its final step,
    // including in the next chunk. Never cross a prompt or a live row.
    historyTurn =
      message.fromHistory && message.role === "assistant"
        ? (message.turnId ?? message.streamTurnId ?? historyTurn)
        : undefined;
    if (message.role !== "assistant") {
      laterAnswer = true;
      continue;
    }
    const tools = message.toolCalls;
    // Direct store callers can still append to the last call.
    if (id === undefined) return tools.length ? { holder, index: tools.length - 1 } : undefined;
    for (let index = tools.length - 1; index >= 0; index--) {
      const tool: Call = tools[index]!;
      const turn =
        tool[inputTurn] ??
        historyTurn ??
        (tool.status === "streaming" ? undefined : (message.turnId ?? message.streamTurnId));
      const sameTurn = !turnId || !turn || turn === turnId;
      if (tool.id === id || tool[initialId] === id) {
        if (sameTurn) return tool.id === id ? { holder, index } : "stale";
        // An older turn's ID cannot veto a newer turn's transition.
        // The host can restore a request on a new answer before its
        // tool arrives. Never replace or reopen a closed card.
        if (request && tool.readOnly && tool.readOnly !== "unlisted") return "stale";
        if (!candidate) return request && laterAnswer ? undefined : "stale";
        continue;
      }
      if (turnId && turn === turnId) laterAnswer = true;
      if (sameTurn && tool.status === "streaming" && tool.name === name) {
        if (candidate) ambiguous = true;
        candidate = { holder, index };
      }
    }
    if (turnId && (message.turnId ?? message.streamTurnId) === turnId) laterAnswer = true;
  }
  return ambiguous ? undefined : candidate;
}

/**
 * A replay can replace the tool object even when the answer stays mounted.
 * Carry only correlation, never output or approval state. Use the matched
 * row for turnless chunks and a proven turn for moved or split answers.
 */
export function restoreToolIdentities(rows: ChatMessage[], previous: ChatMessage[], from = 0) {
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
  for (let i = rows.length - 1; i >= from; i--) {
    const row = rows[i]!;
    turn = row.role === "assistant" ? (row.turnId ?? turn) : undefined;
    if (!row.toolCalls.length) continue;
    const owner = owners.get(row.id);
    const moved = turn ? aliases.get(turn) : undefined;
    if (!owner && !moved) continue;
    let changed = false;
    const toolCalls = row.toolCalls.map((tool: Call) => {
      if (tool[inputTurn] || tool[initialId]) return tool;
      const old = moved?.get(tool.id) ?? owner?.get(tool.id);
      if (!old || old.name !== tool.name || (turn && old[inputTurn] && turn !== old[inputTurn]))
        return tool;
      changed = true;
      return { ...tool, ...toolIdentity(tool.id, turn, old) };
    });
    if (changed) rows[i] = { ...row, toolCalls };
  }
}
