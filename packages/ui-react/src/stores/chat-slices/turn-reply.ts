import type { ChatMessage, MessagePart, ToolCall } from "../chat-state.js";

/**
 * The reply a turn's frame belongs to when no assistant message carries the
 * turn's id yet (#4565): the composer opens a reply before the host names
 * its turn, and a failure or stop with no deltas never stamps one.
 *
 * A reply still streaming that no other turn owns comes first, so a
 * follow-up queued below it does not move the frame past it. Otherwise it is
 * the last assistant message, but only if it answers the latest request: a
 * stop before that request's reply opened never claims an earlier answer.
 * -1 means no such reply; the caller opens one. `sent` is the request of a
 * message sent after that turn: neither it nor its open reply is looked at.
 */
export function unownedReplyIndex(
  msgs: readonly ChatMessage[],
  turnId: string | undefined,
  ownerOf: (message: ChatMessage) => string | undefined = drawnTurnOf,
  sent?: string,
): number {
  const before = (m: ChatMessage) => sent === undefined || m.requestId !== sent;
  const unowned = (m: ChatMessage) =>
    m.role === "assistant" && before(m) && [undefined, turnId].includes(ownerOf(m));
  const streaming = msgs.findLastIndex((m) => unowned(m) && m.isStreaming);
  if (streaming !== -1) return streaming;
  const last = msgs.findLastIndex((m) => m.role === "assistant" && before(m));
  const prompt = msgs.findLastIndex((m) => m.role === "user" && before(m));
  return last !== -1 && last > prompt && unowned(msgs[last]!) ? last : -1;
}

/** Where a turn that has no row gets one: last, or above the message `sent` since. */
export function newRowIndex(rows: readonly ChatMessage[], sent: string | undefined): number {
  const at = sent === undefined ? -1 : rows.findIndex((m) => m.requestId === sent);
  return at === -1 ? rows.length : at;
}

/** The turn a row was drawn for. A replay that lacks a running row keeps the row
 * and moves its turn to `streamTurnId`. */
export const drawnTurnOf = (m: ChatMessage): string | undefined => m.turnId ?? m.streamTurnId;

/**
 * The newest reply, for what the host says of the turn it works on (#4311).
 * Another turn's request can stand in a row of its own below that reply, in
 * the same exchange. `turnId` is the turn asked about, if it is known: its own
 * request row is its reply.
 */
export function newestReplyIndex(rows: readonly ChatMessage[], turnId?: string): number {
  const last = rows.findLastIndex((m) => m.role === "assistant");
  const row = rows[last];
  const isReply = (m: ChatMessage) =>
    !!m.isStreaming || !!m.hostPhase || !!m.answered || (!!turnId && drawnTurnOf(m) === turnId);
  if (!row?.turnShell || isReply(row)) return last;
  for (let i = last - 1; i >= 0; i--) {
    const above = rows[i]!;
    if (above.role !== "assistant") break;
    const turn = drawnTurnOf(above);
    if (isReply(above) || (!above.turnShell && turn && turn !== drawnTurnOf(row))) return i;
  }
  return last;
}

/** The newest reply, unless a prompt was sent since. */
export function closingReply(rows: readonly ChatMessage[]): ChatMessage | undefined {
  const at = newestReplyIndex(rows);
  return rows.slice(at + 1).some((m) => m.role === "user") ? undefined : rows[at];
}

/** The turn of the requests a row that names no turn holds. */
const requestTurnOf = (m: ChatMessage): string | undefined =>
  m.askUserExchanges?.find((e) => e.turnId)?.turnId ??
  m.toolCalls.map((t) => t.approvalTurnId ?? t.requestTurnId).find(Boolean);

/** The host runs one turn at a time. Once `turnId` sends something, a reply
 * drawn as running for another turn has ended, and the page missed it. One that
 * names no turn is its request's own. A row of `turnId` that was put above it,
 * while either could be the one running, goes last. */
export function settleOlderReply(rows: ChatMessage[], turnId: string): ChatMessage[] {
  const at = rows.findLastIndex((m) => m.isStreaming);
  const row = rows[at];
  const own = row && (drawnTurnOf(row) ?? requestTurnOf(row));
  if (!own || own === turnId) return rows;
  const named = drawnTurnOf(row) ? rows : rows.with(at, { ...row, turnId: own });
  const shell = rows.findIndex((m) => m.openReplyId === row.id && drawnTurnOf(m) === turnId);
  return shell === -1 ? named : [...named.toSpliced(shell, 1), rows[shell]!];
}

/** The host can name a saved reply only on its final step. A prompt
 * or a temporary shell starts a different reply. */
export function replyTurnAt(rows: readonly ChatMessage[], index: number): string | undefined {
  for (let i = index; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.role !== "assistant" || (i !== index && !row.fromHistory)) break;
    const turn = row.turnId ?? row.streamTurnId;
    if (turn || !row.fromHistory) return turn;
  }
  return undefined;
}

/** The turn a call belongs to: its request's own, or else its reply's. */
export function toolTurnAt(
  rows: readonly ChatMessage[],
  index: number,
  tool: ToolCall,
): string | undefined {
  return tool.approvalTurnId ?? tool.requestTurnId ?? replyTurnAt(rows, index);
}

/** Pending, and not closed for a reason: `unlisted` can still open again. */
export const isOpenApproval = (tool: ToolCall): boolean =>
  tool.status === "pending_approval" && (!tool.readOnly || tool.readOnly === "unlisted");

/** `rows` with `change` applied to every open approval under `id`. Rows and
 * calls it leaves alone keep their identity. */
export function changeOpenApprovals(
  rows: ChatMessage[],
  id: string,
  change: (tool: ToolCall, row: number) => ToolCall,
): ChatMessage[] {
  let changed = false;
  const next = rows.map((row, at) => {
    const toolCalls = row.toolCalls.map((t) =>
      t.id === id && isOpenApproval(t) ? change(t, at) : t,
    );
    if (toolCalls.every((t, i) => t === row.toolCalls[i])) return row;
    changed = true;
    return { ...row, toolCalls };
  });
  return changed ? next : rows;
}

/**
 * A reply that names no turn is sent with the turn of the latest request
 * under its ID. When that request is not the one an open card shows, the card
 * must not lend it its answer: a card drawn live names its own turn from now
 * on, and one still unconfirmed since a reconnect takes no answer until the
 * host sends its request again.
 */
export const separateOpenApprovals = (rows: ChatMessage[], id: string): ChatMessage[] =>
  changeOpenApprovals(rows, id, (t, at) => {
    if (t.readOnly || t.approvalTurnId) return t;
    const turn = t.restored ? undefined : toolTurnAt(rows, at, t);
    return turn ? { ...t, approvalTurnId: turn } : { ...t, restored: true, readOnly: "unlisted" };
  });

/** The prompt a row answers, by the id a repeated replay keeps. */
export function promptIdAt(rows: readonly ChatMessage[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i--) if (rows[i]!.role === "user") return rows[i]!.id;
  return undefined;
}

/** A saved row that names no turn, with a later saved prompt after it, or a
 * later card for the same request: a frame that names a turn is not its own.
 * A follow-up only this page has drawn yet can sit below a running reply. */
export function supersededRow(
  rows: readonly ChatMessage[],
  index: number,
  requestId: string,
  turnId: string,
): boolean {
  if (!rows[index]?.fromHistory) return false;
  return rows
    .slice(index + 1)
    .some(
      (m) =>
        (m.role === "user" && m.fromHistory) ||
        m.askUserExchanges?.some((e) => e.requestId === requestId && e.turnId === turnId),
    );
}

/** Resent questions and approvals can precede their turn's first saved row.
 * Only a streaming reply can belong to that turn without naming it yet. */
export function requestReplyIndex(
  rows: readonly ChatMessage[],
  turnId: string,
  awaiting = false,
): number {
  const named = rows.findLastIndex(
    (m) => m.role === "assistant" && (m.turnId ?? m.streamTurnId) === turnId,
  );
  // Only a direct request can belong to a live, as yet unnamed stream.
  if (named !== -1 || awaiting) return named;
  return rows.findLastIndex(
    (m) => m.role === "assistant" && m.isStreaming && !m.turnId && !m.streamTurnId,
  );
}

/** Whether a reply shows nothing. */
export const isEmptyReply = (m: ChatMessage): boolean =>
  !m.parts.length &&
  !m.content &&
  !m.askUserExchanges?.length &&
  !m.failure &&
  !m.runtimeNotice &&
  !m.statsAnswer &&
  !m.localExchange;

/** A reply with only these of its calls. */
export function withCalls(reply: ChatMessage, toolCalls: ToolCall[]): ChatMessage {
  const parts = reply.parts.flatMap((part): MessagePart[] => {
    if (part.kind !== "tool") return [part];
    const toolIndex = toolCalls.indexOf(reply.toolCalls[part.toolIndex]!);
    return toolIndex < 0 ? [] : [{ ...part, toolIndex }];
  });
  return { ...reply, toolCalls, parts };
}

/** The last row is the latest turn's: its Retry is offered there. A request
 * still awaiting an answer from an older turn must leave the live reply last.
 * `running` says the request's own turn is running: a reply drawn as running
 * for another turn ended while the page was away, and the request follows it.
 * `unsure` says the host named no running turn. The request can then be the one
 * thing the page has of the turn its own prompt started, and stays below it. */
export function insertRequestShell(
  rows: ChatMessage[],
  shell: ChatMessage,
  running = false,
  unsure = false,
): void {
  let at = rows.findLastIndex((m) => m.isStreaming);
  const drawnTurn = at === -1 ? undefined : replyTurnAt(rows, at);
  if (at === -1 || (running && shell.turnId && drawnTurn && drawnTurn !== shell.turnId))
    at = rows.length;
  else {
    const reply = rows[at]!;
    shell = { ...shell, openReplyId: reply.id };
    if (rows[at - 1]?.role === "user" && !(unsure && reply.requestId)) at--;
  }
  rows.splice(at, 0, shell);
}

/** A replay can leave an older turn's question below the reply that runs. Once
 * `turnId` has ended, and ended that question, the question stands above its
 * reply and prompt, so that the latest turn is last again. */
export function raiseEndedQuestions(rows: ChatMessage[], turnId: string): ChatMessage[] {
  const first = rows.findIndex((m, i) => m.role === "assistant" && replyTurnAt(rows, i) === turnId);
  let to = first === -1 ? requestReplyIndex(rows, turnId) : first;
  if (to === -1) return rows;
  const older = (m: ChatMessage) =>
    !!m.turnShell &&
    m.turnId !== turnId &&
    !!m.askUserExchanges?.length &&
    m.askUserExchanges.every((e) => e.terminal);
  const turn = rows.slice(to);
  if (!turn.some(older)) return rows;
  if (rows[to - 1]?.role === "user") turn.unshift(rows[--to]!);
  return [...rows.slice(0, to), ...turn.filter(older), ...turn.filter((m) => !older(m))];
}

/** A reply and its request shell as one row, in the order they are drawn:
 * the shell first, or `below` the reply. What the reply holds itself wins. */
export function joinShell(shell: ChatMessage, reply: ChatMessage, below = false): ChatMessage {
  const own = shell.toolCalls.filter((t) => !reply.toolCalls.some((held) => held.id === t.id));
  const asks = shell.askUserExchanges?.filter(
    (e) => !reply.askUserExchanges?.some((held) => held.requestId === e.requestId),
  );
  const order = <V>(first: readonly V[], second: readonly V[]) =>
    below ? [...second, ...first] : [...first, ...second];
  const toolCalls = order(own, reply.toolCalls);
  const place = (m: ChatMessage) =>
    m.parts.flatMap((part): MessagePart[] => {
      if (part.kind !== "tool") return [part];
      const toolIndex = toolCalls.indexOf(m.toolCalls[part.toolIndex]!);
      return toolIndex < 0 ? [] : [{ ...part, toolIndex }];
    });
  const exchanges = order(asks ?? [], reply.askUserExchanges ?? []);
  return {
    ...reply,
    content: order([shell.content], [reply.content]).join(""),
    toolCalls,
    parts: order(place(shell), place(reply)),
    ...(exchanges.length ? { askUserExchanges: exchanges } : {}),
  };
}

/** The host names the turn that runs. A reply the composer opened for it, and
 * a question of that turn drawn before the host said so, are one reply. */
export function joinRunningShell(rows: ChatMessage[], turnId: string): ChatMessage[] {
  const at = rows.findLastIndex((m) => m.isStreaming);
  const shell = rows.findLastIndex((m) => m.turnShell && drawnTurnOf(m) === turnId);
  const reply = rows[at];
  if (shell === -1 || !reply || reply.turnId || reply.streamTurnId) return rows;
  return rows.with(at, { ...joinShell(rows[shell]!, reply), turnId }).filter((_, i) => i !== shell);
}

/** A turn goes on after its question was sent again. The host runs one turn at
 * a time, so a reply this page opened before that question came is this turn's.
 * One it opened later waits for its own turn. */
export function joinOpenReply(rows: ChatMessage[], turnId: string): ChatMessage[] {
  const reply = rows.findLast((m) => m.isStreaming);
  const shell = rows.findLast((m) => m.turnShell && drawnTurnOf(m) === turnId);
  return reply && shell?.openReplyId === reply.id ? joinRunningShell(rows, turnId) : rows;
}

/** The host says that nothing runs. A reply that names no turn and holds
 * nothing, and a question beside it, whose turn ended, are one reply. A
 * question right below another prompt answers that prompt. */
export function joinEndedShell(rows: ChatMessage[]): ChatMessage[] {
  const at = rows.findLastIndex((m) => m.isStreaming);
  if (at === -1 || rows[at]!.parts.length) return rows;
  const above = rows[at - 1]?.role === "user" ? at - 2 : at - 1;
  const shell = [rows[at + 1], rows[above - 1]?.role === "user" ? undefined : rows[above]].find(
    (m) => m?.turnShell && drawnTurnOf(m) && m.askUserExchanges?.some((e) => e.awaiting),
  );
  return shell ? joinRunningShell(rows, drawnTurnOf(shell)!) : rows;
}
