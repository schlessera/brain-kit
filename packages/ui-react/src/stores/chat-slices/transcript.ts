/**
 * Transcript replay (#1361): history replacing or extending a buffer, and
 * the reconciliation that keeps what the reader already saw — exchange
 * turns, streamed text, tools and attachment previews.
 */
import type {
  AskUserExchange,
  ChatMessage,
  ChatState,
  MessagePart,
  PendingNetworkApproval,
  SessionChat,
  ToolCall,
} from "../chat-state.js";
import { countsBeforeReplay } from "../../lib/network-turns.js";
import type { ChatSliceContext } from "./buffers.js";
import { appendPart, emptyChat, evictStale, revokeAttachmentUrls } from "./buffers.js";
import { sameAskKind } from "../../lib/ask-exchanges.js";
import { isAskExchangeTool } from "../../lib/tool-names.js";
import {
  beforeReplay,
  failedHere,
  keepUnsaved,
  replaced,
  type Running,
  withoutUnsaved,
  withRequests,
} from "./unsaved-failures.js";
import { drawPagedAsk, isSettledExchange, replacesAskReceipt } from "./ask-user.js";

/**
 * A request re-sent after a cold resume can precede its tool's page. Until
 * then addExchange draws it on the last answer, or in a shell. Older reads
 * have no following request replay, so move that card (including any
 * intervening receipt or dismissal) onto the tool. A reconnect can also bring
 * the tool of a question drawn on a running turn's empty answer. Otherwise it
 * learns only the binding. The host still says which questions await answers.
 */
function reconcileAsks(rows: ChatMessage[], previous: ChatMessage[], page?: SessionChat) {
  let slot = page?.askUser ?? null;
  const known = new Map<string, AskUserExchange>();
  // Drawn on a row that does not hold its tool yet, such as a running turn's empty answer.
  const loose = new Set<AskUserExchange>();
  for (const m of previous) {
    for (const e of m.askUserExchanges ?? []) {
      if (!e.turnId) continue;
      known.set(e.requestId, e);
      if (!m.toolCalls.some((t) => t.id === e.requestId)) loose.add(e);
    }
  }
  if (page?.askUser && !known.has(page.askUser.requestId))
    known.set(page.askUser.requestId, page.askUser);
  if (!known.size) return slot;

  const temporary = new Map<AskUserExchange, number>();
  let turn: string | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    // A split answer can carry the turn only on its final step.
    turn = row.role === "assistant" ? (row.turnId ?? row.streamTurnId ?? turn) : undefined;
    if (!row.askUserExchanges) continue;
    const exchanges = row.askUserExchanges.map((saved) => {
      const live = known.get(saved.requestId);
      if (!live || !sameAskKind(live, saved)) return saved;
      if (!row.toolCalls.some((t) => t.id === saved.requestId && isAskExchangeTool(t.name))) {
        if (saved === live) temporary.set(live, i);
        return saved;
      }
      const binding = saved.turnId ?? turn;
      if (binding && live.turnId && binding !== live.turnId) return saved;
      known.delete(saved.requestId);
      const bound = saved.turnId || !live.turnId ? saved : { ...saved, turnId: live.turnId };
      // Moving onto its tool remounts the card, and its exchange owns the
      // unsent answer. A saved outcome or deferral still wins.
      const moving = loose.has(live) && !saved.terminal;
      const card = (page || moving) && !isSettledExchange(saved) ? live : bound;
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
      drawPagedAsk(rows, live);
    }
  }
  return slot;
}

/**
 * A history replay of a transcript already on screen (a reconnect's resume or
 * snapshot, #1013) keeps what it repeats: a message at the same place with the
 * same role and text keeps its id and time, so React keeps its node and the
 * reader's place. The streaming answer counts as repeated when one text
 * continues the other, and it stays streaming: the host's status after the
 * history says whether the turn is still running, and only that ends it.
 */
function drawnText(message: ChatMessage): string {
  return (
    message.parts
      .filter((part) => part.kind === "text")
      .map((part) => part.text)
      .join("") || message.content
  );
}

/** Lost deltas leave holes; subsequent deltas retain their order. */
function includesDrawnText(text: string, drawn: string): boolean {
  let at = 0;
  for (let i = 0; i < text.length && at < drawn.length; i++) if (text[i] === drawn[at]) at++;
  return at === drawn.length;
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

/** A message's text parts, in order. */
export function textsOf(m: ChatMessage): string[] {
  return m.parts.flatMap((part) => (part.kind === "text" ? [part.text] : []));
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
 * `kept` are the leading messages an earlier chunk of the same replay
 * already reconciled (#4747): they are taken as they are, and only the
 * messages after them are reconciled. The rules below that look at the whole
 * replay still see every message.
 */
function keepDrawnMessages(
  next: ChatMessage[],
  previous: Pick<SessionChat, "messages" | "isStreaming">,
  partial = true,
  kept: ChatMessage[] = [],
): Pick<SessionChat, "messages" | "isStreaming"> {
  // Only the transcript's tail can still be streaming: a message after it
  // (a follow-up that started) means its turn is over.
  const tail = next.length - 1;
  let streaming = false;
  const messages = [
    ...kept,
    ...next.slice(kept.length).map((received, at) => {
      const i = kept.length + at;
      const old = previous.messages[i];
      if (!old || old.role !== received.role) return received;
      const toolsElided = received.content.match(/\n…\[(\d+) tool calls elided\]$/);
      const boundedTools = toolsElided && compatibleToolOrder(received.toolCalls, old.toolCalls);
      const content = boundedTools
        ? received.content.slice(0, toolsElided.index)
        : received.content;
      const unclippedContent = keepUnclippedText(content, old.content)!;
      const m: ChatMessage = {
        ...received,
        content: unclippedContent,
        thinking: keepUnclippedText(received.thinking, old.thinking),
        parts: restoreClippedParts(
          received.parts.filter(
            (part) => !boundedTools || part.kind !== "text" || part.text !== toolsElided![0],
          ),
          old,
        ),
        toolCalls: [
          ...received.toolCalls,
          ...(boundedTools
            ? old.toolCalls
                .filter((t) => !received.toolCalls.some((n) => n.id === t.id))
                .map(retainOmittedApproval)
            : []),
        ].map((tool) => ({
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
        !!boundedTools ||
        (clipped &&
          opening?.kind === "text" &&
          mine.length > 0 &&
          opening.text.length > 0 &&
          opening.text[0] === mine[0]);
      const continuing = live || !!(old.turnId ?? old.streamTurnId);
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
      const knownTurn = old.turnId ?? old.streamTurnId;
      const sameTurn = !knownTurn || !m.turnId || knownTurn === m.turnId;
      if (!same || !sameTools || !sameTurn) return m;
      if (live && i === tail) {
        streaming = true;
        return mergeLive(old, m);
      }
      if (
        (continuing &&
          m.role === "assistant" &&
          old.toolCalls.some((t) => !m.toolCalls.some((n) => n.id === t.id))) ||
        (boundedContinuation &&
          (boundedTools ||
            m.parts.some((p) => p.kind === "text" && /\n…\[\d+ chars elided\]$/.test(p.text))))
      ) {
        return { ...mergeLive(old, m), isStreaming: false };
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
function mergeLive(old: ChatMessage, m: ChatMessage): ChatMessage {
  const thinkingSize = (message: ChatMessage) =>
    message.parts.reduce((n, p) => n + (p.kind === "thinking" ? p.text.length : 0), 0);
  const moreThinking = thinkingSize(m) > thinkingSize(old);
  const unresolvedClip = m.parts.some(
    (p) => p.kind === "text" && /\n…\[\d+ chars elided\]$/.test(p.text),
  );
  const base =
    unresolvedClip ||
    !includesDrawnText(drawnText(m), drawnText(old)) ||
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
                parts.splice(
                  index,
                  1,
                  { ...part, text: part.text.slice(0, offset) },
                  { ...part, text: part.text.slice(offset) },
                );
                at++;
              }
            }
          }
          if (at >= 0) break;
        }
        if (at >= 0) break;
      }
      if (at < 0 && sourceAt >= 0 && other === m && start > 0) at = start;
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
    isStreaming: true,
    turnId: m.turnId,
    streamTurnId: old.turnId ?? old.streamTurnId,
  };
}

/** Some backends publish an answer in steps, with the turn ID only on
 * the last one. Remove the already published steps from the single live
 * row before merging its still-growing tail. */
function afterPublishedSteps(live: ChatMessage, steps: ChatMessage[]): ChatMessage {
  if (!steps.length) return live;
  const text = steps.map(drawnText).join("");
  const thinking = steps.map((m) => m.thinking ?? "").join("");
  const skip = {
    text: drawnText(live).startsWith(text) ? text.length : 0,
    thinking: live.thinking?.startsWith(thinking) ? thinking.length : 0,
  };
  const ids = new Set(steps.flatMap((m) => m.toolCalls.map((t) => t.id)));
  const toolCalls = live.toolCalls.filter((t) => !ids.has(t.id));
  const parts: MessagePart[] = [];
  for (const part of live.parts) {
    if (part.kind === "tool") {
      const index = toolCalls.indexOf(live.toolCalls[part.toolIndex]!);
      if (index >= 0) parts.push({ kind: "tool", toolIndex: index });
    } else {
      const remaining = part.text.slice(skip[part.kind]);
      skip[part.kind] -= part.text.length - remaining.length;
      if (remaining) parts.push({ ...part, text: remaining });
    }
  }
  return {
    ...live,
    parts,
    content: parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join(""),
    thinking: parts.flatMap((p) => (p.kind === "thinking" ? [p.text] : [])).join(""),
    toolCalls,
    askUserExchanges: live.askUserExchanges?.filter((e) => !ids.has(e.requestId)),
  };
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
    const remaining = afterPublishedSteps(live, steps);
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
        next.push(
          owner.turnShell
            ? owner
            : {
                id: owner.id,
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
  const { rest } = withoutUnsaved(replaced(chat), received, true, running);
  const at = firstMoved(withoutUnsaved(base.messages, received, false).rest, rest);
  if (at >= received.length) return chat;
  const drawn = keepDrawnMessages(
    received,
    { messages: rest, isStreaming: chat.isStreaming },
    true,
    chat.messages.slice(0, at),
  );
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
        let next = [...messages, ...existing.messages];
        if (replace) {
          // The older rows are the host's: a page's message is not one of them.
          const drawn = [...messages.slice(0, base.startIndex), ...existing.messages];
          // It says nothing about what runs, so an open question stays open.
          const turn = drawn.findLast((row) => row.unsureTurn)?.unsureTurn;
          const running = turn ? { turn } : undefined;
          const { unsaved } = withoutUnsaved(drawn, messages, true, running);
          const missing = new Set(unsaved.flatMap(({ rows }) => rows));
          const has = (row: ChatMessage) => !missing.has(row);
          next = reconcilePage(
            messages,
            { ...existing, messages: existing.messages.filter(has) },
            base.liveFrom === undefined
              ? base
              : { ...base, liveFrom: existing.messages.slice(0, base.liveFrom).filter(has).length },
          );
          next = keepUnsaved(next, drawn, next, running);
        }
        if (replace) {
          keepPageApprovals(next, existing.messages);
          revokeAttachmentUrls(existing.messages, next);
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
        const prior = existing?.replay ? beforeReplay(existing) : existing?.messages;
        const base =
          existing && prior
            ? {
                messages: existing.historyPage
                  ? [...messages.slice(0, existing.historyPage.startIndex), ...prior]
                  : prior,
                isStreaming: existing.isStreaming,
              }
            : null;
        const split = base && withoutUnsaved(base.messages, messages, false);
        const drawn = base
          ? keepDrawnMessages(messages, { ...base, messages: split!.rest })
          : { messages, isStreaming: false };
        if (base) drawn.messages = withRequests(drawn.messages, base.messages, split!.pairs);
        if (existing) reconcileAsks(drawn.messages, existing.messages);
        if (existing)
          revokeAttachmentUrls(existing.messages, [
            ...drawn.messages,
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
          [key]: base
            ? {
                ...emptyChat(),
                ...networkState,
                ...drawn,
                historyPage,
                replay: { base, received: messages },
                historyConfirmed: true as const,
              }
            : {
                ...emptyChat(),
                ...networkState,
                messages,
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
          const now = existing.messages.at(-1);
          const live = base.messages.at(-1);
          const current =
            now &&
            live &&
            now.id === live.id &&
            // The host's row that an ended answer was taken for can be another turn's.
            (live.isStreaming || !now.fromHistory || failedHere(now))
              ? { ...base, messages: [...base.messages.slice(0, -1), now] }
              : base;
          const all = [...received, ...messages];
          // What earlier chunks reconciled stays as it is (#4747): only this
          // chunk's messages are reconciled, plus the earlier chunk's last
          // message when that chunk held it back as the live answer (it was
          // the tail then, and is not any more) or moved the live answer
          // there across an inserted user message. `base` is the transcript
          // that earlier chunk reconciled against.
          const boundary = received.length - 1;
          const before = withoutUnsaved(base.messages, received, false).rest;
          const held =
            boundary >= 0 &&
            base.isStreaming &&
            (before[boundary]?.isStreaming === true || boundary === before.length);
          const { rest, unsaved, pairs } = withoutUnsaved(current.messages, all, false);
          // This chunk can show that an earlier message is another turn's than
          // it seemed: a chunk can end between a message and its answer.
          const kept = existing.messages.slice(
            0,
            Math.min(held ? boundary : received.length, firstMoved(before, rest)),
          );
          const drawn = keepDrawnMessages(all, { ...current, messages: rest }, true, kept);
          drawn.messages = withRequests(drawn.messages, current.messages, pairs);
          reconcileAsks(drawn.messages, current.messages);
          revokeAttachmentUrls(existing.messages, [
            ...drawn.messages,
            ...unsaved.flatMap(({ rows }) => rows),
          ]);
          return {
            buffers: {
              ...state.buffers,
              [key]: {
                ...existing,
                ...drawn,
                replay: { base: current, received: all },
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
              messages: [...existing.messages, ...messages],
              lastTouched: Date.now(),
            },
          },
        };
      }),

    finishHistoryReplay: (key, keepRunning, turnId, sent) =>
      mutateBuffer(key, (replaying) => {
        if (!replaying.replay) return {};
        const running = keepRunning && turnId ? { turn: turnId, sent } : undefined;
        const existing = { ...replaying, ...settleReplay(replaying, running) };
        const { base, received } = replaying.replay;
        const before = replaced(replaying);
        const keep = (messages: ChatMessage[]) => {
          const kept = keepUnsaved(messages, before, received, running);
          revokeAttachmentUrls([...before, ...replaying.messages], kept);
          return kept;
        };
        // Running status cannot make a lagging replay authoritative over
        // the live answer and its already drawn prefix.
        if (keepRunning && existing.isStreaming)
          return { messages: keep(existing.messages), replay: undefined };
        const { rest } = withoutUnsaved(before, received, true, running);
        const now = existing.messages.at(-1);
        const live = base.messages.at(-1);
        // A full replay is already reconciled. Progress that opened another
        // message afterward is live, not an unreceived history suffix. A
        // lagging backend can also omit just the answer that was live before
        // the replay; retain that answer even if this status ends its turn.
        if (
          received.length >= rest.length ||
          now?.id !== live?.id ||
          (base.isStreaming &&
            live?.isStreaming &&
            received.length === rest.length - 1 &&
            existing.messages.slice(0, received.length).every((m, i) => m.id === rest[i]!.id))
        ) {
          return { messages: keep(existing.messages), replay: undefined };
        }
        const drawn = keepDrawnMessages(received, existing, false);
        const messages = keep(drawn.messages);
        reconcileAsks(messages, existing.messages);
        return { ...drawn, messages, replay: undefined };
      }),
  };
}
