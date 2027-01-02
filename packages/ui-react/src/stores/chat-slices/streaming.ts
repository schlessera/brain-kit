/**
 * Streaming (#1361): how a turn's stream ends — finished, failed or
 * retrying — and what arrives after its text: blocks, the journal receipt
 * and promoted-link rewrites.
 */
import { rewriteLinkDestinations } from "@schlessera/brain-ui-sdk/internal/client";
import { isCutNotice } from "../../lib/cut-notice.js";
import { rebaseBlocks, rewriteTexts } from "../../lib/promoted-links.js";
import type { ChatMessage, ChatState } from "../chat-state.js";
import type { ChatSliceContext } from "./buffers.js";
import { isLaterTurn, withoutRetry } from "./buffers.js";
import { textsOf } from "./transcript.js";
import {
  isEmptyReply,
  joinEndedShell,
  joinOpenReply,
  joinRunningShell,
  newestReplyIndex,
  newRowIndex,
  settleOlderReply,
  requestReplyIndex,
  unownedReplyIndex,
} from "./turn-reply.js";

type StreamingSliceSlice = Pick<
  ChatState,
  | "finishAssistantMessage"
  | "failAssistantMessage"
  | "setTurnNotice"
  | "setRetry"
  | "setHostPhase"
  | "clearHostPhase"
  | "clearHostPhases"
  | "markAnswered"
  | "setMessageBlocks"
  | "setTurnJournal"
  | "rewriteMessageLinks"
  | "stampTurn"
  | "stampToolTurn"
  | "joinRunningReply"
  | "openTurnReply"
  | "setStreaming"
>;

export function createStreamingSlice(ctx: ChatSliceContext): StreamingSliceSlice {
  const { get, nextId, mutateBuffer, mutateLastAssistant, mutateToolHolder } = ctx;
  return {
    // A later turn's request can stand below the reply that ends.
    finishAssistantMessage: (key) =>
      mutateBuffer(key, (chat) => {
        const at = chat.messages.findLastIndex(
          (m) => m.role === "assistant" && (m.isStreaming || !m.turnShell),
        );
        const reply = chat.messages[at];
        if (!reply) return { isStreaming: false };
        const messages =
          reply.heldEmpty && isEmptyReply(reply)
            ? chat.messages.toSpliced(at, 1)
            : chat.messages.with(at, { ...withoutRetry(reply), isStreaming: false });
        return { messages, isStreaming: false };
      }),

    failAssistantMessage: (key, failure, turnId, replace = false, sent) =>
      mutateBuffer(
        key,
        (chat) => {
          const msgs = [...chat.messages];
          let index = -1;
          if (turnId) {
            index = msgs.findLastIndex((m) => m.role === "assistant" && m.turnId === turnId);
          }
          // The composer opens the turn's message before the turn has an id.
          if (index === -1) index = unownedReplyIndex(msgs, turnId, (m) => m.turnId, sent);
          if (index === -1) {
            index = newRowIndex(msgs, sent);
            msgs.splice(index, 0, {
              id: nextId(),
              role: "assistant",
              content: "",
              toolCalls: [],
              parts: [],
              isStreaming: false,
              timestamp: Date.now(),
              ...(turnId ? { turnId } : {}),
            });
          }
          const target = msgs[index];
          msgs[index] = {
            ...withoutRetry(target),
            isStreaming: false,
            failure: target.failure && !replace ? target.failure : failure,
            failureLive: true,
            ...(turnId ? { turnId } : {}),
          };
          // The buffer streams while its newest message does: a follow-up
          // already running after this message keeps it streaming.
          const streaming = msgs.some((m) => m.role === "assistant" && m.isStreaming);
          return { messages: msgs, isStreaming: streaming };
        },
        true,
      ),

    setTurnNotice: (key, notice, turnId, sent) =>
      mutateBuffer(key, (chat) => {
        const msgs = [...chat.messages];
        let index = turnId
          ? msgs.findLastIndex(
              (m) => m.role === "assistant" && (m.turnId ?? m.streamTurnId) === turnId,
            )
          : -1;
        // As failAssistantMessage.
        if (index === -1) index = unownedReplyIndex(msgs, turnId, undefined, sent);
        // A failure is the one account of a stop, except the host's own stop
        // (#4565): the diagnostic error it raised does not say why it stopped.
        if (
          index !== -1 &&
          ((msgs[index].failure && notice.cause !== "host_stop") ||
            msgs[index].runtimeNotice?.cause === notice.cause)
        )
          return {};
        if (index === -1) {
          index = newRowIndex(msgs, sent);
          msgs.splice(index, 0, {
            id: nextId(),
            role: "assistant",
            content: "",
            toolCalls: [],
            parts: [],
            isStreaming: false,
            timestamp: Date.now(),
            ...(turnId ? { turnId } : {}),
          });
        }
        msgs[index] = { ...msgs[index], runtimeNotice: notice, runtimeNoticeLive: true };
        return { messages: msgs };
      }),

    setRetry: (key, retry, turnId) =>
      mutateLastAssistant(
        key,
        (last) => {
          if (!last.isStreaming) return last;
          return retry ? { ...last, retry } : withoutRetry(last);
        },
        undefined,
        turnId,
      ),

    setHostPhase: (key, name, { turnId, requestId, scoped }) =>
      mutateBuffer(key, (chat) => {
        const at = newestReplyIndex(chat.messages, turnId);
        const last = chat.messages[at];
        // `finishing` follows the answer; every other phase is about a reply still open.
        if (!last || last.isStreaming === (name === "finishing")) return {};
        const turn = last.turnId ?? last.streamTurnId;
        const own =
          turnId && turn
            ? turnId === turn
            : requestId && last.requestId
              ? requestId === last.requestId
              : // Nothing to compare: only the session's own frame can be about it.
                scoped;
        if (!own) return {};
        const hostPhase = { name, at: Date.now() };
        return { messages: chat.messages.with(at, { ...last, hostPhase }) };
      }),

    clearHostPhase: (key) =>
      mutateBuffer(key, (chat) => {
        // A request or a later reply can stand below the row that holds it.
        if (!chat.messages.some((m) => m.hostPhase)) return {};
        return {
          messages: chat.messages.map((m) => {
            if (!m.hostPhase) return m;
            const { hostPhase: _phase, ...rest } = m;
            return rest;
          }),
        };
      }),

    clearHostPhases: () => {
      const { draft, buffers, clearHostPhase } = get();
      if (draft) clearHostPhase(null);
      for (const key of Object.keys(buffers)) clearHostPhase(key);
    },

    markAnswered: (key, turnId, sent) =>
      mutateBuffer(key, (chat) => {
        const rows = chat.messages.filter((m) => sent === undefined || m.requestId !== sent);
        const reply = rows[newestReplyIndex(rows, turnId)];
        if (!reply || reply.answered) return {};
        const at = chat.messages.indexOf(reply);
        return { messages: chat.messages.with(at, { ...reply, answered: true }) };
      }),

    setMessageBlocks: (key, blocks, turnId) =>
      mutateBuffer(key, (chat) => {
        const msgs = [...chat.messages];
        let index = -1;
        if (turnId) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === "assistant" && msgs[i].turnId === turnId) {
              index = i;
              break;
            }
          }
        }
        if (index === -1) {
          // No message carries the turn (an optimistic message opened by
          // the composer, or a frame without one): the last assistant
          // message, but only once it has finished — never a follow-up
          // still streaming.
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === "assistant") {
              if (!msgs[i].isStreaming) index = i;
              break;
            }
          }
        }
        if (index === -1) return {};
        // Blocks are anchored to the streamed text: after promoted links
        // rewrote it (#1698), they follow the rewrite.
        const rewrite = msgs[index].linkRewrite;
        msgs[index] = rewrite
          ? {
              ...msgs[index],
              blocks: rebaseBlocks(
                blocks,
                rewriteTexts(rewrite.texts, rewrite.links).map((result) => result.edits),
              ),
              linkRewrite: { ...rewrite, blocks },
            }
          : { ...msgs[index], blocks };
        return { messages: msgs };
      }),

    setTurnJournal: (key, turnId, journal) =>
      mutateBuffer(key, (chat) => ({ journals: { ...chat.journals, [turnId]: journal } }), true),

    rewriteMessageLinks: (key, links, turnId) =>
      mutateBuffer(key, (chat) => {
        if (links.length === 0) return {};
        const ofTurn = (m: ChatMessage) =>
          m.role === "assistant" && !!turnId && (m.turnId ?? m.streamTurnId) === turnId;
        let targets = chat.messages.filter(ofTurn);
        if (targets.length === 0) {
          // A message the composer opened before any turn was named.
          const last = chat.messages.findLast((m) => m.role === "assistant");
          if (last && !(last.turnId ?? last.streamTurnId)) targets = [last];
        }
        let changed = false;
        const msgs = chat.messages.map((m) => {
          if (!targets.includes(m)) return m;
          const current = textsOf(m);
          // Always from the streamed text, so every edit is in its offsets.
          const base =
            m.linkRewrite && m.linkRewrite.texts.length === current.length
              ? m.linkRewrite
              : { texts: current, links: {}, ...(m.blocks ? { blocks: m.blocks } : {}) };
          const merged = {
            ...base.links,
            ...Object.fromEntries(links.map((link) => [link.from, link.to])),
          };
          const results = rewriteTexts(base.texts, merged);
          if (results.every((result, k) => result.text === current[k])) return m;
          changed = true;
          let k = 0;
          const parts = m.parts.map((part) =>
            part.kind === "text" && !isCutNotice(part)
              ? { ...part, text: results[k++]!.text }
              : part,
          );
          const texts = results.map((result) => result.text);
          const map = new Map(Object.entries(merged));
          // Live, the aggregate is the parts joined; otherwise rewrite it as it is.
          const content =
            m.content === current.join("")
              ? texts.join("")
              : rewriteLinkDestinations(
                  m.content,
                  (destination) => map.get(destination) ?? destination,
                );
          const blocks = base.blocks
            ? rebaseBlocks(
                base.blocks,
                results.map((result) => result.edits),
              )
            : undefined;
          return {
            ...m,
            content,
            parts,
            ...(blocks ? { blocks } : {}),
            linkRewrite: { ...base, links: merged },
          };
        });
        return changed ? { messages: msgs } : {};
      }),

    stampTurn: (key, turnId, requestId) =>
      mutateLastAssistant(
        key,
        (last) =>
          last.isStreaming &&
          !last.turnId &&
          !isLaterTurn(last, turnId) &&
          (!requestId || last.requestId === requestId)
            ? { ...last, turnId }
            : last,
        undefined,
        turnId,
      ),

    joinRunningReply: (key, turnId) =>
      mutateBuffer(key, (chat) => ({
        messages: turnId
          ? joinRunningShell(chat.messages, turnId)
          : // A question of an older page has its own reply there.
            chat.historyPage?.startIndex
            ? chat.messages
            : joinEndedShell(chat.messages),
      })),

    openTurnReply: (key, turnId, callId) => {
      if (turnId)
        mutateBuffer(key, (chat) => {
          const messages = settleOlderReply(joinOpenReply(chat.messages, turnId), turnId);
          return messages === chat.messages ? {} : { messages };
        });
      const chat = key === null ? get().draft : get().buffers[key];
      const rows = chat?.messages ?? [];
      const at = turnId ? requestReplyIndex(rows, turnId) : -1;
      const shell = rows[at]?.turnShell ? rows[at] : undefined;
      if (chat?.isStreaming && !shell?.isStreaming) return;
      // A call of a turn stands with its question, and its text in a row of its
      // own. The question's row runs until then: a replay that lacks the call
      // keeps the row.
      if (shell && !!shell.isStreaming !== (callId !== undefined))
        mutateBuffer(key, () => ({
          messages: rows.with(at, { ...shell, isStreaming: callId !== undefined }),
          isStreaming: callId !== undefined,
        }));
      if (callId === undefined || (chat && turnId && unownedReplyIndex(rows, turnId) === -1))
        get().startAssistantMessage(key, turnId);
    },

    stampToolTurn: (key, toolUseId, turnId) =>
      mutateToolHolder(key, toolUseId, (holder) =>
        holder.isStreaming &&
        !holder.turnId &&
        !isLaterTurn(holder, turnId) &&
        holder.toolCalls.some((t) => t.id === toolUseId)
          ? { ...holder, turnId }
          : holder,
      ),

    setStreaming: (key, streaming) => mutateBuffer(key, () => ({ isStreaming: streaming })),
  };
}
