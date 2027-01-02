import { isCutNotice } from "../../lib/cut-notice.js";
import { matchAskExchanges } from "../../lib/ask-exchanges.js";
import type { ApprovalHandler } from "./google-read-approval.js";
import { ConversationTaskContext } from "../voice/conversation-outputs.js";
import type { TranscriptRange } from "../../lib/transcript-timeline.js";
import { IconButton } from "@schlessera/brain-ui-kit";
import { HandoffCard, RetriedFrom, splitRetried } from "./handoff-links.js";
import type { AskUserAnnotation, AskUserFormAnswers } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import { Suspense, memo, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import type {
  ChatMessage,
  ToolCall,
  MessagePart,
  AskUserExchange,
} from "../../stores/chat-store.js";
import { awaitsDecision, useChatStore } from "../../stores/chat-store.js";
import { ToolCallTimelineCellView } from "./tool-call-timeline-view.js";
import { PhaseRow } from "./turn-phase.js";
import { TurnStatus } from "./turn-status.js";
import { MarkdownContentView } from "./markdown-content-view.js";
import { linkifyPaths } from "./brain-markdown-links.js";
import { isAskExchangeTool, isShowBlockTool } from "../../lib/tool-names.js";
import { LocalExchangeNote } from "./local-exchange-note.js";
import { AnswerSuggestions } from "./answer-suggestions.js";
import type { ShowBlockPayload } from "@schlessera/brain-ui-sdk/client";
import { cachedShowBlockPayload } from "../../lib/show-block-payload.js";
import { Share2 } from "../icons.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import { ZoomableImage } from "../images/zoomable-image.js";
import { AttachmentCount, ThinkingBlock, TurnHeader, UserTurn } from "./transcript-turn.js";
import { ReadOnlyOffer } from "./read-only-offer.js";
import { TurnNotice } from "./turn-notice.js";
import { TurnJournal } from "./turn-journal.js";
import { clockTime } from "../../lib/format-time.js";
import type { ChatSlots } from "./chat-slots.js";
import type { NetworkTurnScroll } from "./network-turns.js";

import { pairPreviews, SentFiles, SentTrackFiles } from "./message-attachments.js";

const LazyMessageShareMenuInner = eagerLazyChunk(() =>
  import("./message-share-menu.js").then((m) => ({ default: m.MessageShareMenu })),
);

const LazyMessageShareMenu = memo(function LazyMessageShareMenu({
  message,
}: {
  message: ChatMessage;
}) {
  const [engaged, setEngaged] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapperClass = menuOpen
    ? "mt-1 flex justify-end opacity-100"
    : "mt-1 flex justify-end opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100";
  if (engaged) {
    return (
      <div className={wrapperClass}>
        <LazyChunkBoundary
          label="message-share-menu"
          variant="dialog"
          title="Share message"
          message="Couldn’t load message sharing controls. Retry when back online."
          onDismiss={() => {
            setMenuOpen(false);
            setEngaged(false);
          }}
        >
          <LazyMessageShareMenuInner message={message} defaultOpen onOpenChange={setMenuOpen} />
        </LazyChunkBoundary>
      </div>
    );
  }
  return (
    <div className={wrapperClass}>
      <div
        className="relative inline-flex"
        onPointerEnter={LazyMessageShareMenuInner.preload}
        onFocus={LazyMessageShareMenuInner.preload}
      >
        <IconButton
          size="sm"
          name="Share message"
          glyph={<Share2 className="h-3.5 w-3.5" />}
          haspopup="menu"
          expanded={false}
          onClick={() => {
            setMenuOpen(true);
            setEngaged(true);
          }}
        />
      </div>
    </div>
  );
});

/**
 * Header for turn-shell messages: isolated so non-shell messages (99% of
 * transcript rows) do not subscribe to `chat.activeSessionId` or `trackers`.
 */
function TurnShellHeader({
  message,
  who,
  effort,
  tone,
}: {
  message: ChatMessage;
  who: string;
  effort?: string;
  tone: "user" | "brain" | "neutral";
}) {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const shellStartedAt = useStore(root.stores.trackers, (s) => {
    if (!message.turnId || sessionId === null || s.recoverySupported !== true) return null;
    const latest = s.evidence[sessionId]?.latest;
    return latest && latest.turnId === message.turnId ? latest.startedAt : null;
  });
  return (
    <TurnHeader
      who={who}
      when={shellStartedAt !== null ? clockTime(shellStartedAt) : undefined}
      effort={effort}
      tone={tone}
    />
  );
}

export interface MessageBubbleProps {
  message: ChatMessage;
  taskSessionId?: string | null;
  onRevealTask?: (key: string) => void;
  arrival?: TranscriptRange;
  anchor?: string;
  journalVisible?: boolean;
  onToolApproval: ApprovalHandler;
  onAskUserSubmit: (
    requestId: string,
    answers: Record<string, string>,
    annotations?: Record<string, AskUserAnnotation>,
  ) => void;
  onAskUserCancel: (requestId: string) => void;
  onAskUserReask?: (text: string) => unknown;
  onAskUserFormSubmit?: (
    requestId: string,
    answers: AskUserFormAnswers,
    visibleNodes: string[],
  ) => void;
  onAskUserRankSubmit?: (requestId: string, order: string[], unchanged: boolean) => void;
  onAskUserListSubmit: (
    requestId: string,
    answers: Record<string, string>,
    notes?: Record<string, string>,
  ) => void;
  closing?: boolean;
  latestTurn?: boolean;
  /** Shows what the host is doing after this row's content (#4311). */
  phaseRow?: boolean;
  /** The latest turn's first tool that failed as read-only: the offer goes under it (#4296). */
  refusedWrite?: ToolCall;
  skipEntrance?: boolean;
  /** Optional hoisted chat-level session id to skip redundant per-row store hooks. */
  sessionId?: string | null;
  /** Optional hoisted flag from `ChatPage`; when false skips mounting `GoogleReadAnsweredTurn`. */
  hasGoogleReadAnswers?: boolean;
  /** Set on the first row of a turn's answer: the turn whose network line goes under its header (#6570). */
  networkTurnId?: string;
  networkTurnScroll?: NetworkTurnScroll;
}

export const MessageBubbleView = memo(function MessageBubbleView({
  message,
  onToolApproval,
  onAskUserSubmit,
  onAskUserCancel,
  onAskUserReask,
  onAskUserListSubmit,
  onAskUserRankSubmit,
  onAskUserFormSubmit,
  closing = false,
  latestTurn = closing,
  phaseRow = latestTurn,
  revealStep,
  refusedWrite,
  skipEntrance = false,
  anchor,
  journalVisible = true,
  arrival,
  taskSessionId,
  onRevealTask,
  sessionId,
  hasGoogleReadAnswers,
  networkTurnId,
  networkTurnScroll,
  slots,
}: MessageBubbleProps & { slots: ChatSlots; revealStep?: ToolCall }) {
  const root = useBrainUiRoot();
  const isUser = message.role === "user";
  // Dictated or reviewed voice text came in by voice; its source survives replay.
  const spoken =
    isUser && (message.source === "voice-dictate" || message.source === "voice-conversation");
  const who = isUser
    ? message.source === "voice-context"
      ? "Conversation task"
      : "You"
    : root.config.assistantName;
  const effort =
    isUser && message.thinkingLevel !== undefined
      ? message.effectiveThinkingLevel === undefined
        ? `effort ${message.thinkingLevel} requested`
        : message.effectiveThinkingLevel === message.thinkingLevel
          ? `effort ${message.thinkingLevel}`
          : `effort ${message.thinkingLevel} → ${message.effectiveThinkingLevel} (backend)`
      : undefined;
  const tone = isUser ? (message.source === "voice-context" ? "neutral" : "user") : "brain";
  const { GoogleReadAnsweredTurn, NetworkTurn } = slots;

  return (
    <div
      className={skipEntrance ? "py-4" : "bk-enter-message py-4"}
      data-transcript-anchor={anchor}
    >
      {message.turnShell ? (
        <TurnShellHeader message={message} who={who} effort={effort} tone={tone} />
      ) : (
        <TurnHeader
          who={who}
          when={
            // A retried message's time is when it was first sent, under it, and only when known (#5692).
            isUser && message.retried ? undefined : clockTime(message.timestamp)
          }
          effort={effort}
          tone={tone}
        />
      )}

      {/* Above the answer, so that text still streaming in stays last (#6570). */}
      {networkTurnId ? <NetworkTurn turnId={networkTurnId} scroll={networkTurnScroll} /> : null}

      {/* Content */}
      {isUser && message.retried ? (
        <RetriedTurn message={message} />
      ) : isUser && message.source === "handoff" ? (
        <HandoffCard
          content={message.content}
          files={
            message.attachmentFiles?.length ? (
              <SentFiles files={message.attachmentFiles} />
            ) : undefined
          }
        />
      ) : isUser && message.source === "ask_answer" ? (
        // The host sent the answer to a question whose turn had ended (#5691);
        // the answer is on the card that asked, so this only marks the turn.
        <UserTurn spoken={false}>
          <div className="text-sm leading-relaxed text-muted-foreground" data-ask-answer-turn="">
            Answered the question above
          </div>
        </UserTurn>
      ) : isUser && message.source === "voice-context" ? (
        <ConversationTaskContext
          message={message}
          sessionId={taskSessionId}
          onReveal={onRevealTask}
        />
      ) : isUser ? (
        <UserTurn spoken={spoken}>
          {spoken && message.content && (
            <span className="chat-message-body whitespace-pre-wrap">
              {linkifyPaths(message.content)}
            </span>
          )}
          <UserAttachments message={message} />
          {!spoken && message.content && (
            <div className="chat-message-body text-sm leading-relaxed text-foreground whitespace-pre-wrap">
              {linkifyPaths(message.content)}
            </div>
          )}
        </UserTurn>
      ) : (
        <AssistantContent
          revealStep={revealStep}
          refusedWrite={refusedWrite}
          message={message}
          arrival={arrival}
          onToolApproval={onToolApproval}
          onAskUserSubmit={onAskUserSubmit}
          onAskUserCancel={onAskUserCancel}
          onAskUserReask={onAskUserReask}
          onAskUserListSubmit={onAskUserListSubmit}
          onAskUserRankSubmit={onAskUserRankSubmit}
          onAskUserFormSubmit={onAskUserFormSubmit}
          closing={closing}
          latestTurn={latestTurn}
          phaseRow={phaseRow}
          slots={slots}
        />
      )}
      {/* Google reads the host answered without a card, at the end of their turn (#5215). */}
      {journalVisible && !isUser && hasGoogleReadAnswers !== false && (
        <GoogleReadAnsweredTurn turnId={message.turnId ?? message.streamTurnId} />
      )}
      {journalVisible && !isUser && !message.localExchange && (
        <TurnJournal
          turnId={message.turnId ?? message.streamTurnId}
          summary={message.journal}
          live={message.journalLive}
          sessionId={sessionId}
        />
      )}
    </div>
  );
});

/**
 * A Retry-on destination's first message (#5692): the user's own message,
 * retried from another chat, never a handoff card. A reviewed one has the
 * handoff card above it for the summary it was sent with.
 */
function RetriedTurn({ message }: { message: ChatMessage }) {
  const { handoff, request } = splitRetried(message.content, message.retried!.offset);
  const sentAt = message.retried!.sentAt;
  // A reviewed handoff resent as it was (a chained Retry-on): its card, as it was, with where and when it came from.
  if (handoff !== null && !request)
    return (
      <div className="flex w-full flex-col">
        <HandoffCard
          content={handoff}
          {...(message.attachmentFiles?.length
            ? { files: <SentFiles files={message.attachmentFiles} /> }
            : {})}
        />
        <RetriedFrom {...(sentAt !== undefined ? { sentAt } : {})} />
      </div>
    );
  return (
    <div className="flex w-full flex-col gap-3">
      {handoff !== null ? (
        <HandoffCard
          content={handoff}
          note="This chat only knows what is in this card and the message below."
        />
      ) : null}
      <div className="flex flex-col">
        <UserTurn spoken={false}>
          <UserAttachments message={message} />
          {request ? (
            <div className="chat-message-body text-sm leading-relaxed text-foreground whitespace-pre-wrap">
              {linkifyPaths(request)}
            </div>
          ) : null}
        </UserTurn>
        <RetriedFrom
          {...(message.retried!.sentAt !== undefined ? { sentAt: message.retried!.sentAt } : {})}
        />
      </div>
    </div>
  );
}

/**
 * What the user attached. An image whose original is known is one row with its
 * preview (#3988). Other images render as thumbnails from their local URLs;
 * resumed-from-history messages carry only a count, so they get a neutral
 * "N image(s)" chip instead. A photo set's contact sheets are in neither: the
 * set has its own row.
 */
function UserAttachments({ message }: { message: ChatMessage }) {
  const { paired, loose } = pairPreviews(message.attachments, message.attachmentFiles);
  return (
    <>
      {loose.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {loose.map((a, i) => (
            <ZoomableImage
              key={i}
              src={a.previewUrl}
              alt="Attached image"
              toolbar={false}
              className="h-20 w-20 cursor-zoom-in rounded-lg border border-border/60 object-cover"
            />
          ))}
        </div>
      ) : !paired.size && message.attachmentCount && message.attachmentCount > 0 ? (
        <AttachmentCount count={message.attachmentCount} />
      ) : null}
      {!!message.files?.length && <SentTrackFiles files={message.files} />}
      {!!message.attachmentFiles?.length && (
        <SentFiles files={message.attachmentFiles} previews={paired} />
      )}
    </>
  );
}

type PartGroup =
  | { kind: "thinking"; text: string; isLast: boolean }
  | {
      kind: "text";
      text: string;
      isLast: boolean;
      isLastText: boolean;
      textIndex: number;
      blockIndex: number;
    }
  | { kind: "tools"; toolCalls: ToolCall[]; keys: string[]; isLast: boolean }
  | { kind: "askUser"; exchange: AskUserExchange; isLast: boolean }
  | { kind: "block"; payload: ShowBlockPayload; isLast: boolean };

function groupParts(
  parts: MessagePart[],
  toolCalls: ToolCall[],
  askUserExchanges: AskUserExchange[] | undefined,
): { groups: PartGroup[]; unmatchedExchanges: AskUserExchange[]; textOffsets: number[] } {
  // The runtime can reuse one tool-use ID for several calls (#4513); a later
  // call under it gets its own key, so neither card replaces the other.
  const toolKeys = new Map<string, number>();
  const toolKey = (id: string) => {
    const n = toolKeys.get(id) ?? 0;
    toolKeys.set(id, n + 1);
    return n ? `tool-repeat:${n}:${id}` : `tool:${id}`;
  };

  const groups: PartGroup[] = [];
  const { byPart, unmatched } = matchAskExchanges(parts, toolCalls, askUserExchanges);
  let partIndex = -1;
  let textSeen = 0;
  // The host's blocks count the reply's own texts.
  let notices = 0;
  let textOffset = 0;
  const textOffsets: number[] = [];
  for (const part of parts) {
    partIndex++;
    if (part.kind === "tool") {
      const tool = toolCalls[part.toolIndex];
      if (!tool) continue;
      if (isAskExchangeTool(tool)) {
        const exchange = byPart.get(partIndex);
        if (exchange) {
          groups.push({ kind: "askUser", exchange, isLast: false });
        }
        continue;
      }
      if (isShowBlockTool(tool)) {
        const payload = cachedShowBlockPayload(tool);
        if (payload?.block.kind === "suggestions") continue;
        if (payload) {
          groups.push({ kind: "block", payload, isLast: false });
          continue;
        }
      }
      const last = groups[groups.length - 1];
      if (last?.kind === "tools") {
        last.toolCalls.push(tool);
        last.keys.push(toolKey(tool.id));
      } else {
        groups.push({ kind: "tools", toolCalls: [tool], keys: [toolKey(tool.id)], isLast: false });
      }
    } else if (part.text.trim()) {
      if (part.kind === "text") {
        textOffsets.push(textOffset);
        textOffset += part.text.length;
        const isNotice = isCutNotice(part);
        groups.push({
          kind: "text",
          text: part.text,
          isLast: false,
          isLastText: false,
          textIndex: textSeen,
          blockIndex: isNotice ? -1 : textSeen - notices,
        });
        textSeen++;
        if (isNotice) notices++;
      } else {
        groups.push({ kind: "thinking", text: part.text, isLast: false });
      }
    } else if (part.kind === "text") {
      textOffsets.push(textOffset);
      textOffset += part.text.length;
      textSeen++;
    }
  }
  const last = groups[groups.length - 1];
  if (last) last.isLast = true;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]!;
    if (g.kind === "text") {
      g.isLastText = true;
      break;
    }
  }
  return { groups, unmatchedExchanges: unmatched, textOffsets };
}

/** The classified blocks anchored to the n-th text part, or nothing. */
function blocksFor(message: ChatMessage, blockIndex: number, source = message.blocks) {
  if (!source || source.length === 0) return undefined;
  const own = source.filter((b) => b.partIndex === blockIndex);
  return own.length ? own : undefined;
}

function AssistantContent({
  revealStep,
  refusedWrite,
  message,
  arrival,
  onToolApproval,
  onAskUserSubmit,
  onAskUserCancel,
  onAskUserReask,
  onAskUserListSubmit,
  onAskUserRankSubmit,
  onAskUserFormSubmit,
  closing,
  latestTurn,
  phaseRow,
  slots,
}: {
  message: ChatMessage;
  arrival?: TranscriptRange;
  onToolApproval: ApprovalHandler;
  onAskUserSubmit: (
    requestId: string,
    answers: Record<string, string>,
    annotations?: Record<string, AskUserAnnotation>,
  ) => void;
  onAskUserCancel: (requestId: string) => void;
  onAskUserReask?: (text: string) => unknown;
  onAskUserFormSubmit?: (
    requestId: string,
    answers: AskUserFormAnswers,
    visibleNodes: string[],
  ) => void;
  onAskUserRankSubmit?: (requestId: string, order: string[], unchanged: boolean) => void;
  onAskUserListSubmit: (
    requestId: string,
    answers: Record<string, string>,
    notes?: Record<string, string>,
  ) => void;
  closing: boolean;
  latestTurn: boolean;
  phaseRow: boolean;
  slots: ChatSlots;
  revealStep?: ToolCall;
  refusedWrite?: ToolCall;
}) {
  const { BlockCard, DeliveredExchange, StatsAnswer } = slots;
  const semanticMessage = arrival?.source ?? message;
  const [expandedTools, setExpandedTools] = useState<Set<string>>(() => new Set());
  const previousLive = useRef(message.isStreaming);
  useEffect(() => {
    if (previousLive.current && !message.isStreaming) setExpandedTools(new Set());
    previousLive.current = message.isStreaming;
  }, [message.isStreaming]);
  const showShare =
    !message.isStreaming &&
    !!message.content &&
    message.content.trim().length > 0 &&
    (!arrival || arrival.end >= message.content.length);

  const { groups, unmatchedExchanges, textOffsets } = useMemo(
    () => groupParts(message.parts, message.toolCalls, message.askUserExchanges),
    [message.parts, message.toolCalls, message.askUserExchanges],
  );

  // Use the step's own card key for both Show in chat and manual expansion.
  // Recovery may split a run, and separate runs can reuse a tool ID.
  if (revealStep) {
    for (const group of groups) {
      if (group.kind !== "tools") continue;
      const key = group.keys[group.toolCalls.indexOf(revealStep)];
      if (!key) continue;
      if (!expandedTools.has(key)) setExpandedTools(new Set([...expandedTools, key]));
      break;
    }
  }

  const lastGroup = groups.at(-1);
  const approval =
    lastGroup?.kind === "tools" ? lastGroup.toolCalls.find(awaitsDecision) : undefined;

  const renderExchange = (ex: AskUserExchange, key: string | number) => (
    <DeliveredExchange
      key={key}
      exchange={ex}
      onAskUserSubmit={onAskUserSubmit}
      onAskUserCancel={onAskUserCancel}
      onAskUserReask={onAskUserReask}
      onAskUserListSubmit={onAskUserListSubmit}
      onAskUserRankSubmit={onAskUserRankSubmit}
      onAskUserFormSubmit={onAskUserFormSubmit}
    />
  );

  return (
    <div className="space-y-3">
      {message.statsAnswer ? <StatsAnswer sections={message.statsAnswer} /> : null}
      {message.localExchange ? <LocalExchangeNote exchange={message.localExchange} /> : null}
      {groups.flatMap((group, i) => {
        switch (group.kind) {
          case "thinking":
            return (
              <ThinkingSection
                key={i}
                content={group.text}
                isStreaming={message.isStreaming && group.isLast}
              />
            );
          case "tools": {
            const setExpanded = (expanded: boolean) =>
              setExpandedTools((previous) => {
                const next = new Set(previous);
                for (const key of group.keys) {
                  if (expanded) next.add(key);
                  else next.delete(key);
                }
                return next;
              });
            const collapsed = !group.keys.some((key) => expandedTools.has(key));
            const steps = group.keys.map((key, toolIndex) => (
              <ToolCallTimelineCellView
                key={key}
                toolCalls={group.toolCalls}
                turnId={message.turnId ?? message.streamTurnId}
                toolIndex={toolIndex}
                onApproval={onToolApproval}
                live={!!message.isStreaming}
                collapsed={collapsed}
                onExpand={() => setExpanded(true)}
                onCollapse={() => setExpanded(false)}
                slots={slots}
              />
            ));
            return refusedWrite && group.toolCalls.includes(refusedWrite)
              ? [...steps, <ReadOnlyOffer key={`read-only:${refusedWrite.id}`} />]
              : steps;
          }
          case "block":
            return (
              <Suspense key={i} fallback={null}>
                <BlockCard {...group.payload} />
              </Suspense>
            );
          case "askUser":
            return renderExchange(group.exchange, i);
          case "text": {
            const offset = textOffsets[group.textIndex] ?? 0;
            const range = arrival
              ? { start: arrival.start - offset, end: arrival.end - offset }
              : undefined;
            if (range && (range.end <= 0 || range.start >= group.text.length)) return [];
            return group.isLastText ? (
              <div key={i} className="group relative">
                <div className="chat-message-body">
                  <MarkdownContentView
                    content={group.text}
                    blocks={blocksFor(message, group.blockIndex, arrival?.blocks)}
                    range={range}
                    streaming={message.isStreaming && group.isLast}
                    BlockCard={BlockCard}
                    syncFallback={slots.syncMarkdownFallback}
                  />
                </div>
                {showShare && <LazyMessageShareMenu message={semanticMessage} />}
              </div>
            ) : (
              <div key={i} className="chat-message-body">
                <MarkdownContentView
                  content={group.text}
                  blocks={blocksFor(message, group.blockIndex, arrival?.blocks)}
                  range={range}
                  streaming={message.isStreaming && group.isLast}
                  BlockCard={BlockCard}
                  syncFallback={slots.syncMarkdownFallback}
                />
              </div>
            );
          }
        }
      })}

      {unmatchedExchanges.map((ex) => renderExchange(ex, ex.requestId))}

      {message.failure && !message.isStreaming ? (
        <slots.TurnError message={message} latest={latestTurn} />
      ) : null}

      {message.runtimeNotice &&
      (!message.failure || message.runtimeNotice.cause === "host_stop") &&
      !message.isStreaming ? (
        <TurnNotice message={message} />
      ) : null}

      {(message.isStreaming || approval?.restored) &&
        (message.retry ? (
          <TurnStatus message={message} mode="retry" />
        ) : approval ? (
          <TurnStatus
            message={message}
            mode="approval"
            target={approval.name}
            restored={approval.restored}
            turnId={approval.approvalTurnId}
          />
        ) : groups.length === 0 && unmatchedExchanges.length === 0 ? (
          <TurnStatus message={message} mode="thinking" />
        ) : null)}

      {phaseRow && groups.length > 0 ? <PhaseRow message={message} /> : null}

      {closing && <AnswerSuggestions message={semanticMessage} />}
    </div>
  );
}

function ThinkingSection({ content, isStreaming }: { content: string; isStreaming: boolean }) {
  const [expanded, setExpanded] = useState(isStreaming);
  const prevStreaming = useRef(isStreaming);
  useEffect(() => {
    if (prevStreaming.current && !isStreaming) setExpanded(false);
    prevStreaming.current = isStreaming;
  }, [isStreaming]);

  return (
    <ThinkingBlock
      content={linkifyPaths(content)}
      chars={content.length}
      streaming={isStreaming}
      open={expanded}
      onOpenChange={setExpanded}
    />
  );
}
