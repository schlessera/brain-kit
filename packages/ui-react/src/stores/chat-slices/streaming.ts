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
import { takeBackOwn, textsOf } from "./transcript.js";
import {
  isEmptyReply,
  joinEndedShell,
  joinOpenReply,
  joinRunningShell,
  settleOlderReply,
  requestReplyIndex,
  unownedReplyIndex,
} from "./turn-reply.js";
import { answersAbove, turnOf, withItsPrompt } from "./unsaved-failures.js";

type StreamingSliceSlice = Pick<
  ChatState,
  | "finishAssistantMessage"
  | "failAssistantMessage"
  | "setTurnNotice"
  | "setRetry"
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

    failAssistantMessage: (key, failure, turnId, replace = false) =>
      mutateBuffer(
        key,
        (chat) => {
          const msgs = [...chat.messages];
          let index = -1;
          const asked = turnId && chat.asked?.turn === turnId ? chat.asked.prompt : undefined;
          if (turnId) {
            index = msgs.findLastIndex((m) => m.role === "assistant" && turnOf(m) === turnId);
          }
          // The composer opens the turn's message before the turn has an id.
          if (index === -1) index = unownedReplyIndex(msgs, turnId, (m) => m.turnId);
          // The turn's words can have gone to an earlier turn's answer.
          let own: Partial<ChatMessage> | undefined;
          if (turnId && answersAbove(msgs, index, turnId, asked)) {
            const asks = msgs.findLastIndex((m) => m.role === "user");
            const taken = takeBackOwn(msgs[index]!, asks > index ? msgs.slice(asks + 1) : []);
            own = taken?.own;
            msgs[index] = { ...(taken?.restored ?? msgs[index]!), isStreaming: false };
            index = -1;
          }
          // A finished answer of the host's that has no name can be an earlier turn's.
          const reply = msgs[index];
          const owner = reply && turnOf(reply);
          if (
            reply &&
            !reply.isStreaming &&
            owner !== turnId &&
            // One that another turn streamed is that turn's.
            (reply.fromHistory || (owner && turnId))
          )
            index = -1;
          if (index === -1) {
            msgs.push({
              role: "assistant",
              content: "",
              toolCalls: [],
              parts: [],
              ...own,
              id: nextId(),
              isStreaming: false,
              timestamp: Date.now(),
              fromHistory: undefined,
              ...(turnId ? { turnId } : {}),
            });
            index = msgs.length - 1;
          }
          const target = msgs[index];
          msgs[index] = {
            ...withoutRetry(target),
            isStreaming: false,
            failure: target.failure && !replace ? target.failure : failure,
            failureLive: true,
            failureReceived: true,
            ...(turnId ? { turnId } : {}),
          };
          // The buffer streams while its newest message does: a follow-up
          // already running after this message keeps it streaming.
          const streaming = msgs.some((m) => m.role === "assistant" && m.isStreaming);
          return { messages: withItsPrompt(msgs, index, asked), isStreaming: streaming };
        },
        true,
      ),

    setTurnNotice: (key, notice, turnId) =>
      mutateBuffer(key, (chat) => {
        const msgs = [...chat.messages];
        let index = turnId
          ? msgs.findLastIndex(
              (m) => m.role === "assistant" && (m.turnId ?? m.streamTurnId) === turnId,
            )
          : -1;
        // As failAssistantMessage.
        if (index === -1) index = unownedReplyIndex(msgs, turnId);
        // A failure is the one account of a stop, except the host's own stop
        // (#4565): the diagnostic error it raised does not say why it stopped.
        if (
          index !== -1 &&
          ((msgs[index].failure && notice.cause !== "host_stop") ||
            msgs[index].runtimeNotice?.cause === notice.cause)
        )
          return {};
        if (index === -1) {
          msgs.push({
            id: nextId(),
            role: "assistant",
            content: "",
            toolCalls: [],
            parts: [],
            isStreaming: false,
            timestamp: Date.now(),
            ...(turnId ? { turnId } : {}),
          });
          index = msgs.length - 1;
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
