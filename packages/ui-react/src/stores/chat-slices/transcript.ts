/**
 * Transcript replay (#1361): history replacing or extending a buffer, and
 * the reconciliation that keeps what the reader already saw — exchange
 * turns, streamed text, tools and attachment previews.
 */
import { cutNotice, isCutNotice } from "../../lib/cut-notice.js";
import type {
  AskUserExchange,
  ChatMessage,
  ChatState,
  MessagePart,
  PendingNetworkApproval,
  SessionChat,
  ToolCall,
} from "../chat-state.js";
import {
  drawnTurnOf,
  insertRequestShell,
  isEmptyReply,
  joinRunningShell,
  joinShell,
  settleOlderReply,
  promptIdAt,
  replyTurnAt,
  toolTurnAt,
  withCalls,
} from "./turn-reply.js";
import { countsBeforeReplay } from "../../lib/network-turns.js";
import type { ChatSliceContext } from "./buffers.js";
import {
  appendPart,
  askedIn,
  cutText,
  emptyChat,
  isLaterTurn,
  evictStale,
  laterFrom,
  laterTurnOf,
  revokeAttachmentUrls,
  withAsked,
} from "./buffers.js";
import { keepAskDraft, sameAskKind, sameQuestion } from "../../lib/ask-exchanges.js";
import { isAskExchangeTool } from "../../lib/tool-names.js";
import { savedCallMatches, savedInputMatches } from "../../lib/saved-input.js";
import {
  bare,
  drawnText,
  includesDrawnText,
  takeBack,
  withPublishedSteps,
} from "./published-steps.js";
import {
  beforeReplay,
  cardsOf,
  failedHere,
  keepUnsaved,
  replaced,
  type Running,
  withoutUnsaved,
  withRequests,
} from "./unsaved-failures.js";
import { closedUnheard, drawAsk, isSettledExchange, replacesAskReceipt } from "./ask-user.js";

/** Two known outcomes of one question agree. A withheld answer is not known. */
function sameOutcome(a: AskUserExchange, b: AskUserExchange): boolean {
  if (!isSettledExchange(a) || !isSettledExchange(b)) return true;
  if (a.answerWithheld || b.answerWithheld) return true;
  return (
    !!a.cancelled === !!b.cancelled &&
    (!!a.cancelled ||
      savedInputMatches([a.answers, a.order, a.formAnswers], [b.answers, b.order, b.formAnswers]))
  );
}

/** A later chunk can name the turn of a saved step an earlier chunk gave to
 * another turn's question. Put the step's own question back. */
function releaseMisplacedAsks(rows: ChatMessage[], received: ChatMessage[]): void {
  for (const [i, saved] of received.entries()) {
    const row = rows[i];
    if (!row?.fromHistory || !row.askUserExchanges || !saved.askUserExchanges) continue;
    const turn = replyTurnAt(rows, i);
    const misplaced = (e: AskUserExchange) => !!turn && !!e.turnId && e.turnId !== turn;
    if (!row.askUserExchanges.some(misplaced)) continue;
    rows[i] = {
      ...row,
      askUserExchanges: row.askUserExchanges.map((e) =>
        misplaced(e)
          ? (saved.askUserExchanges!.find((own) => own.requestId === e.requestId) ?? e)
          : e,
      ),
    };
  }
}

/** The outcomes and drafts only this page holds, before a new socket drops an
 * unsettled replay (#6832). The host may cut any number of them in a row. */
function carryReplay(buffer: SessionChat): SessionChat["carried"] {
  const rows = buffer.replay?.base.messages ?? [];
  const asks = rows.flatMap((m) => m.askUserExchanges?.filter((e) => e.turnId) ?? []);
  const tools = rows.flatMap((m, i) =>
    m.toolCalls.flatMap((tool) => {
      const turnId = toolTurnAt(rows, i, tool);
      const finished =
        turnId &&
        tool.status === "complete" &&
        (tool.output !== undefined || tool.outputCut || tool.isError);
      return (tool.readOnly && tool.readOnly !== "unlisted") || finished ? [{ tool, turnId }] : [];
    }),
  );
  const { carried } = buffer;
  return {
    asks: [
      ...asks,
      ...(carried?.asks.filter(
        (old) =>
          !asks.some(
            (e) => e.requestId === old.requestId && e.turnId === old.turnId && sameAskKind(e, old),
          ),
      ) ?? []),
    ],
    tools: [
      ...tools,
      ...(carried?.tools.filter(
        (old) => !tools.some((t) => t.tool.id === old.tool.id && t.turnId === old.turnId),
      ) ?? []),
    ],
  };
}

/**
 * A request re-sent after a cold resume can precede its tool's page. Until
 * then addExchange draws it on its turn, or in a shell. Older reads
 * have no following request replay, so move that card (including any
 * intervening receipt or dismissal) onto the tool. A reconnect can also bring
 * the tool of a question drawn on a prompt's shell or a running turn's
 * empty answer. The host still says which questions await answers.
 */
export function reconcileAsks(rows: ChatMessage[], previous: ChatMessage[], page?: SessionChat) {
  let slot = page?.askUser ?? null;
  const known = new Map<string, AskUserExchange>();
  const owners = new Map<AskUserExchange, ChatMessage>();
  for (const m of previous) {
    for (const e of m.askUserExchanges ?? []) {
      if (!e.turnId) continue;
      known.set(e.requestId, e);
      owners.set(e, m);
    }
  }
  if (page?.askUser && !known.has(page.askUser.requestId))
    known.set(page.askUser.requestId, page.askUser);
  if (!known.size) return slot;

  const lastPrompt = rows.findLastIndex((m) => m.role === "user");
  const temporary = new Map<AskUserExchange, number>();
  const atHome = (i: number, owner?: ChatMessage) =>
    !!owner && promptIdAt(rows, i) === promptIdAt(previous, previous.indexOf(owner));
  /** Whether a step that names no turn can hold this request. Another card
   * already drawn on the step, a different question or outcome, or a step
   * under the request's own prompt all say it is an earlier or later use. */
  const ownStep = (
    i: number,
    saved: AskUserExchange,
    live: AskUserExchange,
    owner?: ChatMessage,
  ) => {
    const { requestId } = live;
    if (owner?.id === rows[i]!.id) return true;
    if (!sameQuestion(saved, live) || !sameOutcome(saved, live)) return false;
    const repeats = previous.find((m) => m.id === rows[i]!.id);
    if (repeats?.askUserExchanges?.some((e) => e.requestId === requestId && e !== live))
      return false;
    // A finished call is not proof that the request still pending here
    // finished, unless both answer one prompt. The host asks again if it did not.
    if (!isSettledExchange(live))
      return !!page || !isSettledExchange(saved) || (i > lastPrompt && atHome(i, owner));
    return (
      atHome(i, owner) ||
      !rows.some(
        (m, at) =>
          at !== i &&
          atHome(at, owner) &&
          m.toolCalls.some((t) => t.id === requestId && isAskExchangeTool(t)),
      )
    );
  };
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (!row.askUserExchanges) continue;
    const turn = replyTurnAt(rows, i);
    const exchanges = row.askUserExchanges.map((saved) => {
      const live = known.get(saved.requestId);
      if (!live || !sameAskKind(live, saved)) return saved;
      if (!row.toolCalls.some((t) => t.id === saved.requestId && isAskExchangeTool(t))) {
        if (saved === live) temporary.set(live, i);
        return saved;
      }
      // A repeated, completed step can have learned its turn from the
      // earlier request. A later shell with the same id does not own it.
      if (!turn && !saved.turnId && isSettledExchange(saved) && previous[i]?.id === row.id) {
        const earlier = previous[i]!.askUserExchanges?.find(
          (e) =>
            e.turnId &&
            e.requestId === saved.requestId &&
            sameAskKind(e, saved) &&
            isSettledExchange(e),
        );
        if (earlier && earlier !== live) return { ...saved, turnId: earlier.turnId };
      }
      const binding = saved.turnId ?? turn;
      if (binding && live.turnId && binding !== live.turnId) return saved;
      const owner = owners.get(live);
      if (!binding && !ownStep(i, saved, live, owner)) return saved;
      // An earlier answer must not take the new request's turn. A deferred
      // question can still be waiting on an older page, past later prompts.
      const repeated = owner?.id === row.id;
      if (
        !binding &&
        !repeated &&
        !(isSettledExchange(live) && atHome(i, owner)) &&
        i < lastPrompt &&
        (isSettledExchange(saved) || !live.deferred)
      )
        return saved;
      known.delete(saved.requestId);
      const bound = saved.turnId || !live.turnId ? saved : { ...saved, turnId: live.turnId };
      // Older reads never re-announce requests. Keep a confirmed late
      // answer or receipt, but a saved deferral ends a stale direct ask.
      // A direct question keeps its draft or dismissal when it moves
      // onto its tool, even if a longer step has a new row id. The host
      // must confirm an awaiting card again.
      const moving = page
        ? !saved.terminal || (saved.deferred && live.deferred) || isSettledExchange(live)
        : !live.deferred && !saved.terminal && !closedUnheard(live);
      const dismissed = live.cancelled && !live.terminal;
      const card =
        (moving || dismissed) && !isSettledExchange(saved)
          ? live
          : (saved.deferred || closedUnheard(live)) && !isSettledExchange(saved)
            ? keepAskDraft(live, bound)
            : bound;
      if (slot?.requestId === live.requestId && slot.turnId === live.turnId) slot = card;
      return card;
    });
    if (exchanges.some((e, at) => e !== row.askUserExchanges![at]))
      rows[i] = { ...row, askUserExchanges: exchanges };
  }
  for (const [live, at] of temporary) {
    if (known.has(live.requestId)) continue;
    const owner = rows[at]!;
    rows[at] = { ...owner, askUserExchanges: owner.askUserExchanges!.filter((e) => e !== live) };
  }
  // Its turn can have put an approval, a failure or a notice in the shell since.
  const shell = rows.findIndex(
    (m) =>
      m.turnShell &&
      m.askUserExchanges?.length === 0 &&
      !m.parts.length &&
      !m.failure &&
      !m.runtimeNotice,
  );
  if (shell >= 0) rows.splice(shell, 1);
  // A changed range can omit an unpublished tool and the temporary row.
  // Leave the request where addExchange would draw it until it is published.
  if (page) {
    for (const live of known.values()) {
      if (temporary.has(live) || isSettledExchange(live) || live.terminal) continue;
      drawAsk(rows, live);
    }
  }
  return slot;
}

/** Shared tools keep their chronological IDs even when either copy missed a call. */
function compatibleToolOrder(a: ToolCall[], b: ToolCall[]): boolean {
  const aIds = new Set(a.map((t) => t.id)),
    bIds = new Set(b.map((t) => t.id));
  const sharedA = a.filter((t) => bIds.has(t.id)),
    sharedB = b.filter((t) => aIds.has(t.id));
  return (
    sharedA.every((t, i) => t.id === sharedB[i]?.id) &&
    (sharedA.length > 0 || !a.length || !b.length)
  );
}

/** The host's display-size bound must not shorten text the page already drew. */
function keepUnclippedText(next: string | undefined, old: string | undefined): string | undefined {
  const elision = next?.match(/\n…\[\d+ chars elided\]$/);
  return elision && old?.startsWith(next!.slice(0, elision.index)) ? old : next;
}

/** Clipped blocks may split a live text part differently from stored entries. */
function restoreClippedParts(parts: MessagePart[], old: ChatMessage): MessagePart[] {
  const offsets = { text: 0, thinking: 0 };
  return parts.map((part, index) => {
    if (part.kind === "tool") return part;
    const prior = old.parts
      .filter((p) => p.kind === part.kind)
      .map((p) => (p as { text: string }).text);
    const all = prior.join("") || (part.kind === "text" ? old.content : (old.thinking ?? ""));
    const at = offsets[part.kind];
    const elision = part.text.match(/\n…\[(\d+) chars elided\]$/);
    let text = part.text;
    if (elision && all.startsWith(text.slice(0, elision.index), at)) {
      // Restore through the drawn block containing this prefix, rather than
      // swallowing later blocks around a tool or thinking section.
      let end = 0;
      for (const block of prior) {
        end += block.length;
        if (end >= at + elision.index! && end > at) break;
      }
      // Stored blocks can share one live block across missed intervening
      // parts. Nonfinal prefixes stop at their stored text boundary.
      if (parts.slice(index + 1).some((p) => p.kind === part.kind))
        end = Math.min(end, at + elision.index! + Number(elision[1]));
      text = all.slice(at, prior.length ? end : all.length);
    }
    offsets[part.kind] = all.startsWith(text, at) ? at + text.length : at;
    return text === part.text ? part : { ...part, text };
  });
}

const textIn = (parts: MessagePart[]): string =>
  parts.map((part) => (part.kind === "text" ? part.text : "")).join("");

/** A message's text parts, in order. */
export function textsOf(m: ChatMessage): string[] {
  return m.parts.flatMap((part) => (part.kind === "text" && !isCutNotice(part) ? [part.text] : []));
}

/**
 * A pending approval omitted by a history replay is deliberately kept as
 * `restored` with `approvalTurnId: undefined` (#1013, #5404): its pre-reconnect
 * turn has not been re-confirmed by the host, so clearing it keeps
 * `closureFromEnvelope` returning `"unlisted"` instead of guessing
 * answered/ended from stale turn attribution, and ensures a reply without a
 * known turn is refused under `PROTOCOL_REV_CLIENT_ECHO` (#5391) rather than
 * sent and locally resolved until a fresh `tool_approval_request` supplies one.
 */
function retainOmittedApproval(t: ToolCall): ToolCall {
  return t.status === "pending_approval"
    ? { ...t, restored: true as const, approvalTurnId: undefined }
    : t;
}

function retainOmittedMessage(m: ChatMessage): ChatMessage {
  const hasPending = m.toolCalls.some((t) => t.status === "pending_approval");
  if (!m.isStreaming && !hasPending) return m;
  return {
    ...m,
    ...(m.isStreaming ? { turnId: undefined, streamTurnId: m.turnId ?? m.streamTurnId } : {}),
    ...(hasPending ? { toolCalls: m.toolCalls.map(retainOmittedApproval) } : {}),
  };
}

/**
 * A request drawn before its reply began stands in a shell of its own, and
 * the reply's text follows in a second row. A page that joined between two
 * saved steps draws the shell below the first of them. The host saves both
 * rows as one message. Join them when history brings that message, so what is
 * drawn is reconciled with it and not kept beside it. A shell whose reply
 * history does not hold stays as it is.
 */
function joinShells<T extends Pick<SessionChat, "messages">>(drawn: T, next: ChatMessage[]): T {
  const rows = [...drawn.messages];
  for (let i = 0; i < rows.length && i <= next.length; i++) {
    const shell = rows[i]!;
    const turn = drawnTurnOf(shell);
    if (!shell.turnShell || !turn) continue;
    if (holdsShell(shell, rows[i - 1], next, i - 1)) {
      rows.splice(--i, 2, joinShell(shell, rows[i]!, true));
      continue;
    }
    const reply = rows[i + 1];
    const saved = next[i];
    if (reply?.role !== "assistant" || reply.turnShell || saved?.role !== "assistant") continue;
    // `keepUnsaved` puts the cards of a turn that failed here with its failure.
    if (failedHere(reply)) continue;
    if (drawnTurnOf(reply) !== turn) continue;
    const owner = replyTurnAt(next, i);
    if (owner && owner !== turn) continue;
    rows.splice(i, 2, joinShell(shell, reply));
  }
  return rows.length === drawn.messages.length ? drawn : { ...drawn, messages: rows };
}

const holdsAsk = (saved: ChatMessage, asks: AskUserExchange[] = []) =>
  asks.some((e) => saved.toolCalls.some((t) => t.id === e.requestId));

/**
 * A page that joined a turn between two of its steps draws the reply below the
 * step it read. Claude saves the two as one message. Join them when history
 * brings that message, so what the page has drawn is not kept beside it.
 */
function joinGrownStep<T extends Pick<SessionChat, "messages">>(drawn: T, next: ChatMessage[]): T {
  const at = drawn.messages.findIndex((m) => m.role === "assistant" && m.isStreaming) - 1;
  const step = drawn.messages[at];
  const saved = next[at];
  if (step?.role !== "assistant" || saved?.role !== "assistant") return drawn;
  const reply = drawn.messages[at + 1]!;
  if (drawnTurnOf(step) || (saved.turnId && saved.turnId !== drawnTurnOf(reply))) return drawn;
  const since = grownStep(saved, step);
  const grew =
    savedLength(drawnText(reply), drawnText(since)) ||
    holdsAnyCall(since, reply.toolCalls) ||
    holdsAsk(since, reply.askUserExchanges);
  if (!grew) return drawn;
  return { ...drawn, messages: drawn.messages.toSpliced(at, 2, joinShell(step, reply)) };
}

/** Whether the step drawn above a shell is saved with every call the shell
 * shows, or with a question asked on it. A call that step already showed
 * is an earlier use of the ID. */
function holdsShell(
  shell: ChatMessage,
  step: ChatMessage | undefined,
  next: ChatMessage[],
  at: number,
): boolean {
  const saved = next[at];
  if (step?.role !== "assistant" || saved?.role !== "assistant") return false;
  const own = drawnTurnOf(shell);
  if ([replyTurnAt([step], 0), replyTurnAt(next, at)].some((turn) => turn && turn !== own))
    return false;
  const { toolCalls } = shell;
  if (!toolCalls.length) return holdsAsk(grownStep(saved, step), shell.askUserExchanges);
  return toolCalls.every(
    (t) =>
      !step.toolCalls.some((own) => own.id === t.id) &&
      saved.toolCalls.some((own) => own.id === t.id && savedCallMatches(own, t.name, t.input)),
  );
}

/**
 * A running reply that names no turn takes the requests that arrive. If
 * history says it is another turn's, they go to a shell of their own turn.
 */
function splitRequests(reply: ChatMessage, owner: string): ChatMessage[] {
  const foreign = (turn?: string) => !!turn && turn !== owner;
  const asks = reply.askUserExchanges?.filter((e) => foreign(e.turnId)) ?? [];
  const tools = reply.toolCalls.filter(
    (t) => t.status === "pending_approval" && foreign(t.approvalTurnId ?? t.requestTurnId),
  );
  const turnId = asks[0]?.turnId ?? tools[0]?.approvalTurnId ?? tools[0]?.requestTurnId;
  if (!turnId) return [reply];
  const moved = withCalls(reply, tools);
  return [
    {
      ...withCalls(
        reply,
        reply.toolCalls.filter((t) => !tools.includes(t)),
      ),
      askUserExchanges: reply.askUserExchanges?.filter((e) => !asks.includes(e)),
    },
    {
      id: JSON.stringify(["request-shell", reply.id, turnId]),
      role: "assistant",
      content: "",
      isStreaming: false,
      timestamp: reply.timestamp,
      turnShell: true,
      turnId,
      toolCalls: moved.toolCalls,
      parts: moved.parts.filter((part) => part.kind === "tool"),
      ...(asks.length ? { askUserExchanges: asks } : {}),
    },
  ];
}

/**
 * A request awaiting an answer is drawn above the reply that runs. If history
 * holds that reply, or its prompt, in the request's place, the request's turn
 * is not saved yet. Move the request below, so the reply is reconciled with
 * its own saved copy and not kept beside it. If history says that the
 * reply is the request's own, whose turn ended meanwhile, they are one row.
 */
function placeRequests<T extends Pick<SessionChat, "messages">>(drawn: T, next: ChatMessage[]): T {
  const rows = drawn.messages;
  const end = rows.findLastIndex((m) => m.isStreaming);
  if (end < 0) return drawn;
  const reply = rows[end]!;
  const turn = replyTurnAt(rows, end);
  const from = rows[end - 1]?.role === "user" ? end - 1 : end;
  let start = from;
  while (rows[start - 1]?.turnShell && drawnTurnOf(rows[start - 1]!) !== turn) start--;
  const shells = rows.slice(start, from);
  const at = start + end - from;
  const answer = next[at];
  const owner = answer && replyTurnAt(next, at);
  if (from < end && (next[start]?.role !== "user" || next[start]!.content !== rows[from]!.content))
    return drawn;
  if (answer) {
    if (answer.role !== "assistant") return drawn;
    if (shells.some((shell) => drawnTurnOf(shell) === owner)) {
      // Text alone does not prove it: a later prompt can have the same words. A
      // reply that history brought before is the one it holds there now.
      const own =
        !reply.parts.length ||
        (reply.fromHistory && includesDrawnText(drawnText(answer), drawnText(reply)));
      return own ? { ...drawn, messages: joinRunningShell(rows, owner!) } : drawn;
    }
    if (owner && turn ? owner !== turn : !includesDrawnText(drawnText(answer), drawnText(reply)))
      return drawn;
  } else if (from === end || next.length !== at) return drawn;
  const split = owner && !turn ? splitRequests(reply, owner) : [reply];
  if (!shells.length && split.length === 1) return drawn;
  const messages = [
    ...rows.slice(0, start),
    ...rows.slice(from, end),
    ...split,
    ...shells,
    ...rows.slice(end + 1),
  ];
  return { ...drawn, messages };
}

/** An ended reply without the calls that history holds in another one. The page
 * draws a later turn's call on it until it learns that the reply ended. */
function withoutCallsOf(
  reply: ChatMessage,
  others: ChatMessage[],
  saved: ChatMessage[],
): ChatMessage {
  const holds = (rows: ChatMessage[], t: ToolCall) => rows.some((m) => holdsAnyCall(m, [t]));
  const toolCalls = reply.toolCalls.filter((t) => holds(saved, t) || !holds(others, t));
  return toolCalls.length === reply.toolCalls.length ? reply : withCalls(reply, toolCalls);
}

/**
 * The page missed the end of `reply`, whose turn is saved in full, and has
 * drawn what came since on it. That belongs to a later turn: split it off.
 */
function splitLater(reply: ChatMessage, saved: ChatMessage[]): [ChatMessage, ChatMessage?] {
  const isSaved = (t: ToolCall) => saved.some((m) => holdsAnyCall(m, [t]));
  const own: MessagePart[] = [];
  const later: MessagePart[] = [];
  for (const part of reply.parts) {
    const from = laterFrom(part);
    if (part.kind === "tool") {
      (from === undefined && isSaved(reply.toolCalls[part.toolIndex]!) ? own : later).push(part);
      continue;
    }
    if (from !== 0) own.push(cutText(part, 0, from));
    if (from !== undefined) later.push({ kind: part.kind, text: part.text.slice(from) });
  }
  if (!later.length) return [reply];
  const holding = (m: ChatMessage, parts: MessagePart[]): ChatMessage => {
    const texts = (kind: "text" | "thinking") =>
      parts.flatMap((p) => (p.kind === kind ? [p.text] : [])).join("");
    const toolCalls = parts.flatMap((p) =>
      p.kind === "tool" ? [reply.toolCalls[p.toolIndex]!] : [],
    );
    let toolIndex = 0;
    return {
      ...m,
      content: texts("text"),
      thinking: texts("thinking"),
      toolCalls,
      parts: parts.map((p) => (p.kind === "tool" ? { kind: "tool", toolIndex: toolIndex++ } : p)),
    };
  };
  return [
    holding({ ...reply, isStreaming: false }, own),
    holding(
      {
        id: JSON.stringify(["later-reply", reply.id]),
        role: "assistant",
        content: "",
        toolCalls: [],
        parts: [],
        isStreaming: true,
        timestamp: reply.timestamp,
      },
      later,
    ),
  ];
}

/**
 * History names a turn on its last row, once the turn has ended, so it then
 * holds all of that turn. The page can have drawn the turn in fewer rows (one
 * reply for several saved steps) or in more (a reply that went on below a
 * saved row). Give the turn the rows history has, so that it is drawn once and
 * what stands below it keeps its own place. Without `running`, a turn whose
 * end the page has not seen waits. What such a reply holds of the next turn
 * goes to that turn's reply. A prompt that only history has takes its place too.
 * Rows that are `linedUp` have their places up to the last turn the page drew.
 */
function placeEndedTurns<T extends Pick<SessionChat, "messages" | "isStreaming">>(
  drawn: T,
  next: ChatMessage[],
  running = true,
  linedUp?: LinedUp,
): T {
  let rows = drawn.messages;
  for (const [end, last] of next.entries()) {
    const turn = last.turnId;
    let to = turn ? rows.findLastIndex((m) => !m.turnShell && drawnTurnOf(m) === turn) : -1;
    if (linedUp && !isLastDrawn(rows, to, next, end)) continue;
    const first =
      1 +
      next
        .slice(0, end)
        .findLastIndex((m) => m.role === "user" || (!!m.turnId && !(linedUp && m.turnId === turn)));
    // The page has the prompt, and right below it the next prompt or its reply:
    // it has not drawn this one.
    const below = rows[first];
    if (
      turn &&
      to < 0 &&
      next[end + 1]?.role === "user" &&
      rows[first - 1]?.content === next[first - 1]?.content &&
      below &&
      (below.role === "user" || isLaterTurn(below, turn))
    ) {
      const reply = next.slice(first, end + 1);
      const others = next.slice(end + 1);
      rows = rows.toSpliced(first, 1, ...reply, withoutCallsOf(below, reply, others));
    }
    if (to < 0 || (!running && rows[to]!.isStreaming)) continue;
    let from =
      1 +
      rows
        .slice(0, to)
        .findLastIndex((m) => ![undefined, turn].includes(drawnTurnOf(m)) || m.role === "user");
    const steps = next.slice(first, end);
    const prompt = next[first - 1];
    if (linedUp) {
      // What stands above the place of this turn is another one's.
      const lacks = prompt?.role === "user" && rows[first - 1]?.role !== "user";
      from = Math.max(from, lacks ? first - 1 : first);
      if (from > to || rows.slice(from, to + 1).some(failedHere)) continue;
    }
    if (prompt?.role === "user" && rows[from - 1]?.role !== "user") {
      rows = rows.toSpliced(from++, 0, prompt);
      to++;
    }
    // Nothing runs once history ends on a turn it names.
    if (!next.at(-1)!.turnId) {
      const [own, later] = splitLater(rows[to]!, [...steps, last]);
      // The page can have drawn more of the running turn below it.
      const prompted = rows.findIndex((m, i) => i > to && m.role === "user");
      const below = rows.slice(to + 1, prompted < 0 ? undefined : prompted);
      // What stands below makes way: only the last row is reconciled as the
      // reply that runs, and history brings the rest.
      if (later && !below.length) rows = [...rows.slice(0, to), own, later];
      else if (below.length && (later || rows[to]!.isStreaming)) {
        const { turnShell: _shell, ...reply } = [...(later ? [later] : []), ...below].reduceRight(
          (reply, m) => joinShell(m, reply),
        );
        rows = [
          ...rows.slice(0, to),
          { ...own, isStreaming: false },
          { ...reply, isStreaming: true },
          ...rows.slice(to + 1 + below.length),
        ];
      }
    }
    const others = next.filter((_, i) => i < first || i > end);
    const own = rows.slice(from, to + 1).map((m) => withoutCallsOf(m, others, [...steps, last]));
    if (own.length === steps.length + 1) {
      if (own.some((m, i) => m !== rows[from + i])) rows = rows.toSpliced(from, own.length, ...own);
      continue;
    }
    const above = own.slice(0, steps.length);
    // The saved reply holds what the rows before the last one add to it.
    const reply =
      own.length > steps.length
        ? joinUnsaved(own.slice(steps.length), last)
        : afterPublishedSteps(above.pop()!, steps, last, true);
    rows = [
      ...rows.slice(0, from),
      ...steps.map((step, i) => above[i] ?? step),
      reply,
      ...rows.slice(to + 1),
    ];
  }
  const shell = rows.at(-1);
  // Of the rows that are lined up, only such a shell can still lack its prompt.
  const placesPrompt =
    !linedUp || (!!shell?.turnShell && isAnswered(shell) && drawnTurnOf(shell) === linedUp.running);
  rows = runLastShell(placesPrompt ? placeLastPrompt(rows, next) : rows, next);
  if (rows === drawn.messages) return drawn;
  return { ...drawn, messages: rows, isStreaming: drawn.isStreaming || !!rows.at(-1)!.isStreaming };
}

/** Rows that `withoutUnsaved` lined up with history, and the host's running turn. */
interface LinedUp {
  running?: string;
}

/** Whether `next` ends at `end` the turn that the page drew last, whose lowest row is `to`. */
const isLastDrawn = (rows: ChatMessage[], to: number, next: ChatMessage[], end: number): boolean =>
  to >= 0 &&
  !rows.slice(to).some((m) => m.role === "user" || failedHere(m)) &&
  // A host can name a turn on each of its rows.
  !(next[end + 1]?.role === "assistant" && next[end + 1]!.turnId === next[end]!.turnId);

/** Another client's prompt is known only from history. Give the rows that answer
 * it their place below it. An empty reply can be a greeting's, and answers none. */
function placeLastPrompt(rows: ChatMessage[], next: ChatMessage[]): ChatMessage[] {
  const last = rows.at(-1);
  const turn = last && drawnTurnOf(last);
  if (
    turn
      ? next.some((m) => m.turnId === turn)
      : !last?.parts.length && !last?.askUserExchanges?.length
  )
    return rows;
  const at = 1 + rows.findLastIndex((m) => m.role === "user" || drawnTurnOf(m) !== turn);
  const isPlace =
    at < rows.length &&
    !rows.slice(0, at).some((m) => m.isStreaming) &&
    next[at]?.role === "user" &&
    next.findLastIndex((m) => m.role === "user") === at &&
    rows
      .slice(0, at)
      .every(
        (m, i) => m.role === next[i]!.role && (m.role !== "user" || m.content === next[i]!.content),
      );
  if (!isPlace) return rows;
  const reply = rows.slice(at);
  while (reply.length > 1 && reply[0]!.turnShell)
    reply.splice(0, 2, joinShell(reply[0]!, reply[1]!));
  return [...rows.slice(0, at), next[at]!, ...reply];
}

const isAnswered = (shell: ChatMessage): boolean =>
  shell.toolCalls.some((t) => t.status !== "pending_approval") ||
  !!shell.askUserExchanges?.some((e) => isSettledExchange(e) && !e.cancelled);

/** A shell that got its call or its question answered is the start of a running
 * reply, and stands for all that is drawn of it. History ends before that reply, or
 * on an open step of it, which can still lack the call. The host does not send an
 * answered question again, so until then only the page shows it (#6950). */
function runLastShell(rows: ChatMessage[], next: ChatMessage[]): ChatMessage[] {
  const shell = rows.at(-1);
  // A turn that failed here is over, whatever its request was answered with.
  if (failedHere(shell)) return rows;
  if (!shell?.turnShell || !isAnswered(shell)) return rows;
  const last = next.at(-1);
  if (!last || !holdsAnyCall(last, shell.toolCalls)) {
    // Another use of the ID is another step.
    const other = last?.toolCalls.some((own) => shell.toolCalls.some((t) => t.id === own.id));
    if (other || next.some((m) => holdsAnyCall(m, shell.toolCalls))) return rows;
  }
  const { turnShell: _shell, ...reply } = shell;
  return [...rows.slice(0, -1), { ...reply, isStreaming: true }];
}

// A turn the page saw end comes first, so that the prompt and request below it
// line up with history. One it still draws as running keeps its row for the
// steps before the last, which can still join a request to it.
const placeShells = (drawn: Drawn, next: ChatMessage[], linedUp?: LinedUp): Drawn => {
  const at = drawn.messages.findLastIndex((m) => m.isStreaming);
  const owner = at < 0 ? undefined : replyTurnAt(next, at);
  const row = drawn.messages[at];
  const answered =
    !!row?.toolCalls.length &&
    row.toolCalls.every((t) => t.requestTurnId && t.status !== "pending_approval");
  const rows = owner && answered ? settleOlderReply(drawn.messages, owner) : drawn.messages;
  if (rows !== drawn.messages) drawn = { ...drawn, messages: rows };
  const placed = placeEndedTurns(
    joinShells(
      placeRequests(
        placeEndedTurns(joinGrownStep(joinShells(drawn, next), next), next, false, linedUp),
        next,
      ),
      next,
    ),
    next,
    true,
    linedUp,
  );
  const live = placed.messages.at(-1);
  if (placed === drawn || !live?.isStreaming || !isEmptyReply(live)) return placed;
  return { ...placed, messages: placed.messages.with(-1, { ...live, heldEmpty: true }) };
};

function holdsAnyCall(saved: ChatMessage, calls: ToolCall[]): boolean {
  return calls.some((t) =>
    saved.toolCalls.some((own) => own.id === t.id && savedCallMatches(own, t.name, t.input)),
  );
}

const isClipped = (saved: CutMessage) =>
  !!saved.cutCalls || /\n…\[\d+ chars elided\]/.test(drawnText(saved));

/** A row while it is reconciled. The host sends a long row with its answered
 * questions and its first calls only, and a notice that counts the other calls,
 * and the questions among them. Those counts are kept here meanwhile, so the
 * notice is not compared, moved or cut as text of the reply. */
type CutMessage = ChatMessage & { cutCalls?: number; cutAsks?: number };

const NOTICE = /^\n…\[(\d+) tool calls elided\](?:\n…\[(\d+) questions among them\])?$/;

/** The counts once the page has put back `calls`, which the host cut. */
const withoutCut = ({ cutCalls, cutAsks }: CutMessage, calls: ToolCall[]) => ({
  cutCalls: cutCalls && Math.max(0, cutCalls - calls.length),
  cutAsks: cutAsks && Math.max(0, cutAsks - calls.filter(isAskExchangeTool).length),
});

function withoutNotice(m: ChatMessage, at: number): CutMessage {
  const part = m.parts[at];
  if (part?.kind !== "text") return m;
  const parts = m.parts.toSpliced(at, 1);
  const from = m.content.lastIndexOf(part.text);
  const [, cutCalls, cutAsks = 0] = NOTICE.exec(part.text.trimEnd())!;
  return {
    ...m,
    parts,
    content:
      m.content === textIn(m.parts)
        ? textIn(parts)
        : from < 0
          ? m.content
          : m.content.slice(0, from) + m.content.slice(from + part.text.length),
    cutCalls: Number(cutCalls),
    cutAsks: Number(cutAsks),
  };
}

/** The page's own rows: it has marked the notice. */
const hideNotices = (rows: ChatMessage[]): CutMessage[] =>
  rows.map((m) => withoutNotice(m, m.parts.findIndex(isCutNotice)));

/** Rows the host sent: the notice is their last part. A reply can end with the same
 * words. That shows only if the page `drew` them as text of that reply. */
function receiveNotices(rows: ChatMessage[], drew: CutMessage[] = []): CutMessage[] {
  const says = (parts: MessagePart[], text: string) =>
    parts.some((part) => part.kind === "text" && part.text.includes(text));
  return rows.map((m) => {
    const last = m.parts.at(-1);
    if (last?.kind !== "text" || !NOTICE.test(last.text) || !m.content.endsWith(last.text))
      return m;
    const isText =
      !says(m.parts.slice(0, -1), last.text) &&
      drew.some(
        (own) =>
          says(own.parts, last.text) &&
          (!m.toolCalls.length ||
            own.toolCalls.some((t) => m.toolCalls.some((o) => o.id === t.id))),
      );
    return isText ? m : withoutNotice(m, m.parts.length - 1);
  });
}

/** The notice goes last, where the host has it. What a running reply still writes
 * goes below it, so there it stands below the last call. */
function showNotice(m: CutMessage, next: ChatMessage[]): ChatMessage {
  if (!("cutCalls" in m)) return m;
  const { cutCalls, cutAsks, ...row } = m;
  if (!cutCalls) return row;
  // A turn that history names has ended, also if the page has yet to hear of it.
  const runs = row.isStreaming && !next.some((saved) => saved.turnId && saved.turnId === m.turnId);
  const asks = cutAsks ? `\n…[${Math.min(cutAsks, cutCalls)} questions among them]` : "";
  const text = `\n…[${cutCalls} tool calls elided]${asks}${runs ? "\n\n" : ""}`;
  const at = runs ? 1 + row.parts.findLastIndex((part) => part.kind === "tool") : row.parts.length;
  const parts = row.parts.toSpliced(at, 0, cutNotice(text));
  const drawn = row.content === textIn(row.parts) ? textIn(parts) : row.content + text;
  return { ...row, parts, content: drawn };
}

const showNotices = (rows: CutMessage[], next: ChatMessage[]): ChatMessage[] =>
  rows.map((m) => showNotice(m, next));

const withNotices = <T extends Pick<SessionChat, "messages">>(
  drawn: T,
  next: ChatMessage[],
): T => ({
  ...drawn,
  messages: showNotices(drawn.messages, next),
});

/** The row with a call the host cut from it, in its place among `drawn`: below the
 * nearest call above it that the row has, else above the nearest one below it. */
function placeCall(row: CutMessage, call: ToolCall, drawn: ToolCall[]): CutMessage {
  const own = drawn.findIndex((t) => t.id === call.id);
  const held = (t: ToolCall) => row.toolCalls.some((c) => c.id === t.id);
  const above = drawn.slice(0, own).findLast(held);
  const below = above ? undefined : drawn.slice(own + 1).find(held);
  const at = row.toolCalls.findIndex((t) => t.id === (above ?? below)?.id);
  const index = at < 0 ? row.toolCalls.length : above ? at + 1 : at;
  const isAt = (part: MessagePart) => part.kind === "tool" && part.toolIndex === at;
  const beside = at < 0 ? -1 : row.parts.findIndex(isAt);
  const place =
    beside < 0
      ? 1 + row.parts.findLastIndex((part) => part.kind === "tool")
      : above
        ? beside + 1
        : beside;
  const parts = row.parts.map((part) =>
    part.kind === "tool" && part.toolIndex >= index
      ? { ...part, toolIndex: part.toolIndex + 1 }
      : part,
  );
  return {
    ...row,
    toolCalls: row.toolCalls.toSpliced(index, 0, call),
    parts: parts.toSpliced(place, 0, { kind: "tool", toolIndex: index }),
  };
}

/**
 * Once a turn has ended, history holds all of it. What the page drew of it and
 * no row of it holds was cut from a long row: put it back there. The host
 * never sends that again, so only the page still has it.
 */
function restoreCut(next: CutMessage[], drawn: CutMessage[]): CutMessage[] {
  let rows = next;
  if (!next.some((m) => m.cutCalls)) return rows;
  for (const [end, { turnId }] of next.entries()) {
    if (!turnId) continue;
    const first = 1 + next.slice(0, end).findLastIndex((m) => m.role === "user" || !!m.turnId);
    const saved = next.slice(first, end + 1);
    if (!saved.some((m) => m.cutCalls)) continue;
    const holder = (holds: (m: CutMessage) => boolean | undefined) => {
      const at = rows.slice(first, end + 1).findIndex(holds);
      return at < 0 ? undefined : first + at;
    };
    /** The long row that holds the call drawn last before this one. */
    let long = first + saved.findLastIndex((m) => m.cutCalls);
    for (const [i, own] of drawn.entries()) {
      const turn = replyTurnAt(drawn, i);
      const before = long;
      for (const t of own.toolCalls) {
        // A saved step above a reply that runs on does not name its turn. A call
        // of a later turn can be drawn on this one's reply.
        if ((laterTurnOf(t) ?? turn ?? turnId) !== turnId) continue;
        const at = holder((m) => m.toolCalls.some((c) => c.id === t.id));
        if (at !== undefined && next[at]!.cutCalls) long = at;
        if (at !== undefined || !turn) continue;
        const to = rows[long]!.cutCalls ? long : (holder((m) => !!m.cutCalls) ?? long);
        const row = rows[to]!;
        rows = rows.with(to, { ...placeCall(row, t, own.toolCalls), ...withoutCut(row, [t]) });
      }
      for (const e of own.askUserExchanges ?? []) {
        if ((e.turnId ?? turn) !== turnId || !isSettledExchange(e)) continue;
        const shown = holder((m) => m.askUserExchanges?.some((c) => c.requestId === e.requestId));
        if (shown !== undefined) continue;
        // A page that joined has the card without its call. It was asked before
        // the calls that ran since.
        const at = own.cutCalls ? long : before;
        const row = rows[at]!;
        rows = rows.with(at, { ...row, askUserExchanges: [...(row.askUserExchanges ?? []), e] });
      }
    }
  }
  return rows;
}

/** A reply's text above and below a call it holds. */
function textsAround(m: ChatMessage, id: string): [string, string] {
  const at = m.parts.findIndex((p) => p.kind === "tool" && m.toolCalls[p.toolIndex]?.id === id);
  const texts = (parts: MessagePart[]) =>
    parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join("");
  return at < 0 ? ["", drawnText(m)] : [texts(m.parts.slice(0, at)), texts(m.parts.slice(at))];
}

/** The page missed text of the step it still draws, and has text that is not
 * saved yet. A clipped step is no sign of missed text. Text is saved in the order
 * it is drawn, so what stands on one side of a call is not looked for on the other. */
function missesText(live: ChatMessage, saved: ChatMessage): boolean {
  // A question can be drawn without its call.
  const call = [
    ...(live.askUserExchanges ?? []).map((e) => e.requestId),
    ...live.toolCalls.map((t) => t.id),
  ].findLast((id) => saved.toolCalls.some((own) => own.id === id));
  if (!live.isStreaming || !call || isClipped(saved)) return false;
  const drawn = textsAround(live, call);
  const held = textsAround(saved, call);
  return (
    !drawnText(saved).endsWith(drawnText(live)) &&
    !held.every((text, i) => includesDrawnText(drawn[i]!, text)) &&
    !drawn.every((text, i) => includesDrawnText(held[i]!, text))
  );
}

/** The page missed every call saved before the ones, or the text, it draws. Text
 * is saved before the call below it, so a step without text has it below. Below
 * the same prompt, a step that names no turn is the running turn's. If one of the
 * two has no text, nothing says that they are the same step: the reply goes on. */
function missesCalls(
  live: ChatMessage,
  saved: ChatMessage,
  samePrompt: boolean,
  samePlace: boolean,
): boolean {
  if (!live.isStreaming || holdsAnyCall(saved, live.toolCalls)) return false;
  if (compatibleToolOrder(live.toolCalls, saved.toolCalls))
    return saved.toolCalls.length > live.toolCalls.length && !drawnText(saved);
  const same = samePlace && !saved.turnId;
  if (same && (!drawnText(live) || !drawnText(saved))) return true;
  // A call still without its input can be a saved one's first frame.
  const known = same && live.toolCalls.some((t) => t.status !== "streaming");
  return (samePrompt || known) && includesDrawnText(drawnText(saved), drawnText(live));
}

/** The page drew all that is saved of a reply, and more text below it. */
const goesOn = (drawn: string, saved: string): boolean =>
  drawn.startsWith(saved) && !!drawn.slice(saved.length).trim();

/** The rows that the page drew of a reply whose end asked for this read, for the one row
 * that the host has of them. That row can be just their start (the page opened below a
 * saved step), and then they stay together. Else the lowest one is what ran last. */
function joinUnsaved(rows: ChatMessage[], saved: ChatMessage): ChatMessage {
  const last = rows.at(-1)!;
  if (!last.readAgain || rows.length === 1) return last;
  const whole = rows.reduceRight((reply, row) => joinShell(row, reply));
  const text = drawnText(whole);
  const held = drawnText(saved);
  const unsavedCall =
    text.startsWith(held) &&
    whole.toolCalls.some((t) => !saved.toolCalls.some((own) => own.id === t.id));
  return goesOn(text, held) || unsavedCall ? whole : last;
}

/** A page opened during a turn missed the start of its reply. The host has saved that
 * start, and not the end: the drawn text begins with the last words of the saved text.
 * Only for the read that the turn's end asked for, and a row the host names as its own. */
function missesOpening(row: ChatMessage | undefined, saved: ChatMessage): boolean {
  if (!row?.readAgain || !saved.turnId || drawnTurnOf(row) !== saved.turnId) return false;
  const drawn = drawnText(row);
  const held = drawnText(saved);
  if (isClipped(saved) || drawn.startsWith(held) || held.includes(drawn)) return false;
  let size = Math.min(drawn.length, held.length);
  while (size >= SHORT && !held.endsWith(drawn.slice(0, size))) size--;
  return size >= SHORT && goesOn(drawn, drawn.slice(0, size));
}

/**
 * A history replay of a transcript already on screen (a reconnect's resume or
 * snapshot, #1013) keeps what it repeats: a message at the same place with the
 * same role and text keeps its id and time, so React keeps its node and the
 * reader's place. The streaming answer counts as repeated when one text
 * continues the other, and it stays streaming: the host's status after the
 * history says whether the turn is still running, and only that ends it.
 *
 * `kept` are the leading messages an earlier chunk of the same replay
 * already reconciled (#4747): they are taken as they are, and only the
 * messages after them are reconciled. The rules below that look at the whole
 * replay still see every message.
 *
 * A reply that `isCut` holds only what the host's last step of it can lack.
 */
function keepDrawnMessages(
  next: CutMessage[],
  previous: Pick<SessionChat, "messages" | "isStreaming">,
  partial = true,
  kept: ChatMessage[] = [],
  isCut = false,
): Pick<SessionChat, "messages" | "isStreaming"> {
  // Only the transcript's tail can still be streaming: a message after it
  // (a follow-up that started) means its turn is over.
  const tail = next.length - 1;
  let streaming = false;
  // A single streaming row may span several consecutive saved steps.
  // Merge only its unpublished remainder into the last step. Merging at
  // its old position also copies every later tool onto the first step.
  const drawn = previous.messages.at(-1);
  const start = previous.messages.length - 1;
  const drawnTurn = drawn?.turnId ?? drawn?.streamTurnId;
  // Steps drawn above the row from an earlier replay can have grown since.
  const first = 1 + next.slice(0, start).findLastIndex((m) => m.role === "user" || !!m.turnId);
  const split =
    !isCut &&
    previous.isStreaming &&
    drawn?.isStreaming &&
    start >= kept.length &&
    start <= tail &&
    first < tail &&
    next
      .slice(start)
      .every((m, i) => m.role === "assistant" && (!m.turnId || start + i === tail)) &&
    (!next[tail]!.turnId || !drawnTurn || next[tail]!.turnId === drawnTurn);
  const promptAbove = (rows: ChatMessage[]) =>
    rows.slice(0, start).findLast((m) => m.role === "user");
  const prompt = promptAbove(next);
  const drawnPrompt = promptAbove(previous.messages);
  // A prompt taken from history is no sign that the reply below it is the same.
  const samePlace = drawnPrompt?.content === prompt?.content;
  const samePrompt = samePlace && (!prompt || drawnPrompt !== prompt);
  const sameReply = !!split && samePrompt;
  const steps = split
    ? next
        .slice(first, tail)
        .map((m, i) => (first + i < start ? grownStep(m, previous.messages[first + i]!) : m))
    : [];
  const messages = [
    ...kept,
    ...next.slice(kept.length).map((received, at) => {
      const i = kept.length + at;
      if (split && i >= start && i < tail) return received;
      const endsReply = next[i + 1]?.role !== "assistant";
      const old =
        split && i === tail
          ? joinSaved(drawn!, steps, next[tail]!, sameReply, !!prompt && samePlace)
          : !isCut &&
              i === tail &&
              i === start &&
              (missesText(drawn!, received) ||
                missesCalls(drawn!, received, !!prompt && samePrompt, !!prompt && samePlace))
            ? joinSaved(drawn!, [], received, true)
            : endsReply && missesOpening(previous.messages[i], received)
              ? joinSaved(previous.messages[i]!, [], received, true)
              : previous.messages[i];
      if (!old || old.role !== received.role) return received;
      // A request shell stands for the entire reply. Its cards can belong
      // to any saved step, so never merge it into the first by position.
      // The last step is the shell's own if it holds one of its calls. It can
      // lack a later one.
      // The failure right below it says which row it is: `withoutUnsaved` paired them.
      if (
        old.turnShell &&
        (i < tail || !holdsAnyCall(received, old.toolCalls)) &&
        !cardsOf(old, previous.messages[i + 1]).length
      )
        return received;
      // The first step can look just like a live answer to another prompt.
      // Check the final step's owner before retaining text or tools.
      const knownTurn = old.turnId ?? old.streamTurnId;
      if (knownTurn && received.role === "assistant") {
        const owner = replyTurnAt(next, i);
        if (owner && owner !== knownTurn) return received;
      }
      const boundedTools =
        received.cutCalls !== undefined && compatibleToolOrder(received.toolCalls, old.toolCalls);
      const { content } = received;
      const unclippedContent = keepUnclippedText(content, old.content)!;
      const more = boundedTools
        ? old.toolCalls.filter((t) => !received.toolCalls.some((n) => n.id === t.id))
        : [];
      // A later turn's call can be drawn on this reply until its prompt is saved.
      // The host did not cut it from here.
      const turn = knownTurn ?? received.turnId;
      const cut = more.filter((t) => !turn || [undefined, turn].includes(laterTurnOf(t)));
      const left = withoutCut(received, cut);
      const filled = more.reduce(
        (row, t) => placeCall(row, retainOmittedApproval(t), old.toolCalls),
        received,
      );
      const m: CutMessage = {
        ...received,
        ...left,
        content: unclippedContent,
        thinking: keepUnclippedText(received.thinking, old.thinking),
        parts: restoreClippedParts(filled.parts, old),
        toolCalls: filled.toolCalls.map((tool) => ({
          ...tool,
          output: keepUnclippedText(
            tool.output,
            old.toolCalls.find((t) => t.id === tool.id)?.output,
          ),
        })),
      };
      if (/\n…\[\d+ chars elided\]/.test(content)) m.content = drawnText(m);
      if (
        content !== unclippedContent &&
        unclippedContent === old.content &&
        drawnText(old).startsWith(drawnText(m))
      )
        m.content = old.content;
      // The array bound can omit a new trailing block while the aggregate
      // still carries it. Keep drawn cards, then add the newly proven suffix.
      if (
        m.content.startsWith(old.content) &&
        m.content.length >= old.content.length &&
        (boundedTools ||
          m.content.length > old.content.length ||
          drawnText(m).length < drawnText(old).length) &&
        drawnText(m).length <= drawnText(old).length &&
        (!old.turnId || !m.turnId || old.turnId === m.turnId) &&
        compatibleToolOrder(old.toolCalls, m.toolCalls)
      ) {
        const retained = mergeLive(old, m);
        const suffix = m.content.slice(old.content.length);
        m.parts = suffix ? appendPart(retained.parts, "text", suffix) : retained.parts;
        m.toolCalls = retained.toolCalls;
      }
      const live = previous.isStreaming && old.isStreaming === true && m.role === "assistant";
      // Claude history adds separators to its aggregate across assistant
      // entries; the chronological text parts are the actual drawn text.
      const mine = drawnText(old),
        theirs = drawnText(m);
      const provenTurn = m.turnId && m.turnId === (old.turnId ?? old.streamTurnId);
      const clipped = received.parts.some(
        (p) => p.kind === "text" && /\n…\[\d+ chars elided\]$/.test(p.text),
      );
      const opening = received.parts.find((p) => p.kind === "text");
      // A bound cannot disprove this drawn continuation: retain even a short
      // shared opening until the scoped status settles its turn. Tool/request
      // identities and a different proven turn still reject a replacement.
      const boundedContinuation =
        boundedTools ||
        (clipped &&
          opening?.kind === "text" &&
          mine.length > 0 &&
          opening.text.length > 0 &&
          opening.text[0] === mine[0]);
      const endedHere = !!m.turnId && m.turnId === old.readAgain?.turnId;
      const continuing = live || !!(old.turnId ?? old.streamTurnId) || endedHere;
      const same =
        mine === theirs ||
        boundedContinuation ||
        (continuing &&
          (provenTurn ||
            theirs.startsWith(mine) ||
            mine.startsWith(theirs) ||
            (mine.length > 0 &&
              theirs.length > 0 &&
              (includesDrawnText(theirs, mine) || includesDrawnText(mine, theirs)))));
      // Text alone does not make it the same message: a tool-only answer has
      // none, and its cards keep state. A known turn or request must agree.
      const shared = Math.min(old.toolCalls.length, m.toolCalls.length);
      const compatibleTools = compatibleToolOrder(old.toolCalls, m.toolCalls);
      const sameTools =
        continuing || boundedContinuation
          ? compatibleTools || (live && provenTurn)
          : old.toolCalls.length === m.toolCalls.length &&
            old.toolCalls.slice(0, shared).every((t, k) => t.id === m.toolCalls[k]!.id);
      if (!same || !sameTools) return m;
      if (live && i === tail) {
        streaming = true;
        return { ...mergeLive(old, m), ...left };
      }
      // The host saved only the start of a turn whose end asked for this read.
      if (old.readAgain && endsReply && m.role === "assistant" && goesOn(mine, theirs)) {
        const whole = mergeLive(old, m);
        return {
          ...m,
          content: whole.content,
          parts: whole.parts,
          thinking: whole.thinking,
          toolCalls: whole.toolCalls,
          askUserExchanges: whole.askUserExchanges,
          blocks: whole.blocks,
          files: whole.files,
          readAgain: old.readAgain,
          id: old.id,
          timestamp: old.timestamp,
        };
      }
      if (
        (continuing &&
          m.role === "assistant" &&
          old.toolCalls.some((t) => !m.toolCalls.some((n) => n.id === t.id))) ||
        (boundedContinuation &&
          (boundedTools ||
            m.parts.some((p) => p.kind === "text" && /\n…\[\d+ chars elided\]$/.test(p.text))))
      ) {
        return { ...mergeLive(old, m), isStreaming: false, ...left };
      }
      return {
        ...m,
        id: old.id,
        timestamp: old.timestamp,
        ...(old.attachments ? { attachments: old.attachments } : {}),
      };
    }),
  ];
  // Another client can start a turn whose user message this page learns only
  // from history. Its live answer moves across that one inserted user, but
  // only when the whole earlier prefix repeats. Apply the same answer guards
  // at its new position; this never searches older answers for matching text.
  const live = previous.messages.at(-1);
  const liveAt = previous.messages.length - 1;
  // A connect greeting opens an empty placeholder even for a finished turn.
  // Only delivered progress or a known turn identifies an answer to move.
  if (
    previous.isStreaming &&
    live?.role === "assistant" &&
    live.isStreaming &&
    (live.turnId ||
      live.streamTurnId ||
      live.content ||
      live.thinking ||
      live.toolCalls.length ||
      live.askUserExchanges?.length) &&
    next[liveAt]?.role === "user" &&
    messages.slice(0, liveAt).every((m, i) => m.id === previous.messages[i]!.id)
  ) {
    if (next.length === previous.messages.length + 1 && next.at(-1)?.role === "assistant") {
      const answer = keepDrawnMessages(
        [next.at(-1)!],
        { messages: [live], isStreaming: true },
        false,
        [],
        isCut,
      );
      return {
        messages: [...messages.slice(0, -1), ...answer.messages],
        isStreaming: answer.isStreaming,
      };
    }
    // A chunk can stop at the inserted user. Keep the answer mounted until
    // its chunk arrives, including any deltas received between the chunks.
    if (partial && next.length === previous.messages.length) {
      return { messages: [...messages, retainOmittedMessage(live)], isStreaming: true };
    }
  }
  // The first frame can be only a prefix. Keep its matching drawn suffix
  // until the host's post-history status settles the replay: otherwise a
  // painted frame between WS tasks unmounts it and loses the scroll anchor.
  if (partial && next.length < previous.messages.length) {
    const suffix = previous.messages.slice(next.length).map(retainOmittedMessage);
    return { messages: [...messages, ...suffix], isStreaming: previous.isStreaming };
  }
  // A backend may keep an answer only once it ends, so a replay mid-turn can
  // stop just before the answer on screen. Everything else repeated: the
  // answer is still being written, and stays (the turn's end replays again).
  if (
    previous.isStreaming &&
    live?.role === "assistant" &&
    live.isStreaming &&
    next.length === previous.messages.length - 1 &&
    messages.every((m, i) => m.id === previous.messages[i]!.id)
  ) {
    return { messages: [...messages, retainOmittedMessage(live)], isStreaming: true };
  }
  return { messages, isStreaming: streaming };
}

/**
 * The live answer, from the page's copy and the host's: each may hold
 * progress the other lacks (text the page missed while away, a tool or
 * thinking that arrived while the history was read). A lagging copy cannot
 * erase text already drawn, even if it is longer; the other's tools join
 * the retained copy, and its outputs fill that copy's.
 * The turn is the history's alone: only a host-proven turn may let the
 * reader's view clear a tracker (D52 §4). The frames' turn stays for
 * correlation.
 */
function mergeLive(old: ChatMessage, m: CutMessage): ChatMessage {
  const thinkingSize = (message: ChatMessage) =>
    message.parts.reduce((n, p) => n + (p.kind === "thinking" ? p.text.length : 0), 0);
  const moreThinking = thinkingSize(m) > thinkingSize(old);
  const unresolvedClip = m.parts.some(
    (p) => p.kind === "text" && /\n…\[\d+ chars elided\]$/.test(p.text),
  );
  // A long row can come without the blocks below its cut calls. Its content
  // still has their text, but nothing places it.
  const base =
    unresolvedClip ||
    !includesDrawnText(m.cutCalls === undefined ? drawnText(m) : textIn(m.parts), drawnText(old)) ||
    (drawnText(old).length === drawnText(m).length &&
      !moreThinking &&
      m.toolCalls.length <= old.toolCalls.length)
      ? old
      : m;
  const other = base === old ? m : old;
  const theirs = new Map(other.toolCalls.map((t) => [t.id, t]));
  // A tool the other copy saw finish is that copy's, state and all: an
  // approval the host settled meanwhile is not offered again. An omitted
  // pending approval is normalized by `retainOmittedApproval` above (#5404).
  const toolCalls = base.toolCalls.map((t) => {
    const o = theirs.get(t.id);
    if ((!o || o.status === "pending_approval") && t.status === "pending_approval")
      return retainOmittedApproval(t);
    return o &&
      ((o.output !== undefined && t.output === undefined) ||
        ((t.status === "streaming" || t.status === "pending_approval") && o.status !== t.status))
      ? o
      : t;
  });
  let parts = [...base.parts];
  for (const t of other.toolCalls) {
    if (toolCalls.some((b) => b.id === t.id)) continue;
    {
      const sourceAt = other.parts.findIndex(
        (p) => p.kind === "tool" && other.toolCalls[p.toolIndex]?.id === t.id,
      );
      const following = sourceAt < 0 ? [] : other.parts.slice(sourceAt + 1);
      const preceding =
        sourceAt < 0
          ? []
          : other.parts
              .slice(0, sourceAt)
              .filter((p) => p.kind === "tool")
              .map((p) => other.toolCalls[p.toolIndex]!.id);
      const start =
        parts.findLastIndex(
          (p) => p.kind === "tool" && preceding.includes(toolCalls[p.toolIndex]!.id),
        ) + 1;
      let at = -1;
      // A text block can be the nearest shared boundary. A missed tool may
      // also have coalesced two drawn text blocks: split at that boundary.
      for (const next of following) {
        for (let index = start; index < parts.length; index++) {
          const part = parts[index]!;
          if (next.kind === "tool") {
            if (
              part.kind === "tool" &&
              toolCalls[part.toolIndex]!.id === other.toolCalls[next.toolIndex]!.id
            )
              at = index;
          } else if (
            part.kind === next.kind &&
            next.text.trim().length > 0 &&
            part.text.trim().length > 0
          ) {
            const needle = next.text.replace(/\n…\[\d+ chars elided\]$/, "");
            if (!needle.trim()) continue;
            const offset = part.text.indexOf(needle);
            if (offset >= 0 || needle.startsWith(part.text)) {
              at = index;
              if (offset > 0) {
                parts.splice(index, 1, cutText(part, 0, offset), cutText(part, offset));
                at++;
              }
            }
          }
          if (at >= 0) break;
        }
        if (at >= 0) break;
      }
      // A call the page missed stands below the text that is saved above it.
      if (at < 0 && sourceAt >= 0 && other === m) {
        let above = savedLength(textIn(parts), textIn(other.parts.slice(0, sourceAt)));
        for (at = 0; above > 0; at++) {
          const part = parts[at]!;
          if (part.kind !== "text") continue;
          if (part.text.length > above)
            parts.splice(at, 1, cutText(part, 0, above), cutText(part, above));
          above -= part.text.length;
        }
        at = Math.max(at, start);
      }
      parts.splice(at < 0 ? parts.length : at, 0, { kind: "tool", toolIndex: toolCalls.length });
    }
    // Same deliberate clearing as the drawn-base branch above (#5404): an
    // omitted pending approval kept from `old` has no host-confirmed turn
    // until a fresh `tool_approval_request` supplies one.
    toolCalls.push(other === old ? retainOmittedApproval(t) : t);
  }
  // The union's flat order must agree with its drawn chronology: the next
  // replay compares this list too, including a tool inserted in an old gap.
  const beforeOrder = [...toolCalls];
  const rank = new Map(
    parts.filter((p) => p.kind === "tool").map((p, i) => [beforeOrder[p.toolIndex]!.id, i]),
  );
  toolCalls.sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
  parts = parts.map((p) =>
    p.kind === "tool"
      ? { ...p, toolIndex: toolCalls.findIndex((t) => t.id === beforeOrder[p.toolIndex]!.id) }
      : p,
  );
  // Thinking stays between the text/tool parts that bracketed it. Host
  // aggregates add separators, so compare the drawn blocks, not that field.
  const body = parts.filter((p) => p.kind !== "thinking");
  const thinkingSlots = (source: MessagePart[], sourceTools: ToolCall[], remap = false) => {
    const slots = new Map<number, Extract<MessagePart, { kind: "thinking" }>[]>();
    let at = 0;
    for (const [index, part] of source.entries()) {
      if (part.kind !== "thinking") {
        at++;
        continue;
      }
      let slot = at;
      if (remap) {
        // A recovered tool changes numeric slots. Anchor thinking to a tool
        // this copy actually saw, rather than duplicating it at an old index.
        const before = source.slice(0, index).filter((p) => p.kind !== "thinking");
        const prior = before.findLastIndex((p) => p.kind === "tool");
        const after = source.slice(index + 1).filter((p) => p.kind !== "thinking");
        const following = after.findIndex((p) => p.kind === "tool");
        const anchor = prior >= 0 ? before[prior] : following >= 0 ? after[following] : undefined;
        if (anchor?.kind === "tool") {
          const target = body.findIndex(
            (p) =>
              p.kind === "tool" && toolCalls[p.toolIndex]?.id === sourceTools[anchor.toolIndex]?.id,
          );
          if (target >= 0) slot = prior >= 0 ? target + before.length - prior : target - following;
        }
      }
      slots.set(slot, [...(slots.get(slot) ?? []), part]);
    }
    return slots;
  };
  const slots = thinkingSlots(parts, toolCalls);
  for (const [at, blocks] of thinkingSlots(other.parts, other.toolCalls, true)) {
    const mine = slots.get(at) ?? [];
    if (blocks.reduce((n, p) => n + p.text.length, 0) > mine.reduce((n, p) => n + p.text.length, 0))
      slots.set(at, blocks);
  }
  parts = body.flatMap((part, at) => [...(slots.get(at) ?? []), part]);
  parts.push(...(slots.get(body.length) ?? []));
  const thinking =
    parts
      .filter((p) => p.kind === "thinking")
      .map((p) => p.text)
      .join("") || undefined;
  // Questions by request: one either copy saw settled is settled, and one
  // only the page has drawn stays (its card is the reader's).
  const settled = (e: AskUserExchange) =>
    e.answers !== undefined ||
    e.cancelled === true ||
    e.order !== undefined ||
    e.formAnswers !== undefined;
  const asks = new Map((base.askUserExchanges ?? []).map((e) => [e.requestId, e]));
  for (const e of other.askUserExchanges ?? []) {
    const mine = asks.get(e.requestId);
    if (!mine || (settled(e) && !settled(mine))) asks.set(e.requestId, e);
  }
  const askUserExchanges = asks.size ? [...asks.values()] : undefined;
  return {
    ...base,
    toolCalls,
    parts,
    thinking,
    askUserExchanges,
    // Terminal history is authoritative even when the drawn text is longer.
    failure: m.failure ?? base.failure,
    retryOfTurnId: m.failure ? m.retryOfTurnId : base.retryOfTurnId,
    retrySentAt: m.failure ? m.retrySentAt : base.retrySentAt,
    retryText: m.failure ? m.retryText : base.retryText,
    failureLive: m.failure ? undefined : base.failureLive,
    failureReceived: m.failure ? undefined : base.failureReceived,
    files: m.files ?? base.files,
    attachmentFiles: m.attachmentFiles ?? base.attachmentFiles,
    blocks: m.blocks ?? base.blocks,
    id: old.id,
    timestamp: old.timestamp,
    heldEmpty: undefined,
    isStreaming: true,
    turnId: m.turnId,
    streamTurnId: old.turnId ?? old.streamTurnId,
    hostRow: m,
  };
}

/** Text this long is placed in the saved text on its own. Shorter text can
 * match by chance, and text under `SHORT` always counts as that. */
const PIECE = 16;
const SHORT = 4;

/**
 * How much of `drawn` is in `saved`. The page can miss text while it is away,
 * so it drew pieces of the reply, in order. A short piece counts if it opens
 * the reply, if a longer one follows it, or if it ends what was drawn or saved.
 */
function savedLength(drawn: string, saved: string): number {
  if (drawn.startsWith(saved)) return saved.length;
  let end = 0;
  for (let at = 0, from = 0; at < drawn.length && from < saved.length;) {
    // The page drew text the host left out of a long block.
    const elided = saved.slice(from, from + 40).match(/^\n…\[(\d+) chars elided\]/);
    if (elided) {
      at += Number(elided[1]);
      from += elided[0].length;
      end = Math.min(at, drawn.length);
      continue;
    }
    const left = drawn.length - at;
    let size = Math.min(PIECE, left);
    let found = saved.indexOf(drawn.slice(at, at + size), from);
    while (found < 0 && size > SHORT) found = saved.indexOf(drawn.slice(at, at + --size), from);
    if (found < 0) break;
    while (size < left && found + size < saved.length && drawn[at + size] === saved[found + size])
      size++;
    const opens = !at && !found;
    at += size;
    from = found + size;
    // After missed text, a new word can start with letters the saved one has.
    const word =
      from < saved.length && /^\w/.test(drawn.slice(at))
        ? drawn.slice(Math.max(at - size, at - 40), at).match(/\w*$/)![0].length
        : 0;
    if (opens || size >= PIECE || at === drawn.length || from === saved.length) end = at - word;
    // Look for that word in full from here.
    if (word < size) {
      at -= word;
      from -= word;
    }
  }
  return end;
}

/** The same for a reply and its saved steps. A reply is saved in the order it
 * is drawn, so what stands above a saved call is saved too, however short, if
 * the saved text above that call can hold it. Only what is below the last such
 * call is compared on its own. A question can be drawn without its call. */
function savedText(
  live: Pick<ChatMessage, "content" | "parts" | "toolCalls">,
  saved: ChatMessage[],
): number {
  const texts = (parts: MessagePart[]) =>
    parts.map((part) => (part.kind === "text" ? part.text : "")).join("");
  // A call the page missed can stand on the other side of the text by now.
  const all = saved.map(drawnText).join("");
  if (all && drawnText(live).startsWith(all)) return all.length;
  const calls = live.parts.flatMap((part, at) => {
    const above = texts(live.parts.slice(0, at));
    if (part.kind === "tool") return [{ id: live.toolCalls[part.toolIndex]?.id, above }];
    const own = texts([part]);
    return askedIn(part).map((asked) => ({ id: asked.id, above: above + own.slice(0, asked.at) }));
  });
  const holds = (step: ChatMessage, id?: string) => step.toolCalls.some((t) => t.id === id);
  // A call below it can be drawn and not saved yet.
  const last = calls.findLast(({ id }) => saved.some((step) => holds(step, id)));
  if (last) {
    const i = saved.findIndex((step) => holds(step, last.id));
    const [above, below] = textsAround(saved[i]!, last.id!);
    if (includesDrawnText([...saved.slice(0, i).map(drawnText), above].join(""), last.above))
      return (
        last.above.length +
        savedLength(
          drawnText(live).slice(last.above.length),
          [below, ...saved.slice(i + 1).map(drawnText)].join(""),
        )
      );
  }
  return savedLength(drawnText(live), all);
}

const unclip = (part: MessagePart): MessagePart =>
  part.kind === "tool"
    ? part
    : { ...part, text: part.text.replace(/\n…\[\d+ chars elided\]$/, "") };

/** What a saved step gained since it was drawn. */
function grownStep(saved: ChatMessage, drawn: ChatMessage): ChatMessage {
  const since = (now: string, before: string) =>
    now.startsWith(before) ? now.slice(before.length) : now;
  return {
    ...saved,
    content: since(drawnText(saved), drawnText(drawn)),
    thinking: since(saved.thinking ?? "", drawn.thinking ?? ""),
    parts: [],
    toolCalls: saved.toolCalls.filter((t) => !drawn.toolCalls.some((own) => own.id === t.id)),
  };
}

/** Some backends publish an answer in steps, with the turn ID only on
 * the last one. Reduce the single live row to its last saved step and
 * what is not saved yet, before merging the two. */
function afterPublishedSteps(
  live: ChatMessage,
  steps: ChatMessage[],
  last: ChatMessage,
  sameReply: boolean,
  samePlace = false,
): ChatMessage {
  // What the page drew continues a clipped block in full.
  const own = last.parts.map(unclip);
  const saved = [...steps, { ...last, parts: own }];
  const ids = new Set(steps.flatMap((m) => m.toolCalls.map((t) => t.id)));
  const skip = {
    text: savedText(live, saved),
    thinking: savedLength(live.thinking ?? "", saved.map((m) => m.thinking ?? "").join("")),
  };
  // Text that repeats nothing saved can be another reply's.
  const joins =
    sameReply ||
    skip.text > 0 ||
    live.askUserExchanges?.some((e) => last.toolCalls.some((t) => t.id === e.requestId)) ||
    missesCalls(
      { ...live, toolCalls: live.toolCalls.filter((t) => !ids.has(t.id)) },
      last,
      false,
      samePlace,
    );
  const grows = skip.text < drawnText(live).length;
  const toolCalls = (joins ? last.toolCalls : []).map(
    (t) => live.toolCalls.find((d) => d.id === t.id) ?? t,
  );
  const parts = joins ? [...(grows ? own : last.parts)] : [];
  for (const part of live.parts) {
    if (part.kind === "tool") {
      const call = live.toolCalls[part.toolIndex]!;
      if (ids.has(call.id) || toolCalls.includes(call)) continue;
      parts.push({ kind: "tool", toolIndex: toolCalls.push(call) - 1 });
    } else {
      const rest = cutText(part, skip[part.kind]);
      skip[part.kind] -= part.text.length - rest.text.length;
      if (rest.text) parts.push(rest);
    }
  }
  // A call can stand on its row without a place in the text.
  for (const call of live.toolCalls)
    if (!ids.has(call.id) && !toolCalls.includes(call)) toolCalls.push(call);
  return {
    ...live,
    parts,
    content: parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join(""),
    thinking: parts.flatMap((p) => (p.kind === "thinking" ? [p.text] : [])).join(""),
    toolCalls,
    askUserExchanges: live.askUserExchanges?.filter((e) => !ids.has(e.requestId)),
  };
}

/** The live reply with the last of the saved steps it goes on from. Before it says
 * anything of its own, the row is the host's: its words can be another turn's. */
function joinSaved(
  live: ChatMessage,
  steps: ChatMessage[],
  last: ChatMessage,
  sameReply: boolean,
  samePlace = false,
): ChatMessage {
  const joined = afterPublishedSteps(live, steps, last, sameReply, samePlace);
  if (!isEmptyReply(live) || isEmptyReply(joined)) return joined;
  return { ...joined, fromHistory: last.fromHistory };
}

/** History carries counts, never the local image bytes. Keep the host's
 * message, including any file metadata, when restoring a matching prompt. */
function keepPagePrompt(saved: ChatMessage, local: ChatMessage): ChatMessage {
  if (saved.role !== "user" || saved.content !== local.content || saved.source !== local.source)
    return saved;
  if (local.attachments) {
    if (saved.attachmentCount !== local.attachments.length) return saved;
    const files = local.attachmentFiles;
    const received = saved.attachmentFiles;
    if (
      files &&
      received &&
      (files.length !== received.length || files.some((f, i) => f.fileId !== received[i]?.fileId))
    )
      return saved;
  }
  return { ...saved, id: local.id, timestamp: local.timestamp, attachments: local.attachments };
}

/** A range replacement is authoritative for completed turns. Only the
 * outstanding exchange can extend it. Local commands, other clients and
 * split answers make the old row count unreliable beyond the saved range. */
function reconcilePage(
  messages: ChatMessage[],
  existing: SessionChat,
  base: NonNullable<SessionChat["historyPage"]>,
) {
  const prior = existing.messages;
  // Follow-up prompts can be drawn behind the streaming answer.
  const liveAt = existing.isStreaming
    ? prior.findLastIndex((m) => m.role === "assistant" && m.isStreaming)
    : -1;
  const live = prior[liveAt];
  const followUps = live ? prior.slice(liveAt + 1) : [];
  const count = Math.min(base.totalMessages - base.startIndex, live ? liveAt : prior.length);
  const prefix = messages.slice(0, base.startIndex);
  const next = keepDrawnMessages(
    messages,
    { messages: [...prefix, ...prior.slice(0, count)], isStreaming: false },
    false,
    prefix,
  ).messages;
  // The host can identify an answer on its final step. Index the prompt
  // before those steps, stopping at any intervening turn.
  const turns = new Map<string, number>();
  let promptAt = -1;
  for (const [i, row] of next.entries()) {
    if (row.role === "user") promptAt = i;
    if (row.turnId) {
      if (!turns.has(row.turnId)) turns.set(row.turnId, promptAt);
      promptAt = -1;
    }
  }
  const pending = new Set(next.flatMap((m) => (m.localExchange ? [m.localExchange.id] : [])));
  for (let i = count; i < prior.length; i++) {
    const row = prior[i]!;
    if (row === live || row.role !== "assistant") continue;
    const id = row.turnId ?? row.streamTurnId;
    const user = prior[i - 1];
    if (i > count && user?.role === "user" && !row.localExchange) {
      const owner = id ? turns.get(id) : undefined;
      const at = owner ?? base.startIndex + i - 1;
      const answer = next[at + 1];
      // Without a turn binding, require the same exchange at its original
      // position. Never search for an image by prompt text alone.
      const aligned =
        answer?.role === "assistant" &&
        !(id && answer.turnId) &&
        drawnText(answer) === drawnText(row) &&
        compatibleToolOrder(answer.toolCalls, row.toolCalls);
      if (at >= base.startIndex + count && (owner !== undefined || aligned)) {
        const saved = next[at]!;
        if (user.attachments?.length) next[at] = keepPagePrompt(saved, user);
        // This answer may have ended during transfer. An unlabelled
        // matching copy is already on screen too.
        if (saved.role === "user" && saved.content === user.content) continue;
      }
    }
    // An answer may have ended while byte chunks were still arriving. A
    // later full replay can settle it, but this older snapshot cannot.
    const exchange = row.localExchange;
    if (
      exchange
        ? exchange.saved !== "pending" || pending.has(exchange.id)
        : i < (base.liveFrom ?? prior.length) ||
          (id ? turns.has(id) : next.length > base.totalMessages)
    )
      continue;
    if (user?.role === "user" && i > count) {
      const last = next.at(-1);
      if (last?.role === "user" && last.content === user.content)
        next[next.length - 1] = keepPagePrompt(last, user);
      else next.push(user);
    }
    next.push(row);
  }
  const prompt = live ? prior[liveAt - 1] : prior.at(-1);
  const turn = live?.turnId ?? live?.streamTurnId;
  const last = next.at(-1);
  const sameTurn = !!turn && turn === last?.turnId;
  const conflict = turn && last?.turnId && turn !== last.turnId;
  const start = next.findLastIndex((m) => m.role === "user");
  const samePrompt =
    !conflict &&
    prompt?.role === "user" &&
    start >= base.startIndex + count &&
    (next[start]!.content === prompt.content || replacesAskReceipt(next[start]!, prompt));
  if (samePrompt) next[start] = keepPagePrompt(next[start]!, prompt);
  if (
    live &&
    last?.role === "assistant" &&
    !conflict &&
    (sameTurn || samePrompt || next.length > base.startIndex + count)
  ) {
    const steps = next.slice(Math.max(start + 1, base.startIndex + count), -1);
    const remaining = steps.length ? joinSaved(live, steps, last, sameTurn || samePrompt) : live;
    const match = keepDrawnMessages([last], { messages: [remaining], isStreaming: true }, false);
    if (match.isStreaming) {
      next[next.length - 1] = match.messages[0]!;
      return next.concat(followUps);
    }
  }
  if (prompt?.role === "user" && prior.indexOf(prompt) >= count && !samePrompt && !sameTurn)
    next.push(prompt);
  if (live) next.push(live, ...followUps);
  return next;
}

/** Unlike a reconnect, an older read has no following approval replay.
 * Preserve the existing card on its own row or the same host turn. Tool
 * IDs alone can repeat in the newly loaded prefix. */
function keepPageApprovals(next: ChatMessage[], prior: ChatMessage[]) {
  for (const owner of prior) {
    for (const card of owner.toolCalls) {
      if (card.status !== "pending_approval") continue;
      const turn = card.approvalTurnId ?? owner.turnId ?? owner.streamTurnId;
      let at = next.findLastIndex((m) => m.id === owner.id);
      if (at < 0 && turn) at = next.findLastIndex((m) => m.turnId === turn);
      if (at < 0) {
        // The host may not have published the answer yet. Keep only
        // the card in a shell, without inventing transcript evidence.
        insertRequestShell(
          next,
          owner.turnShell
            ? owner
            : {
                id: owner.id,
                ...(turn ? { turnId: turn } : {}),
                timestamp: owner.timestamp,
                role: "assistant",
                content: "",
                isStreaming: false,
                turnShell: true,
                toolCalls: [card],
                parts: [{ kind: "tool", toolIndex: 0 }],
              },
        );
        continue;
      }
      // Split answers may name the turn only on the final step. Look
      // backwards within this answer, stopping at any other turn.
      for (let i = at; i >= 0; i--) {
        const part = next[i]!;
        if (part.role !== "assistant" || (i !== at && (part.turnId || part.streamTurnId))) break;
        if (part.toolCalls.some((t) => t.id === card.id)) {
          at = i;
          break;
        }
      }
      const row = next[at]!;
      const index = row.toolCalls.findLastIndex((t) => t.id === card.id);
      if (index < 0) {
        next[at] = {
          ...row,
          toolCalls: [...row.toolCalls, card],
          parts: [...row.parts, { kind: "tool", toolIndex: row.toolCalls.length }],
        };
      } else if (row.toolCalls[index]!.output === undefined) {
        next[at] = { ...row, toolCalls: row.toolCalls.with(index, card) };
      }
    }
  }
}

/** The leading rows a later chunk leaves alone. An earlier chunk that stopped
 * inside a reply drew what is left of it, or its first step, in the reply's own
 * row. That row now stands further down, and is not kept above as well (#6950). */
function keptRows(rows: ChatMessage[], placed: ChatMessage[]): ChatMessage[] {
  const places = new Map(placed.map((m, i) => [m.id, i]));
  const moved = rows.findIndex((m, i) => (places.get(m.id) ?? i) !== i);
  return moved < 0 ? rows : rows.slice(0, moved);
}

type TranscriptSliceSlice = Pick<
  ChatState,
  | "historySettles"
  | "noteHistorySettled"
  | "historyReplaying"
  | "noteHistoryChunk"
  | "historyLoads"
  | "noteHistoryLoaded"
  | "applyOlderHistory"
  | "setMessages"
  | "appendMessages"
  | "noteReadAgain"
  | "finishHistoryReplay"
>;

/**
 * Pre-replay Network approval cards become `restored: true` across history
 * replay (clearing any in-flight `sending` and pre-reconnect `turnId`), matching
 * pending `toolCalls` so `openRestoredCards`, `closeRestoredApprovals`, and
 * `revokeRestoredApprovals` close cards that settled/ended/revoked offline (#4967).
 */
function markRestoredNetworkApprovals(
  items: readonly PendingNetworkApproval[] | undefined,
): PendingNetworkApproval[] | undefined {
  if (!items?.length) return undefined;
  return items.map((item) => {
    const { sending: _s, sendingScope: _sc, turnId: _t, ...rest } = item;
    return { ...rest, restored: true as const };
  });
}

/**
 * Whether history ends just before a turn whose end asked for it (`noteReadAgain`):
 * all that it lacks of `rows` is that turn's, and it has none of the turn's reply.
 * The row above can be the reply of another such turn.
 */
const lacksReadAgain = (rows: ChatMessage[], received: number): boolean => {
  const above = rows[received - 1];
  return (
    received < rows.length &&
    rows.slice(received).every((row) => row.readAgain) &&
    !(
      above?.readAgain &&
      above.role === "assistant" &&
      above.readAgain.turnId === rows[received]!.readAgain?.turnId
    )
  );
};

/** That read is over, so a later one is compared as any other. */
const withoutReadAgain = (rows: ChatMessage[]): ChatMessage[] =>
  rows.some((row) => row.readAgain)
    ? rows.map((row) => (row.readAgain ? { ...row, readAgain: undefined } : row))
    : rows;

type Drawn = Pick<SessionChat, "messages" | "isStreaming">;

/** What the page drew of a cancelled turn, and the host's last row of it, to stand below. */
interface Apart {
  below: string;
  rows: ChatMessage[];
}

/**
 * A page opened during a turn can draw an ending that the host never saved, or words
 * that the host has replaced since. Where the two texts do not meet, nothing tells which
 * it is. So for a cancelled turn both are shown (#1717): `own` has the host's reply in
 * the place of the drawn one, and `apart` what was drawn. Only for the read that the
 * turn's end asked for, a reply of that turn, and rows the host names as its own.
 */
function setApart(drawn: Drawn, history: CutMessage[]): { own: Drawn; apart?: Apart[] } {
  const turns = new Set(
    drawn.messages.map((m) => (m.readAgain?.cancelled ? m.readAgain.turnId : undefined)),
  );
  let own = drawn;
  const apart: Apart[] = [];
  // More than one can be cancelled before a read has ended.
  for (const turn of turns) {
    if (!turn) continue;
    const next = setTurnApart(own, history, turn);
    own = next.own;
    if (next.apart) apart.push(next.apart);
  }
  return apart.length ? { own, apart } : { own };
}

function setTurnApart(
  drawn: Drawn,
  history: CutMessage[],
  turn: string,
): { own: Drawn; apart?: Apart } {
  let rows = drawn.messages;
  let to = rows.findLastIndex(
    (m) => m.role === "assistant" && !!m.readAgain?.cancelled && m.readAgain.turnId === turn,
  );
  if (to < 0 || drawnTurnOf(rows[to]!) !== turn) return { own: drawn };
  const end = history.findLastIndex((m) => m.role === "assistant" && m.turnId === turn);
  if (end < 0) return { own: drawn };
  const isOther = (m: ChatMessage) =>
    m.role === "user" || ![undefined, turn].includes(drawnTurnOf(m));
  let from = 1 + rows.slice(0, to).findLastIndex(isOther);
  const first = 1 + history.slice(0, end).findLastIndex(isOther);
  const words = (...of: ChatMessage[]) => bare(of).replace(/…\[\d+charselided\]/g, "");
  // The page can lack the turn's message, and then it drew the reply right below an earlier
  // answer that names no turn. That one keeps its place, and the message goes below it.
  const earlier = history.slice(0, first);
  const asked = earlier.slice(-1);
  const times = (of: ChatMessage[]) =>
    of.filter((m) => m.role === "user" && m.content === asked[0]!.content).length;
  if (asked[0]?.role === "user" && times(rows.slice(0, from)) < times(earlier)) {
    const isEarlier = (m: ChatMessage) =>
      !drawnTurnOf(m) && earlier.some((h) => h.role === "assistant" && words(h).includes(words(m)));
    const start = from;
    while (from < to && isEarlier(rows[from]!)) from++;
    if (from > start) {
      rows = rows.toSpliced(from++, 0, ...asked);
      to++;
    }
  }
  const own = rows === drawn.messages ? drawn : { ...drawn, messages: rows };
  const mine = rows.slice(from, to + 1);
  const saved = history.slice(first, end + 1);
  if (mine.some(failedHere)) return { own: drawn };

  // They meet if one reply holds all that was drawn and all that is saved, and not just
  // one after the other: the texts share words, or a drawn step that is saved goes on into
  // the rest. A replay that never ended can have set them apart already.
  const next = [...asked, ...saved];
  const before = placeShells({ messages: [...asked, ...mine], isStreaming: false }, next);
  const joined = keepDrawnMessages(next, before, false).messages.slice(asked.length);
  const text = words(...joined);
  // Of a clipped text, what is left.
  const isHeld = (m: ChatMessage) =>
    bare([m])
      .split(/…\[\d+charselided\]/)
      .every((part) => text.includes(part));
  const held = words(...saved);
  const spoken = mine.filter((m) => words(m));
  const rest = spoken.filter((m) => !held.includes(words(m)));
  const meets =
    !held ||
    !rest.length ||
    text.length < held.length + words(...rest).length ||
    (rest.length < spoken.length && text.includes(words(...spoken)));
  if (!rows[to]!.readAgain!.apart && meets && mine.every(isHeld) && saved.every(isHeld))
    return { own };

  const calls = new Set(saved.flatMap((m) => m.toolCalls.map((t) => t.id)));
  const ended = {
    isStreaming: false,
    ...(saved.some((m) => m.runtimeNotice)
      ? { runtimeNotice: undefined, runtimeNoticeLive: undefined }
      : {}),
    ...(saved.some((m) => m.journal) ? { journal: undefined, journalLive: undefined } : {}),
  };
  const below = mine.flatMap((m): ChatMessage[] => {
    const toolCalls = m.toolCalls.filter((t) => !calls.has(t.id));
    const asks = m.askUserExchanges?.filter((e) => !calls.has(e.requestId));
    if (held.includes(words(m)) && !toolCalls.length && !asks?.length) return [];
    const row = toolCalls.length === m.toolCalls.length ? m : withCalls(m, toolCalls);
    const readAgain = { turnId: turn, cancelled: true as const, apart: true as const };
    return [{ ...row, ...ended, askUserExchanges: asks, readAgain }];
  });
  return {
    own: { ...drawn, messages: rows.toSpliced(from, mine.length, ...saved) },
    apart: { below: history[end]!.id, rows: below },
  };
}

/** The reconciled `messages` with the rows that `setApart` took out. */
function putApart(messages: ChatMessage[], apart?: Apart[]): ChatMessage[] {
  if (!apart) return messages;
  const host = messages.filter((m) => !m.readAgain?.apart);
  for (const { below, rows } of apart) {
    const at = host.findLastIndex((m) => m.id === below);
    host.splice(at < 0 ? host.length : at + 1, 0, ...showNotices(rows, []));
  }
  return host;
}

/**
 * The `rest` of the drawn `rows`, in the places that history has for them. Without
 * a failure of this page the two are the same, and have been placed already. With
 * one, `withoutUnsaved` has lined them up, and only the last turn can lack a place.
 */
const placedRest = (
  rows: ChatMessage[],
  rest: ChatMessage[],
  history: CutMessage[],
  isStreaming: boolean,
  running?: Running,
): Drawn =>
  rest === rows
    ? { messages: rest, isStreaming }
    : placeShells({ messages: rest, isStreaming }, history, { running: running?.turn });

/**
 * A page that opens a chat during a turn can draw the turn's reply before it has what
 * stands above it. Once the turn is cancelled, give that reply the host's rows above it
 * (#1717), so that the two line up. Its place is where the host names the turn. If it
 * does not name it yet, that is below the last message, when nothing there is another's.
 * A row above that is not from history is the page's own, and already has its place.
 */
function belowEarlier(drawn: Drawn, history: CutMessage[]): Drawn {
  const rows = drawn.messages;
  const at = rows.findIndex((m) => m.role === "assistant" && !!m.readAgain?.cancelled);
  const turn = rows[at]?.readAgain?.turnId;
  if (!turn || drawnTurnOf(rows[at]!) !== turn) return drawn;
  const above = rows.slice(0, at);
  if (!above.every((m) => m.fromHistory)) return drawn;
  const end = history.findLastIndex((m) => m.role === "assistant" && m.turnId === turn);
  const first =
    1 +
    history
      .slice(0, end < 0 ? undefined : end)
      .findLastIndex((m) => m.role === "user" || ![undefined, turn].includes(drawnTurnOf(m)));
  if (first <= above.length) return drawn;
  if (end < 0) {
    if (history[first - 1]!.role !== "user") return drawn;
    // A follow-up already drawn here may arrive in the next chunk. Wait for
    // the turn id before inserting anything above it in the replay base.
    if (rows.slice(at + 1).some((m) => m.role === "user")) return drawn;
    // A later message can already be in history. Until each earlier message has
    // a reply with its own turn id, the cancelled reply could belong above it.
    for (let i = 0; i < first - 1; i++) {
      if (history[i]!.role === "user" && !replyTurnAt(history, i + 1)) return drawn;
    }
  }
  const earlier = history.slice(0, first).map((m, i) => {
    const own = above[i];
    return own?.role === m.role && own.content === m.content ? own : m;
  });
  return { ...drawn, messages: [...earlier, ...rows.slice(at)] };
}

/**
 * What a chunk of `history` is reconciled with: the drawn rows, each in its place.
 * The failed turns that only this page has have no place in history, and are taken
 * out. Until all of history is here, a part of it can look like their own. So with
 * such a turn the rows are `cut` where the host has them as several, and get their
 * places once, in `settleReplay`. `base` still has every row, for the next chunk.
 */
function besideHistory(shown: Drawn, history: CutMessage[]) {
  const drawn = belowEarlier(shown, history);
  const { own, apart } = setApart(drawn, history);
  const split = withoutUnsaved(own.messages, history, false);
  const cut = split.rest !== own.messages;
  const placed = cut ? { ...own, messages: split.rest } : placeShells(own, history);
  return { ...split, own, apart, cut, placed, base: cut || apart ? drawn : placed };
}

/**
 * A new socket drops a replay that never ended. The next one brings all of history
 * again, and the failed turns this one had taken out are on this page alone (#1717).
 * So can be the end of a cancelled turn.
 */
export function dropReplay(buffer: SessionChat): SessionChat {
  const dropped = { ...buffer, replay: undefined, carried: carryReplay(buffer) };
  const rows = beforeReplay(buffer);
  if (rows === buffer.messages) return dropped;
  const messages = showNotices(hideNotices(rows), []);
  return { ...dropped, messages, isStreaming: messages.some((row) => row.isStreaming) };
}

/**
 * `takeBack`, for an answer the host can have cut: its notice stays with what the
 * host has there, and is no part of what the running turn said.
 */
export function takeBackOwn(row: ChatMessage, answer: ChatMessage[]): ReturnType<typeof takeBack> {
  const taken = takeBack(hideNotices([row])[0]!, hideNotices(answer));
  if (!taken) return undefined;
  const { cutCalls: _calls, cutAsks: _asks, ...own } = taken.own as CutMessage;
  return { restored: showNotice(taken.restored, []), own };
}

/** Where the drawn rows a replay is reconciled against first differ. */
function firstMoved(before: ChatMessage[], now: ChatMessage[]): number {
  const at = before.findIndex((row, i) => row.id !== now[i]?.id);
  return at < 0 ? Infinity : at;
}

/**
 * The replay as its last chunk left it, unless a failure that arrived since or
 * the `running` turn says that an earlier message is another turn's than it seemed.
 */
function settleReplay(
  chat: SessionChat,
  running?: Running,
): Pick<SessionChat, "messages" | "isStreaming"> {
  const { base, received } = chat.replay!;
  const shown = hideNotices(replaced(chat));
  const { own, apart } = setApart({ messages: shown, isStreaming: base.isStreaming }, received);
  const before = own.messages;
  const { rest } = withoutUnsaved(before, received, true, running);
  const next = restoreCut(received, before);
  // The rows say which is live: a chunk can drop an answer that belongs here.
  const placed = placedRest(before, rest, next, true, running);
  const changed = placed.messages.findIndex((row, i) => row !== rest[i]);
  const moved = firstMoved(withoutUnsaved(base.messages, received, false).rest, rest);
  const at = changed < 0 ? moved : Math.min(moved, changed);
  if (changed < 0 && at >= received.length) return chat;
  const kept = keptRows(hideNotices(chat.messages).slice(0, at), placed.messages);
  // A row that got its place now still holds every step of its reply.
  const isCut = rest !== before && changed < 0;
  const drawn = withNotices(keepDrawnMessages(next, placed, true, kept, isCut), next);
  // `finishHistoryReplay` puts back what stands apart.
  reconcileAsks(drawn.messages, apart ? shown : placed.messages);
  const known = new Set([...base.messages, ...drawn.messages].map((row) => row.id));
  const opened = chat.messages.slice(received.length).filter((row) => !known.has(row.id));
  return {
    messages: [...drawn.messages, ...opened],
    isStreaming: drawn.isStreaming || opened.some((row) => row.isStreaming),
  };
}

export function createTranscriptSlice(ctx: ChatSliceContext): TranscriptSliceSlice {
  const { set, mutateBuffer } = ctx;
  return {
    historySettles: {},
    historyReplaying: {},
    // Only a status that closes a replay settles it: a live progress status with no history before it does not.
    noteHistorySettled: (sessionId) =>
      set((state) =>
        state.historyReplaying[sessionId]
          ? {
              historySettles: {
                ...state.historySettles,
                [sessionId]: (state.historySettles[sessionId] ?? 0) + 1,
              },
              historyReplaying: { ...state.historyReplaying, [sessionId]: false },
            }
          : {},
      ),
    historyLoads: {},
    noteHistoryLoaded: (sessionId) =>
      set((state) => ({
        historyLoads: {
          ...state.historyLoads,
          [sessionId]: (state.historyLoads[sessionId] ?? 0) + 1,
        },
      })),
    noteHistoryChunk: (sessionId) =>
      set((state) =>
        state.historyReplaying[sessionId]
          ? {}
          : { historyReplaying: { ...state.historyReplaying, [sessionId]: true } },
      ),

    applyOlderHistory: (key, messages, replace, historyPage) =>
      mutateBuffer(key, (existing) => {
        const base = existing.historyPage;
        if (!base) return {};
        const shown = replace ? hideNotices(existing.messages) : existing.messages;
        let next = [...showNotices(receiveNotices(messages), messages), ...shown];
        if (replace) {
          const received = restoreCut(receiveNotices(messages, shown), shown);
          // The older rows are the host's: a page's message is not one of them.
          const drawn = [...received.slice(0, base.startIndex), ...shown];
          // It says nothing about what runs, so an open question stays open.
          const turn = drawn.findLast((row) => row.unsureTurn)?.unsureTurn;
          const running = turn ? { turn } : undefined;
          const { unsaved } = withoutUnsaved(drawn, received, true, running);
          const missing = new Set(unsaved.flatMap(({ rows }) => rows));
          const has = (row: ChatMessage) => !missing.has(row);
          next = reconcilePage(
            received,
            { ...existing, messages: shown.filter(has) },
            base.liveFrom === undefined
              ? base
              : { ...base, liveFrom: shown.slice(0, base.liveFrom).filter(has).length },
          );
          next = showNotices(keepUnsaved(next, drawn, next, running), messages);
        }
        if (replace) {
          keepPageApprovals(next, existing.messages);
          revokeAttachmentUrls(existing.messages, withAsked(next, existing));
        }
        const askUser = reconcileAsks(next, existing.messages, existing);
        return { messages: next, askUser, historyPage };
      }),

    setMessages: (key, messages, historyPage) =>
      set((state) => {
        if (key === null) {
          if (state.draft) revokeAttachmentUrls(state.draft.messages);
          const restoredDraftApprovals = markRestoredNetworkApprovals(
            state.draft?.networkApprovals,
          );
          const draftNetwork = state.draft
            ? {
                ...(restoredDraftApprovals ? { networkApprovals: restoredDraftApprovals } : {}),
                ...(state.draft.networkReceipts?.length
                  ? { networkReceipts: state.draft.networkReceipts }
                  : {}),
                ...(state.draft.networkTurns ? { networkTurns: state.draft.networkTurns } : {}),
                ...(state.draft.googleReadAnswers?.length
                  ? { googleReadAnswers: state.draft.googleReadAnswers }
                  : {}),
              }
            : {};
          return {
            draft: { ...emptyChat(), ...draftNetwork, messages },
          };
        }
        const existing = state.buffers[key];
        const shown = existing && hideNotices(beforeReplay(existing));
        const received = receiveNotices(messages, shown);
        const next = shown ? restoreCut(received, shown) : received;
        const before = shown && {
          messages: existing.historyPage
            ? [...next.slice(0, existing.historyPage.startIndex), ...shown]
            : shown,
          isStreaming: existing.isStreaming,
        };
        const split = before && besideHistory(before, next);
        const drawn = split
          ? withNotices(keepDrawnMessages(next, split.placed, true, [], split.cut), next)
          : { messages: showNotices(received, messages), isStreaming: false };
        if (split)
          drawn.messages = putApart(
            withRequests(drawn.messages, split.own.messages, split.pairs),
            split.apart,
          );
        if (existing) reconcileAsks(drawn.messages, existing.messages);
        if (existing)
          revokeAttachmentUrls(existing.messages, [
            ...withAsked(drawn.messages, existing),
            ...split!.unsaved.flatMap(({ rows }) => rows),
          ]);
        const restoredApprovals = markRestoredNetworkApprovals(existing?.networkApprovals);
        const networkState = existing
          ? {
              ...(restoredApprovals ? { networkApprovals: restoredApprovals } : {}),
              ...(existing.networkReceipts?.length
                ? { networkReceipts: existing.networkReceipts }
                : {}),
              ...(existing.networkTurns
                ? { networkTurns: countsBeforeReplay(existing.networkTurns) }
                : {}),
              // Session-only display records, not history: a replayed history keeps them (#5215).
              ...(existing.calendarReceipts?.length
                ? { calendarReceipts: existing.calendarReceipts }
                : {}),
              ...(existing.googleReadAnswers?.length
                ? { googleReadAnswers: existing.googleReadAnswers }
                : {}),
            }
          : {};
        // The first chunk of the host's history: whatever it holds, even
        // nothing, the transcript is the host's now (#1328).
        const buffers = {
          ...state.buffers,
          [key]: split
            ? {
                ...emptyChat(),
                ...networkState,
                ...drawn,
                historyPage,
                replay: { base: split.base, received, published: split.published },
                ...(existing?.asked ? { asked: existing.asked } : {}),
                ...(existing?.carried ? { carried: existing.carried } : {}),
                historyConfirmed: true as const,
              }
            : {
                ...emptyChat(),
                ...networkState,
                messages: drawn.messages,
                historyPage,
                historyConfirmed: true as const,
              },
        };
        const restoreFailures = { ...state.restoreFailures };
        delete restoreFailures[key];
        return { buffers: evictStale(buffers, state.activeSessionId), restoreFailures };
      }),

    appendMessages: (key, messages) =>
      set((state) => {
        if (key === null) {
          const draft = state.draft ?? emptyChat();
          return { draft: { ...draft, messages: [...draft.messages, ...messages] } };
        }
        const existing = state.buffers[key] ?? emptyChat();
        if (existing.replay) {
          // A later chunk of the same replay: reconcile it against the
          // transcript the replay replaced, so a message an earlier chunk
          // kept back as still being written is not drawn twice. The answer
          // as it stands now (deltas since) is the live one.
          const { base, received } = existing.replay;
          const shown = hideNotices(existing.messages).filter((m) => !m.readAgain?.apart);
          const all = [...received, ...receiveNotices(messages, shown)];
          const newest = shown.at(-1);
          const now =
            newest && withPublishedSteps(newest, existing.replay.published?.get(newest.id));
          const live = base.messages.at(-1);
          const failures = [...base.messages, ...shown].some(failedHere);
          const before =
            now &&
            live &&
            now.id === live.id &&
            // What an earlier chunk made of a turn that just ended is not all that was drawn.
            !(live.readAgain && now.fromHistory) &&
            // The host's row that an ended answer was taken for can be another turn's.
            (!failures || live.isStreaming || !now.fromHistory || failedHere(now))
              ? { ...base, messages: [...base.messages.slice(0, -1), now] }
              : base;
          const next = restoreCut(all, before.messages);
          const {
            own,
            apart,
            rest,
            cut,
            placed,
            base: current,
            unsaved,
            pairs,
            published,
          } = besideHistory(before, next);
          // What earlier chunks reconciled stays as it is (#4747): only this
          // chunk's messages are reconciled, plus the earlier chunk's last
          // message when that chunk held it back as the live answer (it was
          // the tail then, and is not any more) or moved the live answer
          // there across an inserted user message. `base` is the transcript
          // that earlier chunk reconciled against.
          const boundary = received.length - 1;
          const then = withoutUnsaved(base.messages, received, false).rest;
          const held =
            boundary >= 0 &&
            base.isStreaming &&
            (then[boundary]?.isStreaming === true || boundary === then.length);
          // A later chunk can hold more of the turn whose end asked for this read.
          const again = then.findIndex((m) => m.readAgain && m.role === "assistant");
          const restored = next.findIndex((m, i) => m !== all[i]);
          const kept = keptRows(
            shown
              // This chunk can show that an earlier message is another turn's than
              // it seemed: a chunk can end between a message and its answer.
              .slice(0, Math.min(held ? boundary : received.length, firstMoved(then, rest)))
              .slice(0, again < 0 ? undefined : again)
              .slice(0, restored < 0 ? undefined : restored),
            placed.messages,
          );
          const drawn = withNotices(keepDrawnMessages(next, placed, true, kept, cut), next);
          drawn.messages = withRequests(drawn.messages, own.messages, pairs);
          releaseMisplacedAsks(drawn.messages, received);
          drawn.messages = putApart(drawn.messages, apart);
          reconcileAsks(drawn.messages, apart ? before.messages : placed.messages);
          revokeAttachmentUrls(existing.messages, [
            ...withAsked(drawn.messages, existing),
            ...unsaved.flatMap(({ rows }) => rows),
          ]);
          return {
            buffers: {
              ...state.buffers,
              [key]: {
                ...existing,
                ...drawn,
                replay: { base: current, received: all, published },
                lastTouched: Date.now(),
              },
            },
          };
        }
        return {
          buffers: {
            ...state.buffers,
            [key]: {
              ...existing,
              messages: [...existing.messages, ...showNotices(receiveNotices(messages), messages)],
              lastTouched: Date.now(),
            },
          },
        };
      }),

    noteReadAgain: (key, turnId, cancelled) =>
      mutateBuffer(key, ({ messages }) => {
        const reply = messages.findLastIndex((m) => m.role === "assistant");
        // `keepUnsaved` places a turn that failed here.
        if (reply < 0 || failedHere(messages[reply])) return {};
        const turn = drawnTurnOf(messages[reply]!);
        // A request's card can stand in a row of its own above the text.
        const own = (m?: ChatMessage) =>
          m?.role === "assistant" && !!turn && drawnTurnOf(m) === turn;
        let first = reply;
        while (own(messages[first - 1])) first--;
        if (messages[first - 1]?.role === "user") first--;
        const readAgain = { turnId, ...(cancelled ? { cancelled: true as const } : {}) };
        return {
          messages: messages.map((m, i) => (i >= first && i <= reply ? { ...m, readAgain } : m)),
        };
      }),

    finishHistoryReplay: (key, keepRunning, turnId, sent) =>
      mutateBuffer(key, (replaying) => {
        if (!replaying.replay) return {};
        // The host sends approvals, then every pending question, then status.
        // Settle the provisional suffix once, before the first card. A later
        // request can still need its draft from the pre-replay transcript.
        const requests = keepRunning === "requests";
        if (replaying.replay.requests)
          return requests
            ? {}
            : {
                messages: withoutReadAgain(replaying.messages),
                replay: undefined,
                carried: undefined,
              };
        const replay = requests ? { ...replaying.replay, requests: true as const } : undefined;
        const settled = requests ? { replay } : { replay, carried: undefined };
        const running = { turn: keepRunning ? turnId : undefined, sent };
        const existing = { ...replaying, ...settleReplay(replaying, running) };
        const { base, received } = replaying.replay;
        const { own, apart } = setApart(
          { messages: hideNotices(replaced(replaying)), isStreaming: base.isStreaming },
          received,
        );
        const before = own.messages;
        const keep = (messages: ChatMessage[]) => {
          const next = keepUnsaved(messages, before, received, running);
          const shown = next === messages ? messages : showNotices(next, received);
          const kept = putApart(shown, apart);
          revokeAttachmentUrls([...before, ...replaying.messages], withAsked(kept, replaying));
          // The read ends with the status below the requests, or with the next read.
          return requests ? kept : withoutReadAgain(kept);
        };
        // Running status cannot make a lagging replay authoritative over
        // the live answer and its already drawn prefix.
        const { isStreaming } = existing;
        if (keepRunning && isStreaming)
          return { messages: keep(existing.messages), isStreaming, ...settled };
        const rest = placedRest(
          before,
          withoutUnsaved(before, received, true, running).rest,
          received,
          base.isStreaming,
          running,
        ).messages;
        const now = existing.messages.at(-1);
        const live = base.messages.at(-1);
        // A full replay is already reconciled. Progress that opened another
        // message afterward is live, not an unreceived history suffix. A
        // lagging backend can also omit just the answer that was live before
        // the replay; retain that answer even if this status ends its turn.
        // It can omit a turn that has just ended too, when that end asked for it.
        if (
          received.length >= rest.length ||
          now?.id !== live?.id ||
          (((base.isStreaming && live?.isStreaming && received.length === rest.length - 1) ||
            lacksReadAgain(rest, received.length)) &&
            existing.messages.slice(0, received.length).every((m, i) => m.id === rest[i]!.id))
        ) {
          return { messages: keep(existing.messages), ...settled };
        }
        const shown = hideNotices(existing.messages);
        const drawn = withNotices(
          keepDrawnMessages(
            received,
            { messages: shown, isStreaming: existing.isStreaming },
            false,
            [],
            before.some(failedHere),
          ),
          received,
        );
        const messages = keep(drawn.messages);
        reconcileAsks(messages, existing.messages);
        return { ...drawn, messages, ...settled };
      }),
  };
}
