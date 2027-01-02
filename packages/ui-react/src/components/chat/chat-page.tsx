import { TurnPhaseAnnouncer } from "./turn-phase.js";
import { ChatLifetime, RetirementNotice } from "./chat-lifetime.js";
import {
  transcriptMessage,
  transcriptTimelineFor,
  transcriptRange,
  type TranscriptEntry,
} from "../../lib/transcript-timeline.js";
import { networkTurnRows, unplacedNetworkTurns } from "../../lib/network-turns.js";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  dialogueReadsFor,
  dialogueTailMissing,
  earlierDialogueRead,
  earlierDialogueTarget,
} from "../../voice/conversation-client.js";
import {
  ConversationCoverageNotice,
  ConversationEndDividerRow,
  ConversationOutput,
  ConversationPermissionOutcomes,
  ConversationRecognitionRow,
  ConversationTaskContext,
} from "../voice/conversation-outputs.js";
import { currentAsk } from "../../lib/ask-exchanges.js";
import { ASK_DISMISS_REASON } from "../../lib/ask-history.js";
import { replyToToolApproval, type GoogleReadChoice } from "../../lib/tool-approval.js";
import type { AskUserFormAnswers } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import {
  memo,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  type ReactNode,
} from "react";
import { TranscriptReadingScope } from "@schlessera/brain-ui-kit/internal";
import { Button } from "@schlessera/brain-ui-kit";
import { useChatStore, activeChat, restorationOf, type ToolCall } from "../../stores/chat-store.js";
import type { AskUserAnnotation } from "@schlessera/brain-ui-sdk/protocol";
import type { AnswerPayload } from "../../lib/answer-delivery/types.js";
import { useActivityStore, spanForTool } from "../../stores/activity-store.js";
import { useUIStore } from "../../stores/ui-store.js";
import { useWebSocket } from "../../hooks/use-websocket.js";
import { useTrackerSeen } from "../../hooks/use-tracker-seen.js";
import { useMaskStore, type MaskRequest } from "../../stores/mask-store.js";
import { useMarkupStore, type MarkupRequest } from "../../stores/markup-store.js";
import { useSecretRequestStore, type SecretRequest } from "../../stores/secret-request-store.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import { UnconfirmedSends } from "./unconfirmed-sends.js";
import { AnswerSuggestions } from "./answer-suggestions.js";
import { latestRefusedWrite } from "../../lib/refused-write.js";
import { closingReply } from "../../stores/chat-slices/turn-reply.js";
import { MessageBubbleView } from "./message-bubble-view.js";
import { ChatSlotsProvider } from "./chat-slots.js";
import { LAZY_CHAT_SLOTS, preloadToolCallEntry } from "./chat-slots-lazy.js";
import { ChatPolicyDisc } from "./chat-policy-disc.js";
import {
  ChatPolicyProvider,
  ChatProfileSlotProvider,
  useChatPolicyController,
  type ChatProfileSlot,
} from "./chat-policy-state.js";
import { NetworkGrantsBar } from "./network-grants-bar.js";
const POLICY_DISC_STYLE = { position: "absolute", left: 16, top: 10, zIndex: 10 } as const;
const DISC_ROW_STYLE = { position: "absolute", right: 16, top: 10, zIndex: 10 } as const;
const SCROLL_BTN_STYLE = {
  position: "absolute",
  bottom: 10,
  left: "50%",
  transform: "translateX(-50%)",
} as const;

import { GoogleReadGrantsPanel } from "./google-read-grants-panel.js";

const LazyMaskEditor = eagerLazyChunk(() =>
  import("../images/mask-editor.js").then((m) => ({ default: m.MaskEditor })),
);

import { GoogleUnknownChangesPanel } from "./google-unknown-changes.js";
import { useWorkRestore } from "../../hooks/use-local-work.js";
import { messageFingerprint } from "../../lib/message-fingerprint.js";

/** How long a restored transcript position is held against late layout (#1014). */
const RESTORE_HOLD_MS = 1_500;
import { WelcomeState } from "./welcome-state.js";
import { RestorationState } from "./restoration-state.js";
import { DigestCardGate, type DigestCardBodyProps } from "../activity/digest-card-gate.js";

const LazyDigestCardBodyInner = eagerLazyChunk(() =>
  import("../activity/digest-card-body.js").then((m) => ({ default: m.DigestCardBody })),
);

function LazyDigestCardBody(props: DigestCardBodyProps) {
  const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
  return (
    <LazyChunkBoundary
      label="digest-card"
      message="Couldn’t load briefing summary. Retry when back online."
      resetKeys={[wsOnline]}
    >
      <LazyDigestCardBodyInner {...props} />
    </LazyChunkBoundary>
  );
}
import { LazyFilePanel, LazySettingsPanel } from "../layout/lazy-panels.js";
import { Composer, type ComposerHandle } from "./composer.js";
import { ChatComposerRow } from "./composer-row.js";
import { sendReask } from "./reask-send.js";
import { StateRoomNotice } from "./state-room-notice.js";
import { HandoffMarker } from "./handoff-links.js";
import { useHandoffStore, type HandoffLink } from "../../stores/handoff-store.js";
import { markerPosition } from "../../lib/handoff.js";
import type { ChatMessage } from "../../stores/chat-state.js";
import { useChatCommands } from "./use-chat-commands.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { DiscButton, DiscRow, Overlay } from "@schlessera/brain-ui-kit";
import { useRootStore } from "../../root-context.js";
import { SessionsPane } from "./sessions-pane.js";
import { SessionDrawer } from "./session-drawer.js";
import { trackerLabel, useWorkingSessions } from "../../hooks/use-working-sessions.js";
import { announcementText } from "../../lib/tracker-announcer.js";
import type { TrackerState } from "../../lib/trackers.js";
import { useDestinationPress } from "../../hooks/use-destination-press.js";
import { FIRST_CONTROL, focusFirst, openModal } from "../../lib/destination-start.js";
import { primeClientEnvironment, READING_COLUMN_ATTR } from "../../lib/client-environment.js";
import { NetworkTurnAnnouncer } from "./network-turn-announcer.js";
import type { NetworkTurnScroll } from "./network-turns.js";
import { OutgoingSnapshots } from "./outgoing-snapshots.js";
const LazySecretCaptureHost = eagerLazyChunk(() =>
  import("../secrets/secret-capture.js").then((m) => ({ default: m.SecretCaptureHost })),
);
const LazyMarkupEditorHost = eagerLazyChunk(() =>
  import("../images/markup-editor.js").then((m) => ({ default: m.MarkupEditorHost })),
);
const LazySubagentView = eagerLazyChunk(() =>
  import("./subagent-view.js").then((m) => ({ default: m.SubagentView })),
);
function UnconfirmedSendsGate() {
  const hasAny = useRootStore("drafts", (s) => {
    for (const k in s.sends) {
      const send = s.sends[k];
      if (send && send.state === "unconfirmed" && !send.snapshotId) return true;
    }
    return false;
  });
  if (!hasAny) return null;
  return <UnconfirmedSends />;
}
const LazyStreamingPanel = eagerLazyChunk(() =>
  import("../quick-actions/streaming-modal.js").then((m) => ({ default: m.StreamingPanel })),
);
const LazyWhatsupPanel = eagerLazyChunk(() =>
  import("../quick-actions/whatsup-modal.js").then((m) => ({ default: m.WhatsupPanel })),
);
const LazySearchPanel = eagerLazyChunk(() =>
  import("../quick-actions/search-modal.js").then((m) => ({ default: m.SearchPanel })),
);
const LazyAddPanel = eagerLazyChunk(() =>
  import("../quick-actions/add-modal.js").then((m) => ({ default: m.AddPanel })),
);
const LazyHandoffSheet = eagerLazyChunk(() =>
  import("./handoff-sheet.js").then((m) => ({ default: m.HandoffSheet })),
);
const LazyChatApprovalStack = eagerLazyChunk(() =>
  import("./approval-stack.js").then((m) => ({ default: m.ChatApprovalStack })),
);
const LazyGoogleReadAnsweredOrphans = eagerLazyChunk(() =>
  import("./google-read-answered.js").then((m) => ({ default: m.GoogleReadAnsweredOrphans })),
);
const LazyUnplacedNetworkTurns = eagerLazyChunk(() =>
  import("./network-turns.js").then((m) => ({ default: m.UnplacedNetworkTurns })),
);

/** Network use of turns the transcript has no row for. `loading`: a missing row may still arrive. */
function UnplacedNetworkTurnsGate({
  rows,
  loading,
  scroll,
}: {
  rows: ReadonlyMap<string, string>;
  loading: boolean;
  scroll: NetworkTurnScroll;
}) {
  const turnIds = useChatStore(
    useShallow((s) => unplacedNetworkTurns(activeChat(s).networkTurns, rows, loading)),
  );
  const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
  if (turnIds.length === 0) return null;
  return (
    <LazyChunkBoundary
      label="network-turns"
      message="Couldn’t load what this chat did on the network. Retry when back online."
      resetKeys={[wsOnline]}
    >
      <LazyUnplacedNetworkTurns turnIds={turnIds} scroll={scroll} />
    </LazyChunkBoundary>
  );
}

function ChatApprovalStackGate({
  send,
}: {
  send: (
    message: Parameters<typeof Composer>[0]["send"] extends (m: infer M) => unknown ? M : never,
  ) => boolean;
}) {
  const hasPending = useChatStore((s) =>
    (activeChat(s).networkApprovals ?? []).some((item) => !item.readOnly),
  );
  const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
  if (!hasPending) return null;
  return (
    <LazyChunkBoundary
      label="chat-approval-stack"
      message="Couldn’t load pending network approvals. Nothing was approved — retry when back online."
      resetKeys={[wsOnline]}
    >
      <LazyChatApprovalStack send={send} />
    </LazyChunkBoundary>
  );
}

function GoogleReadAnsweredOrphansGate() {
  const hasRecords = useChatStore(
    (s) =>
      (activeChat(s).googleReadAnswers?.length ?? 0) > 0 ||
      (activeChat(s).calendarReceipts?.length ?? 0) > 0,
  );
  const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
  if (!hasRecords) return null;
  return (
    <LazyChunkBoundary
      label="google-read-answered"
      message="Couldn’t load Google and Calendar approval receipts. Retry when back online."
      resetKeys={[wsOnline]}
    >
      <LazyGoogleReadAnsweredOrphans />
    </LazyChunkBoundary>
  );
}

function MountOnOpen({
  open,
  label,
  title,
  onClose,
  children,
}: {
  open: boolean;
  label?: string;
  title?: string;
  onClose?: () => void;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  const [failed, setFailed] = useState(false);
  if (open && !mounted) {
    setMounted(true);
    if (failed) setFailed(false);
  } else if (!open && failed) {
    setFailed(false);
    setMounted(false);
  }
  if (!mounted) return null;
  if (!label) return <>{children}</>;
  return (
    <LazyChunkBoundary
      label={label}
      variant="dialog"
      title={title}
      message={`Couldn’t load ${title ?? "this panel"}. Retry when back online.`}
      resetKeys={[open]}
      onError={() => setFailed(true)}
      onReset={() => setFailed(false)}
      onDismiss={() => {
        setFailed(false);
        setMounted(false);
        onClose?.();
      }}
    >
      {children}
    </LazyChunkBoundary>
  );
}

const ChatSettingsPanelHost = memo(function ChatSettingsPanelHost() {
  const open = useUIStore((s) => s.settingsPanelOpen);
  const setOpen = useUIStore((s) => s.setSettingsPanelOpen);
  const onClose = useCallback(() => setOpen(false), [setOpen]);
  return <LazySettingsPanel open={open} onClose={onClose} />;
});

const ChatFilePanelHost = memo(function ChatFilePanelHost() {
  const open = useUIStore((s) => s.filePanelOpen);
  const setOpen = useUIStore((s) => s.setFilePanelOpen);
  const onClose = useCallback(() => setOpen(false), [setOpen]);
  return <LazyFilePanel open={open} onClose={onClose} />;
});

const ChatQuickActionPanels = memo(function ChatQuickActionPanels() {
  const syncPanelOpen = useUIStore((s) => s.syncPanelOpen);
  const setSyncPanelOpen = useUIStore((s) => s.setSyncPanelOpen);
  const whatsupPanelOpen = useUIStore((s) => s.whatsupPanelOpen);
  const setWhatsupPanelOpen = useUIStore((s) => s.setWhatsupPanelOpen);
  const searchPanelOpen = useUIStore((s) => s.searchPanelOpen);
  const setSearchPanelOpen = useUIStore((s) => s.setSearchPanelOpen);
  const addPanelOpen = useUIStore((s) => s.addPanelOpen);
  const setAddPanelOpen = useUIStore((s) => s.setAddPanelOpen);
  const closeSyncPanel = useCallback(() => setSyncPanelOpen(false), [setSyncPanelOpen]);
  const closeWhatsupPanel = useCallback(() => setWhatsupPanelOpen(false), [setWhatsupPanelOpen]);
  const closeSearchPanel = useCallback(() => setSearchPanelOpen(false), [setSearchPanelOpen]);
  const closeAddPanel = useCallback(() => setAddPanelOpen(false), [setAddPanelOpen]);
  return (
    <>
      <MountOnOpen
        open={syncPanelOpen}
        label="brain-sync"
        title="Brain Sync"
        onClose={closeSyncPanel}
      >
        <LazyStreamingPanel
          open={syncPanelOpen}
          onClose={closeSyncPanel}
          title="Brain Sync"
          endpoint="/api/brain/sync"
        />
      </MountOnOpen>
      <MountOnOpen
        open={whatsupPanelOpen}
        label="daily-briefing"
        title="Daily briefing"
        onClose={closeWhatsupPanel}
      >
        <LazyWhatsupPanel open={whatsupPanelOpen} onClose={closeWhatsupPanel} />
      </MountOnOpen>
      <MountOnOpen
        open={searchPanelOpen}
        label="search-panel"
        title="Search"
        onClose={closeSearchPanel}
      >
        <LazySearchPanel open={searchPanelOpen} onClose={closeSearchPanel} />
      </MountOnOpen>
      <MountOnOpen open={addPanelOpen} label="add-note" title="Add a note" onClose={closeAddPanel}>
        <LazyAddPanel open={addPanelOpen} onClose={closeAddPanel} />
      </MountOnOpen>
    </>
  );
});

const ChatAuxPanels = memo(function ChatAuxPanels() {
  return (
    <>
      <ChatSettingsPanelHost />
      <ChatQuickActionPanels />
      <ChatFilePanelHost />
    </>
  );
});

function MaskEditorGate(props: {
  onSubmit: (request: MaskRequest, maskPngBase64: string) => boolean;
  onCancel: (request: MaskRequest, message: string) => boolean;
}) {
  const root = useBrainUiRoot();
  const request = useMaskStore((s) => s.request);
  if (!request) return null;
  return (
    <LazyChunkBoundary
      label="mask-editor"
      variant="dialog"
      title="Image mask editor"
      message="Couldn’t load the mask editor. Retry when back online, or close to cancel."
      onDismiss={() => {
        if (!props.onCancel(request, "The user closed the mask editor")) return false;
        root.stores.mask.getState().close();
        return true;
      }}
    >
      <LazyMaskEditor {...props} />
    </LazyChunkBoundary>
  );
}

function MarkupEditorGate(props: {
  onDecline: (request: MarkupRequest, message: string) => boolean;
}) {
  const root = useBrainUiRoot();
  const request = useMarkupStore((s) => s.request);
  if (!request) return null;
  return (
    <LazyChunkBoundary
      label="markup-editor"
      variant="dialog"
      title="Image markup editor"
      message="Couldn’t load the markup editor. Retry when back online, or close to decline."
      onDismiss={() => {
        if (!props.onDecline(request, "The user closed the markup editor")) return false;
        root.stores.markup.getState().close(request.requestId);
        return true;
      }}
    >
      <LazyMarkupEditorHost {...props} />
    </LazyChunkBoundary>
  );
}

function SecretCaptureGate() {
  const root = useBrainUiRoot();
  const request = useSecretRequestStore((s) => s.request);
  if (!request) return null;
  return (
    <LazyChunkBoundary
      label="secret-capture"
      variant="dialog"
      title="Secret for the host"
      message="Couldn’t load the secret card. Retry when back online, or close to decline."
      onDismiss={() => {
        void declineSecretRequestLater(root, request);
        return true;
      }}
    >
      <LazySecretCaptureHost />
    </LazyChunkBoundary>
  );
}

/**
 * The chunk that declines did not load: decline over the same route from
 * here, closing the card only once the host took it.
 */
async function declineSecretRequestLater(
  root: ReturnType<typeof useBrainUiRoot>,
  request: SecretRequest,
): Promise<void> {
  const query = request.turnId ? `?turnId=${encodeURIComponent(request.turnId)}` : "";
  try {
    const res = await root.request(`${root.apiBase()}${request.declinePath}${query}`, {
      method: "POST",
      cache: "no-store",
    });
    if (res.ok || res.status === 404) root.stores.secrets.getState().close(request.requestId);
  } catch {
    /* The card stays; the host withdraws it when the turn ends. */
  }
}

function HandoffSheetOpened({ sourceSessionId }: { sourceSessionId: string }) {
  const root = useBrainUiRoot();
  // Capture historySettles synchronously when the sheet opens, before the lazy
  // chunk loads, so a fast session_history replay settling during chunk fetch
  // is never missed by HandoffReview.
  const [settlesAtOpen] = useState(
    () => root.stores.chat.getState().historySettles[sourceSessionId] ?? 0,
  );
  return (
    <LazyChunkBoundary
      label="handoff-sheet"
      variant="dialog"
      title="Continue on another backend"
      message="Couldn’t load the handoff review sheet. Retry when back online."
      onDismiss={() => root.stores.handoff.getState().close()}
    >
      <LazyHandoffSheet settlesAtOpen={settlesAtOpen} />
    </LazyChunkBoundary>
  );
}

function HandoffSheetGate() {
  const sheet = useHandoffStore((s) => s.sheet);
  if (!sheet) return null;
  return <HandoffSheetOpened key={sheet.handoffId} sourceSessionId={sheet.sourceSessionId} />;
}

/**
 * How much of a long transcript is rendered at once, and how much more each
 * "show earlier" reveals.
 *
 * The transcript is the one part of this app with no natural size limit: a
 * resumed session can replay hundreds of messages, and every one of them is a
 * parsed markdown tree that the browser then has to lay out and keep. Rendering
 * a window instead bounds the DOM without a virtualiser — messages are wildly
 * variable in height, and estimating that is where virtualisers get scroll
 * position wrong.
 */
const WINDOW_SIZE = 8;

const NO_LINKS: HandoffLink[] = [];
const NO_ENTRIES: TranscriptEntry[] = [];

/**
 * After how many messages a forward marker sits: after the turn where the
 * source stood when it was handed off, so it keeps its place as the source
 * continues; at the end when that is unknown.
 */
function markerAfter(link: HandoffLink, messages: readonly ChatMessage[]): number {
  return markerPosition(messages, link.afterTurns);
}
const WINDOW_STEP = 40;

function textOffsets(entry: TranscriptEntry) {
  return entry.kind === "speech" || entry.kind === "recognition" ? entry.textOffsets : undefined;
}

// Restoring the host's ranges can split a whole typed reply into progress
// and answer rows. The original key then belongs to progress, not the text.
type ReadingSource =
  | string
  | { messageId: string; start: number; offset: number | null; length?: number };

function arrivalRow(el: HTMLElement, entry: TranscriptEntry) {
  return el.querySelector<HTMLElement>(`[data-arrival-key="${CSS.escape(entry.key)}"]`);
}

// Count from the first mounted part of the answer in both directions. A
// page can split the text around speech or rejoin it when a range is evicted.
function answerRows(el: HTMLElement, entries: TranscriptEntry[], messageId: string, from = 0) {
  const rows: HTMLElement[] = [];
  let start = 0;
  for (const entry of entries) {
    if (
      entry.kind !== "message" ||
      entry.message.id !== messageId ||
      (entry.section !== "whole" && entry.section !== "answer") ||
      (entry.end ?? Infinity) <= from
    )
      continue;
    const row = arrivalRow(el, entry);
    if (!row) continue;
    if (!rows.length) start = entry.start ?? 0;
    rows.push(row);
  }
  const bodies = rows.flatMap((row) => [
    ...row.querySelectorAll<HTMLElement>(".chat-message-body"),
  ]);
  return { bodies, start, last: rows.at(-1) };
}

function* textNodes(body: HTMLElement) {
  const markdown = body.classList.contains("chat-message-body");
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent;
    if (text && (!markdown || text.trim())) yield { node, text };
  }
}

function answerLength(bodies: HTMLElement[]) {
  let length = 0;
  for (const body of bodies) for (const { text } of textNodes(body)) length += text.length;
  return length;
}

// A remounted answer can be offscreen before the scroll is restored. Keep
// the same containment while measuring it and give the browser its actual
// height in place of the 6rem fallback when it resumes skipping the body.
function measureAnswer(bodies: HTMLElement[]) {
  for (const body of bodies) {
    body.style.contain = "layout style paint";
    body.style.contentVisibility = "visible";
  }
  const heights = bodies.map((body) => body.getBoundingClientRect().height);
  bodies.forEach((body, index) => {
    body.style.containIntrinsicBlockSize = `auto ${heights[index]}px`;
  });
  requestAnimationFrame(() => {
    for (const body of bodies) {
      body.style.removeProperty("content-visibility");
      body.style.removeProperty("contain");
    }
  });
}

// Use the visible line, even when adding words rewraps the start of the row.
function textPoint(bodies: HTMLElement[], target: { top: number } | { offset: number }) {
  const range = document.createRange();
  let offset = 0;
  for (const body of bodies) {
    for (const { node, text } of textNodes(body)) {
      const start = offset;
      offset += text.length;
      let at = 0;
      if ("top" in target) {
        range.selectNodeContents(node);
        if (range.getBoundingClientRect().bottom <= target.top) continue;
        // A single paragraph may span many screens. Find its first visible line.
        let end = text.length - 1;
        while (at < end) {
          const mid = Math.floor((at + end) / 2);
          range.setStart(node, mid);
          range.setEnd(node, mid + 1);
          if (range.getBoundingClientRect().bottom <= target.top) at = mid + 1;
          else end = mid;
        }
      } else {
        if (offset <= target.offset) continue;
        at = target.offset - start;
      }
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      return { offset: start + at, y: range.getBoundingClientRect().top };
    }
  }
}

function containsSource(entry: TranscriptEntry, source: ReadingSource) {
  if (typeof source === "string") return entry.key === source || textOffsets(entry)?.has(source);
  return (
    entry.kind === "message" &&
    entry.message.id === source.messageId &&
    (entry.section === "whole" || entry.section === "answer") &&
    (entry.start ?? 0) <= source.start &&
    source.start < (entry.end ?? Infinity)
  );
}

// A page can prepend words and evict the end of the same turn. Measure the
// surviving fragment directly. Generated text shares one text node, while
// recognition renders one child per visible fragment.
function spokenText(row: HTMLElement) {
  return row.querySelector<HTMLElement>("[data-generated-text], [data-recognized-text]");
}

// A restored typed answer can split a spoken row between any two fragments.
// Measure the line relative to the fragment containing it in both layouts.
function* spokenStarts(entry: TranscriptEntry, body: HTMLElement) {
  let offset = 0;
  for (const [source, start] of textOffsets(entry) ?? []) {
    if (entry.kind === "speech") offset = start;
    else if (start > 0) offset += body.childNodes[start - 1]?.textContent?.length ?? 0;
    yield { source, offset };
  }
}

function readingPosition(
  row: HTMLElement,
  entry: TranscriptEntry,
  source: string,
  character: number,
) {
  // The progress header keeps this key when the answer joins or leaves it.
  if (entry.kind === "message") return row.getBoundingClientRect().top;
  const body = spokenText(row);
  if (body) {
    let offset = character;
    for (const fragment of spokenStarts(entry, body)) {
      if (fragment.source !== source) continue;
      offset += fragment.offset;
      break;
    }
    const point = textPoint([body], { offset });
    if (point) return point.y;
  }
  return row.getBoundingClientRect().bottom;
}

function readingAnchor(el: HTMLElement, entries: TranscriptEntry[], dialogueKey: string) {
  const top = el.getBoundingClientRect().top;
  for (const row of el.querySelectorAll<HTMLElement>("[data-arrival-key]")) {
    const bottom = row.getBoundingClientRect().bottom;
    if (bottom <= top) continue;
    const entry = entries.find((e) => e.key === row.dataset.arrivalKey);
    if (!entry) continue;
    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      (entry.section === "whole" || entry.section === "answer") &&
      // When the reader is still in the progress above an answer, the
      // first line of that answer may move far away from what they see.
      (entry.section === "answer" ||
        entry.message.parts[0]?.kind === "text" ||
        (row.querySelector(".chat-message-body")?.getBoundingClientRect().top ?? Infinity) <= top)
    ) {
      const { bodies, start, last } = answerRows(el, entries, entry.message.id);
      const point = textPoint(bodies, { top });
      // Only padding remains in this segment. Anchor the intervening speech
      // before considering text in a later segment of the same answer.
      if (row !== last && (!point || point.y >= bottom)) continue;
      if (point) {
        // After a revisit the window may begin partway through an answer.
        // Keep the length of the rendered suffix in case its prefix rejoins.
        const length = start > 0 ? answerLength(bodies) : undefined;
        const source = { messageId: entry.message.id, start, offset: point.offset, length };
        return { dialogueKey, source, y: point.y };
      }
      // When just the bottom padding remains, follow the end of the answer.
      // The original row key may become the progress header after a split.
      if (bodies.length) {
        const source: ReadingSource = { messageId: entry.message.id, start, offset: null };
        return { dialogueKey, source, y: bottom };
      }
    }
    const body = spokenText(row);
    const point = body && textPoint([body], { top });
    if (body && !point && body.getBoundingClientRect().bottom <= top) continue;
    let source = entry.key;
    let character = point?.offset ?? 0;
    if (body && point) {
      for (const fragment of spokenStarts(entry, body)) {
        if (fragment.offset > point.offset) break;
        source = fragment.source;
        character = point.offset - fragment.offset;
      }
    }
    return {
      dialogueKey,
      source,
      character,
      y: point?.y ?? readingPosition(row, entry, source, 0),
    };
  }
  return null;
}

/**
 * How long opening a tracked session waits for its replayed history, and
 * for the card it is waiting on, before moving focus with what is drawn.
 */
const OPEN_CARD_WAIT_MS = 5_000;

/** A replayed history is complete once this long passes with no further chunk. */
const REPLAY_QUIET_MS = 150;

/** Tracker states that only `Mark as seen` can clear when the latest turn is not linked (R1). */
const UNPROVABLE: ReadonlySet<TrackerState> = new Set<TrackerState>([
  "done",
  "failed",
  "cancelled",
  "unknown",
  "cant_check",
]);

/**
 * The chat surface: transcript, panels, and the composer.
 *
 * This component holds transcript-scale state only. The draft lives one level
 * down in <Composer>, so a keystroke never reaches the message list — see the
 * note there. Every callback handed to a message is wrapped in useCallback for
 * the same reason: MessageBubble is memoized, and an unstable prop would undo
 * that on the first re-render.
 */
export function ChatPage() {
  const root = useBrainUiRoot();
  const scrollRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const [scrolledUp, setScrolledUp] = useState(false);
  const { send } = useWebSocket();

  const messages = useChatStore((s) => activeChat(s).messages);
  const sessionId = useChatStore((s) => s.activeSessionId);
  const hasVoicePermission = useStore(root.connection.conversation.permissions.state, (s) =>
    s.records.some((r) => r.sessionId === sessionId && !!r.word),
  );
  // The session in view only: a write to another session leaves its array, and this page, alone (#4741).
  const entries = useStore(
    transcriptTimelineFor(root.stores.chat).state,
    (s) => s.sessions.get(sessionId) ?? NO_ENTRIES,
  );
  const dialoguePage = useStore(
    root.connection.conversation.state,
    (s) => s.dialogue?.[sessionId ?? `dialogue:${s.profile?.historyOwnerId ?? ""}`],
  );
  const dialogueKey = sessionId ?? `dialogue:${dialoguePage?.ownerId ?? ""}`;
  const earlierCursor = dialoguePage && earlierDialogueTarget(dialoguePage);
  // Paging past the cache limit drops the newest records. Only then does
  // returning to the latest turn require another read.
  const latestMissing = !!dialoguePage && dialogueTailMissing(dialoguePage);
  const showScrollButton = scrolledUp || latestMissing;
  const dialogueNotice = useStore(root.connection.conversation.state, (s) => s.dialogueNotice);
  // A page of finish markers can have an earlier cursor but no visible rows.
  const hasMessages =
    messages.length > 0 ||
    !!earlierCursor ||
    latestMissing ||
    entries.some((entry) => entry.kind !== "message");

  const clearMessages = useChatStore((s) => s.clearMessages);
  const setActiveSession = useChatStore((s) => s.setActiveSession);

  const sessionPanelOpen = useUIStore((s) => s.sessionPanelOpen);
  const setSessionPanelOpen = useUIStore((s) => s.setSessionPanelOpen);
  const subagentStack = useUIStore((s) => s.subagentStack);
  const popSubagentView = useUIStore((s) => s.popSubagentView);
  const subagentId = subagentStack.at(-1);
  const subagentName = useActivityStore((s) =>
    subagentId ? spanForTool(s, subagentId)?.subagent?.description : undefined,
  );
  const subagentBack = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (subagentId) subagentBack.current?.focus();
  }, [subagentId]);

  const runCommand = useChatCommands();
  // The phone Search disc is drawn only below `tablet:` (480px), where no
  // rail carries Search (D52 §8).
  const phone = !useMediaQuery("(min-width: 480px)");
  // From 1280 Sessions is a pane beside the transcript, not a drawer, and
  // the trackers live in it rather than in pills above the composer (D52 §1,
  // §3, §8). There is no New chat disc: the pane's New conversation is it.
  const wide = useMediaQuery("(min-width: 1280px)");
  // A Sessions drawer opened at this width (rail, ⌘2, the palette, or a
  // window widened past 1280 with it open) is answered by the pane, before
  // anything paints: the drawer closes and focus moves into the pane.
  useLayoutEffect(() => {
    if (wide && sessionPanelOpen) root.stores.ui.getState().focusSessionsPane();
  }, [wide, sessionPanelOpen, root]);
  // The welcome briefing chip's printed reason, the same one the palette and
  // More print: offline first, then a running turn.
  const connected = useConnectionStore((s) => s.wsStatus === "connected");
  const isStreaming = useChatStore((s) => activeChat(s).isStreaming);
  const briefingWhy = !connected ? "needs the host" : isStreaming ? "a turn is running" : undefined;

  // Handoff links (#61): the session list carries them; refresh them when
  // a stored session comes into view, so its card and markers can draw.
  const forward =
    useHandoffStore((s) => (sessionId ? s.forward[sessionId] : undefined)) ?? NO_LINKS;
  // The root's session list indexes them on every answer. It also names the
  // trackers, so a session tracked anew, or a tracked session's work moving
  // on, asks for the list again: #1004's host relabels a session when a turn
  // starts, and saves the label a moment later, so the end of the turn asks
  // once more.
  const trackedTurns = useRootStore("trackers", (s) =>
    Object.values(s.records)
      .map(
        (r) => `${r.sessionId}:${r.turnId ?? ""}:${s.evidence[r.sessionId]?.latest?.state ?? ""}`,
      )
      .sort()
      .join("\n"),
  );
  // So does the end of a turn in the session in view, whose cost, turn
  // count and place in the list the Sessions pane shows at every moment.
  const turnRunning = useChatStore((s) => activeChat(s).isStreaming);
  useEffect(() => {
    if (sessionId || trackedTurns) void root.stores.sessions.getState().refresh();
  }, [sessionId, trackedTurns, turnRunning, root]);

  // After a reload, the transcript goes back to where it was read: once the
  // replayed history holds the anchor, it is brought into the window during
  // render so the scroll-restore effect below finds it in the DOM immediately.
  const pendingScroll = useWorkRestore((s) => s.scroll);
  // A reload can leave a usable tail on screen while the saved row is
  // several pages away. A newer reading choice wins both before that row
  // arrives and during the short layout hold. Programmatic scroll events
  // (including the initial jump to the tail) are not reader input.
  const holdFrame = useRef<number | null>(null);
  const stopHold = useCallback(() => {
    if (holdFrame.current !== null) cancelAnimationFrame(holdFrame.current);
    holdFrame.current = null;
  }, []);
  const cancelRestore = useCallback(() => {
    stopHold();
    const restore = root.localWork?.restore;
    if (restore?.getState().scroll?.sessionId === sessionId) restore.setState({ scroll: null });
  }, [root, sessionId, stopHold]);
  useLayoutEffect(() => stopHold, [sessionId, stopHold]);
  const historyPage = useChatStore((s) => activeChat(s).historyPage);
  const historyStart = historyPage?.startIndex ?? 0;
  const historyLoading = historyPage?.status === "loading";
  // Retry can be visible while the original request can still deliver.
  // Keep the reading position until that request completes or is retired.
  const historyInFlight = historyPage?.liveFrom !== undefined;
  const historySettling = useChatStore((s) => !!sessionId && !!s.historyReplaying[sessionId]);
  const reviewing = useHandoffStore((s) => !!sessionId && s.sheet?.sourceSessionId === sessionId);
  const restoreOrdinal = root.localWork
    ? resolvePendingScrollOrdinal(pendingScroll, sessionId, messages, historyStart)
    : null;
  const loadHistory = useCallback(
    () =>
      !!sessionId &&
      !!historyStart &&
      send({
        type: "session_resume",
        sessionId,
        beforeIndex: historyStart,
        limit: 100,
      }),
    [sessionId, historyStart, send],
  );
  // Restore by absolute ordinal. Turn counts for forward markers and the
  // review's source attachments need the complete prefix.
  // Browser Find sees mounted text only. Expose the full log on explicit
  // request and keep ordinary paging on the bounded rendering window.
  const [findSession, setFindSession] = useState<string | null>(null);
  const earlierHistoryButton = useRef<HTMLButtonElement>(null);
  const findHistoryButton = useRef<HTMLButtonElement>(null);
  const receiptsHistoryButton = useRef<HTMLButtonElement>(null);
  const pendingHistoryFocus = useRef<"earlier" | "find" | "receipts" | null>(null);
  useEffect(() => {
    pendingHistoryFocus.current = null;
  }, [sessionId]);
  const finding = !!sessionId && findSession === sessionId;
  const needEarlier =
    finding ||
    reviewing ||
    forward.length > 0 ||
    (pendingScroll?.sessionId === sessionId && restoreOrdinal === null);
  useEffect(() => {
    if (connected && needEarlier && historyPage && !historySettling && !historyPage.status)
      loadHistory();
  }, [connected, needEarlier, historyPage, historySettling, loadHistory]);
  // Only the tail of a long transcript is rendered; the rest is one tap away.
  const [visibleCount, setVisibleCount] = useState(WINDOW_SIZE);
  const [earlierRead, setEarlierRead] = useState<{
    cursor: string | true | number;
    firstKey?: ReadingSource;
  } | null>(null);
  const dialogueReads = dialogueReadsFor(root.connection.conversation.state);
  const pendingPage = useStore(dialogueReads, (reads) => earlierDialogueRead(reads, dialogueKey));
  const loadingEarlier = !!pendingPage && (!pendingPage.automatic || !!pendingPage.queuedCursor);
  // At most one canonical row is retained in addition to the ordinary window
  // while its details/legend is read, including the return-focus stop.
  const [readingKey, setReadingKey] = useState<string | null>(null);
  // Switching sessions starts a fresh window. Adjusted during render rather
  // than in an effect, so the new session never paints with the old window.
  const [windowedSession, setWindowedSession] = useState(sessionId);
  const sessionChanged = windowedSession !== sessionId;
  let activeVisibleCount = sessionChanged ? WINDOW_SIZE : visibleCount;
  const activeReadingKey = sessionChanged ? null : readingKey;
  if (sessionChanged) {
    setWindowedSession(sessionId);
    setVisibleCount(WINDOW_SIZE);
    setReadingKey(null);
    setEarlierRead(null);
    setFindSession(null);
  } else if (finding && !historyPage) {
    activeVisibleCount = entries.length;
    setVisibleCount(activeVisibleCount);
    setFindSession(null);
  } else if (earlierRead) {
    const { cursor, firstKey } = earlierRead;
    const backend = typeof cursor === "number";
    const received = cursor !== (backend ? historyStart : earlierCursor);
    // Keep the first row mounted across live arrivals. Once the saved page
    // arrives, reveal up to one step before it, even in a mixed transcript.
    const first = firstKey ? entries.findIndex((entry) => containsSource(entry, firstKey)) : -1;
    // A click can span several pages of position records. A notice before
    // the first message can give it a nonzero index even before any arrive.
    if (!connected || !(backend ? historyInFlight : loadingEarlier)) setEarlierRead(null);
    if (first >= 0) {
      const start = connected && received ? Math.max(0, first - WINDOW_STEP) : first;
      activeVisibleCount = Math.max(received ? WINDOW_SIZE : visibleCount, entries.length - start);
      if (activeVisibleCount !== visibleCount) setVisibleCount(activeVisibleCount);
    }
  }
  const restoreEntryIndex =
    typeof restoreOrdinal === "number"
      ? entries.findIndex(
          (entry) =>
            entry.kind === "message" &&
            entry.index + historyStart === restoreOrdinal &&
            entry.section !== "answer",
        )
      : -1;
  const baseTailStart = Math.max(0, entries.length - activeVisibleCount);
  if (
    restoreEntryIndex >= 0 &&
    restoreEntryIndex < baseTailStart &&
    entries[restoreEntryIndex]!.key !== activeReadingKey
  ) {
    activeVisibleCount = entries.length - restoreEntryIndex;
    setVisibleCount(activeVisibleCount);
  }
  const tailStart = Math.max(0, entries.length - activeVisibleCount);
  const readingIndex =
    activeReadingKey === null ? -1 : entries.findIndex((entry) => entry.key === activeReadingKey);
  const hiddenCount = tailStart - (readingIndex >= 0 && readingIndex < tailStart ? 1 : 0);
  const visibleEntries = useMemo(
    () => entries.filter((entry, index) => index >= tailStart || entry.key === activeReadingKey),
    [entries, tailStart, activeReadingKey],
  );
  const closingEntry = visibleEntries.findLast(
    (entry) =>
      entry.kind === "message" &&
      entry.section !== "tool-start" &&
      entry.message === messages.at(-1),
  );
  const beginReading = useCallback(
    (opener: HTMLElement) => {
      cancelRestore();
      autoScrollRef.current = false;
      setReadingKey(opener.closest<HTMLElement>("[data-arrival-key]")?.dataset.arrivalKey ?? null);
    },
    [cancelRestore],
  );
  const readingFallback = useCallback(() => columnRef.current, []);
  useEffect(() => {
    if (!activeReadingKey) return;
    const doc = columnRef.current?.ownerDocument;
    if (!doc) return;
    const release = (event: FocusEvent) => {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        target === doc.body ||
        target.closest("[data-transcript-details]")
      )
        return;
      if (
        target.closest<HTMLElement>("[data-arrival-key]")?.dataset.arrivalKey !== activeReadingKey
      )
        setReadingKey(null);
    };
    doc.addEventListener("focusin", release);
    return () => doc.removeEventListener("focusin", release);
  }, [activeReadingKey]);
  const requestTargetRef = useRef<string | null>(null);
  const [requestSeq, setRequestSeq] = useState(0);
  // Stable across renders (#4752): a task row hands it to a memoized
  // bubble, and it reads the entries as they are when it is called.
  const entriesRef = useRef(entries);
  useLayoutEffect(() => {
    entriesRef.current = entries;
  }, [entries]);
  const revealRequest = useCallback(
    (key: string) => {
      const current = entriesRef.current;
      const at = current.findIndex((e) => e.key === key);
      if (at < 0) return;
      cancelRestore();
      requestTargetRef.current = key;
      setVisibleCount((n) => Math.max(n, current.length - at));
      setRequestSeq((n) => n + 1);
    },
    [cancelRestore],
  );
  // Whether each recognition row is the first of its activation, once per entries (#4752).
  const recognitionIntroductions = useMemo(() => {
    const seen = new Set<unknown>();
    const introductions = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== "recognition") continue;
      if (!seen.has(entry.fragments[0]!.activation)) introductions.add(entry.key);
      for (const fragment of entry.fragments) seen.add(fragment.activation);
    }
    return introductions;
  }, [entries]);
  useLayoutEffect(() => {
    const target = requestTargetRef.current;
    if (!target) return;
    const node = [
      ...(columnRef.current?.querySelectorAll<HTMLElement>("[data-arrival-key]") ?? []),
    ].find((n) => n.dataset.arrivalKey === target);
    if (!node) return;
    autoScrollRef.current = false;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "start", behavior: "instant" });
    requestTargetRef.current = null;
  }, [requestSeq, activeVisibleCount]);

  // The chat policy panel (D59): one controller for the disc, the panel and
  // every step mark, and the profile facts the composer's one
  // `useSessionProfile` publishes for the panel's This chat slot.
  const policy = useChatPolicyController();
  const [profileSlot, setProfileSlot] = useState<ChatProfileSlot | null>(null);
  const profileContext = useMemo(
    () => ({ value: profileSlot, publish: setProfileSlot }),
    [profileSlot],
  );
  // Show in chat: open the message window as far as the input's turn, then
  // focus the step's mark, or the turn when no step under it is drawn.
  const turnEntry = useCallback(
    (turnId: string) =>
      entriesRef.current.findIndex(
        (e) => e.kind === "message" && (e.message.turnId ?? e.message.streamTurnId) === turnId,
      ),
    [],
  );
  // One set per entries array, so drawing the panel never scans the transcript per row.
  const shownTurns = useMemo(
    () =>
      new Set(
        entries.flatMap((e) =>
          e.kind === "message"
            ? [e.message.turnId ?? e.message.streamTurnId].filter((t): t is string => !!t)
            : [],
        ),
      ),
    [entries],
  );
  const canShowTurn = useCallback((turnId: string) => shownTurns.has(turnId), [shownTurns]);
  const [inputTarget, setInputTarget] = useState<{
    key: string;
    occurrenceId: string;
    step?: ToolCall;
    loaded?: boolean;
  } | null>(null);
  const revealInput = useCallback(
    (turnId: string, occurrenceId: string, step?: ToolCall) => {
      const current = entriesRef.current;
      const at = turnEntry(turnId);
      if (at < 0) return;
      cancelRestore();
      setVisibleCount((n) => Math.max(n, current.length - at));
      setInputTarget({ key: current[at]!.key, occurrenceId, step });
    },
    [turnEntry, cancelRestore],
  );
  useLayoutEffect(() => {
    if (!inputTarget) return;
    const column = columnRef.current;
    // A summary shares its occurrences with the steps. Wait for the
    // expanded step's lazy chunk before falling back to the turn.
    const mark = [
      ...(column?.querySelectorAll<HTMLElement>("[data-tool-call] [data-safety-indicator]") ?? []),
    ]
      .find(
        (n) =>
          n.dataset.occurrences?.split(" ").includes(inputTarget.occurrenceId) &&
          n.getClientRects().length > 0,
      )
      ?.querySelector<HTMLElement>("button");
    if (!mark && inputTarget.step && !inputTarget.loaded) {
      void preloadToolCallEntry().then(() =>
        setInputTarget((current) =>
          current === inputTarget ? { ...current, loaded: true } : current,
        ),
      );
      return;
    }
    const node =
      mark ??
      [...(column?.querySelectorAll<HTMLElement>("[data-arrival-key]") ?? [])].find(
        (n) => n.dataset.arrivalKey === inputTarget.key,
      );
    if (!node) return;
    autoScrollRef.current = false;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "center", behavior: "instant" });
    setInputTarget(null);
  }, [inputTarget, visibleCount]);

  // Reveal the loaded transcript first. A saved page can add more than one
  // window of rows, or merge fragments into existing rows. Keep the first
  // visible row in place even if the cache drops records at the other end.
  const scrollAnchorRef = useRef<ReturnType<typeof readingAnchor> | { latest: string }>(null);
  // Keep the original subpixel target across automatic pages. A scroll
  // event for our own rounded scrollTop must not replace it with a new one.
  const placement = useRef<{
    anchor: NonNullable<ReturnType<typeof readingAnchor>>;
    page: typeof dialoguePage;
    top: number;
  } | null>(null);
  const trackScroll = useCallback((el: HTMLElement) => {
    // A restored line can land near the bottom after eviction. Only apply
    // the usual snap distance when the reader scrolls away from that line.
    if (placement.current?.top !== el.scrollTop) placement.current = null;
    const atBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight < (placement.current ? 1 : 20);
    autoScrollRef.current = atBottom;
    setScrolledUp(!atBottom);
  }, []);
  const showEarlier = () => {
    const el = scrollRef.current;
    if (!el || (loadingEarlier && !pendingPage.retryable && hiddenCount === 0)) return;
    cancelRestore();
    const anchor = readingAnchor(el, entries, dialogueKey);
    if (hiddenCount === 0 && historyStart) {
      if (!loadHistory()) return;
      setEarlierRead({ cursor: historyStart, firstKey: anchor?.source });
    } else if (hiddenCount === 0 && earlierCursor) {
      root.connection.conversation.loadDialogue(dialogueKey, true);
      if (!earlierDialogueRead(dialogueReads.getState(), dialogueKey)) return;
      setEarlierRead({ cursor: earlierCursor, firstKey: anchor?.source });
    } else {
      setVisibleCount((n) => n + WINDOW_STEP);
    }
    scrollAnchorRef.current = anchor;
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = scrollAnchorRef.current;
    if (placement.current?.page !== dialoguePage) placement.current = null;
    if (!anchor) {
      // Automatic pages can prepend words to the same visible reply.
      if (el && (historyInFlight || pendingPage) && scrolledUp) {
        const last = placement.current;
        scrollAnchorRef.current =
          last && last.anchor.dialogueKey === dialogueKey && last.top === el.scrollTop
            ? last.anchor
            : readingAnchor(el, entries, dialogueKey);
      }
      return;
    }
    if ("latest" in anchor && pendingPage) return;
    scrollAnchorRef.current = null;
    if ("latest" in anchor) {
      // Only one read per chat can run. Honour a jump made while paging back.
      if (anchor.latest === dialogueKey && latestMissing)
        root.connection.conversation.loadDialogue(dialogueKey);
    } else if (el && anchor.dialogueKey === dialogueKey) {
      const { source } = anchor;
      const index = entries.findIndex((e) => containsSource(e, source));
      if (index < 0) return;
      // The reader may have scrolled into a reply that lost its saved
      // position and moved before the new window. Mount it before measuring.
      if (index < tailStart && index !== readingIndex) {
        scrollAnchorRef.current = anchor;
        setVisibleCount(entries.length - index);
        return;
      }
      if (typeof source === "string") {
        const entry = entries[index]!;
        const row = arrivalRow(el, entry);
        if (!row) return;
        el.scrollTop += readingPosition(row, entry, source, anchor.character ?? 0) - anchor.y;
      } else {
        const { bodies, start, last } = answerRows(el, entries, source.messageId, source.start);
        measureAnswer(bodies);
        const added =
          start < source.start && source.length !== undefined
            ? Math.max(0, answerLength(bodies) - source.length)
            : 0;
        const y =
          source.offset === null
            ? last?.getBoundingClientRect().bottom
            : textPoint(bodies, { offset: source.offset + added })?.y;
        if (y !== undefined) el.scrollTop += y - anchor.y;
      }
      placement.current = { anchor, page: dialoguePage, top: el.scrollTop };
      trackScroll(el);
      // Once the reader returns to the bottom, anchoring the next delta
      // would switch following off again. Keep an explicit anchor if the
      // chat still fits and the reader cannot scroll to the bottom yet.
      if (
        (historyInFlight || pendingPage) &&
        (!autoScrollRef.current || el.scrollHeight === el.clientHeight)
      )
        scrollAnchorRef.current = anchor;
    }
  }, [
    dialogueKey,
    dialoguePage,
    entries,
    latestMissing,
    historyInFlight,
    // Loading, progress and Retry can change the height above the first row.
    historyPage,
    pendingPage,
    readingIndex,
    root,
    scrolledUp,
    tailStart,
    trackScroll,
  ]);

  // Last assistant message index per turn id, avoiding an O(N²) forward scan per row.
  const lastAssistantByTurn = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role !== "assistant") continue;
      const tid = m.turnId ?? m.streamTurnId;
      if (tid) map.set(tid, i);
    }
    return map;
  }, [messages]);

  // Auto-scroll on new content when tailing is active.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && autoScrollRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries]);

  // Content that grows after it is committed (markdown that renders once
  // its parser has loaded, an image that has decoded) keeps a tailing
  // transcript at its latest turn too. Opening a tracked session relies on
  // it: the replayed history reaches its height a moment after the frame.
  const columnRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const column = columnRef.current;
    if (!column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (el && autoScrollRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, [hasMessages]);

  // Tray growth removes space from the bottom, never from the reading
  // target. Keep the previous scroll position if native anchoring moves it
  // during that resize; ordinary user scrolling still sets the new anchor.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const trayHeight = () =>
      el.parentElement?.parentElement
        ?.querySelector("[data-recordings-tray]")
        ?.getBoundingClientRect().height ?? 0;
    let tray = trayHeight();
    let height = el.clientHeight;
    let top = el.scrollTop;
    const remember = () => {
      if (el.clientHeight === height) top = el.scrollTop;
    };
    const observer = new ResizeObserver(() => {
      const nextHeight = el.clientHeight;
      const nextTray = trayHeight();
      if (nextHeight < height && nextTray > tray) el.scrollTop = top;
      tray = nextTray;
      height = nextHeight;
      top = el.scrollTop;
    });
    el.addEventListener("scroll", remember, { passive: true });
    observer.observe(el);
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", remember);
    };
  }, [hasMessages]);

  // Probe the device inventory once on mount so the FIRST message already
  // carries the camera/microphone facts (enumerateDevices is async).
  useEffect(() => {
    void primeClientEnvironment();
  }, []);

  // A selected session whose history has not arrived is not a new chat (#1328).
  const restoring = useChatStore((s) => restorationOf(s) !== null);
  // The row each turn's network line goes on, and whether a turn without one may
  // still get it: from history not read yet, or as the running turn's first answer.
  const networkRows = useMemo(() => networkTurnRows(entries), [entries]);
  const networkTurnAt = useMemo(
    () => new Map([...networkRows].map(([turn, row]) => [row, turn])),
    [networkRows],
  );
  const lastMessage = messages.at(-1);
  // Resume replays receipts for the whole chat. Until the prefix arrives
  // a missing turn is not proof that its receipt has no transcript row.
  const historyPending = restoring || !!earlierCursor || !!historyPage || historySettling;
  const earlierReceipts = useChatStore((s) => {
    if (!historyPage) return false;
    const chat = activeChat(s);
    return !!(
      chat.googleReadAnswers?.some((a) => !networkRows.has(a.turnId)) ||
      chat.calendarReceipts?.some((a) => !networkRows.has(a.turnId)) ||
      unplacedNetworkTurns(chat.networkTurns, networkRows, false).some(Boolean)
    );
  });
  const earlierHistoryDisabled =
    hiddenCount === 0 && !!historyPage && (historyLoading || historySettling || !connected);
  const findHistoryDisabled = !connected || historyLoading || historySettling;
  const receiptsHistoryDisabled = !connected || historyLoading || historySettling;
  useEffect(() => {
    const key = pendingHistoryFocus.current;
    if (!key) return;
    const button =
      key === "earlier"
        ? earlierHistoryButton.current
        : key === "find"
          ? findHistoryButton.current
          : receiptsHistoryButton.current;
    if (!button) {
      pendingHistoryFocus.current = null;
      return;
    }
    if (button.disabled) return;
    pendingHistoryFocus.current = null;
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) {
      button.focus({ preventScroll: true });
    }
  }, [
    sessionId,
    earlierHistoryDisabled,
    findHistoryDisabled,
    receiptsHistoryDisabled,
    hiddenCount,
    historyStart,
    earlierCursor,
    historyPage,
    earlierReceipts,
  ]);
  const rowsPending =
    historyPending ||
    (isStreaming &&
      !(
        lastMessage?.role === "assistant" &&
        (lastMessage.turnId ?? lastMessage.streamTurnId) !== undefined
      ));
  // The rows drawn before this commit. A line inside a new row moves nothing the reader had.
  const drawnRows = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    drawnRows.current = new Set(visibleEntries.map((entry) => entry.key));
  }, [visibleEntries]);
  const networkTurnScroll = useMemo<NetworkTurnScroll>(
    () => ({
      appeared(line) {
        const el = scrollRef.current;
        const row = line.closest<HTMLElement>("[data-arrival-key]")?.dataset.arrivalKey;
        if (!el || autoScrollRef.current || !row || !drawnRows.current.has(row)) return;
        // Not every browser has scroll anchoring. Where it exists it would add the height again.
        el.style.overflowAnchor = "none";
        const { top, height } = line.getBoundingClientRect();
        if (top < el.getBoundingClientRect().top) el.scrollTop += height;
        requestAnimationFrame(() => {
          el.style.overflowAnchor = "";
        });
      },
      // A line opened at the bottom is no longer at the bottom, so nothing follows new text.
      toggled() {
        if (scrollRef.current) trackScroll(scrollRef.current);
      },
    }),
    [trackScroll],
  );

  const localWork = root.localWork;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleScroll = () => {
      trackScroll(el);
      // Preserve movement during the read as well as the eventual prepend.
      const anchor = scrollAnchorRef.current;
      if (anchor && "source" in anchor) {
        const last = placement.current;
        if (autoScrollRef.current) scrollAnchorRef.current = null;
        else if (last?.anchor !== anchor || last.top !== el.scrollTop)
          scrollAnchorRef.current = readingAnchor(el, entriesRef.current, anchor.dialogueKey);
      } else if (!autoScrollRef.current) scrollAnchorRef.current = null;
      // Where the reader is goes into the work context kept on this device (#1014).
      localWork?.changed();
    };

    el.addEventListener("scroll", handleScroll, { passive: true });
    return () => el.removeEventListener("scroll", handleScroll);
  }, [hasMessages, localWork, trackScroll]);

  // The transcript's place in each snapshot of the work context (#1014): the
  // first message in view, by its place in the transcript, and how far its
  // top sits from the transcript's top.
  const messagesRef = useRef(messages);
  useLayoutEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  useEffect(
    () =>
      root.localWork?.register(() => {
        const el = scrollRef.current;
        if (!el) return { scroll: null };
        const top = el.getBoundingClientRect().top;
        for (const node of el.querySelectorAll<HTMLElement>("[data-transcript-anchor]")) {
          const box = node.getBoundingClientRect();
          if (box.bottom <= top) continue;
          const anchor = node.dataset.transcriptAnchor!;
          const message = messagesRef.current[Number(anchor) - historyStart];
          return {
            scroll: {
              anchor,
              offset: box.top - top,
              ...(message ? { fingerprint: messageFingerprint(message) } : {}),
            },
          };
        }
        return { scroll: null };
      }),
    [root, historyStart],
  );

  // After a reload, the transcript goes back to where it was read: once the
  // replayed history holds the anchor, it is brought into the window and
  // scrolled to its offset. The entrance motion and late layout move it for
  // a moment, so the offset is held for a short while, until the reader
  // scrolls.
  useEffect(() => {
    const work = root.localWork;
    const el = scrollRef.current;
    if (!work || !el || !pendingScroll || pendingScroll.sessionId !== sessionId) return;
    // An input event may already have cancelled this render's target.
    if (work.restore.getState().scroll !== pendingScroll) return;
    if (restoreOrdinal === "invalid") {
      work.restore.setState({ scroll: null });
      return;
    }
    if (restoreOrdinal === null) return;
    const ordinal = restoreOrdinal;
    if (
      restoreEntryIndex >= 0 &&
      restoreEntryIndex < tailStart &&
      entries[restoreEntryIndex]!.key !== activeReadingKey
    ) {
      return;
    }
    work.restore.setState({ scroll: null });
    autoScrollRef.current = false;
    const offset = pendingScroll.offset;
    const until = performance.now() + RESTORE_HOLD_MS;
    stopHold();
    const hold = () => {
      const target = el.querySelector<HTMLElement>(`[data-transcript-anchor="${ordinal}"]`);
      if (target) {
        const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
        if (Math.abs(delta) >= 0.5) el.scrollTop += delta;
      }
      holdFrame.current = performance.now() < until ? requestAnimationFrame(hold) : null;
    };
    holdFrame.current = requestAnimationFrame(hold);
  }, [
    root,
    stopHold,
    pendingScroll,
    sessionId,
    restoreOrdinal,
    restoreEntryIndex,
    tailStart,
    activeReadingKey,
    entries,
  ]);

  // A tracker for this session clears only once its latest turn is
  // actually on screen (D52 §4); selecting the session is not enough.
  useTrackerSeen(scrollRef, showScrollButton);

  // D52 R1: this session's tracker has a latest turn the replayed history
  // does not link (no message carries its host turn id), or the host cannot
  // say which turn is latest, so no observation can prove it seen. Only once
  // something has answered for it, and with nothing still in flight.
  const tracked = useWorkingSessions();
  const view = sessionId ? tracked.views.get(sessionId) : undefined;
  // Once its history has been replayed: an empty one is offered it too.
  const replayed = useChatStore((s) => (sessionId ? (s.historyLoads[sessionId] ?? 0) > 0 : false));
  const unlinked =
    !!view &&
    view.settled &&
    !view.cleared &&
    !isStreaming &&
    (replayed || messages.length > 0) &&
    UNPROVABLE.has(view.state) &&
    (view.turnId === null || messages.at(-1)?.turnId !== view.turnId);
  const markSeen = () => {
    if (!sessionId) return;
    root.stores.trackers.getState().acknowledge(sessionId);
    // The row goes with the tracker: focus goes where a press of Chat sends it.
    focusLatest(false);
  };

  const handleToolApproval = useCallback(
    (drawn: ToolCall, approved: boolean, always?: boolean, google?: GoogleReadChoice | boolean) => {
      return replyToToolApproval(root, sessionId, send, drawn, approved, always, google);
    },
    [send, sessionId, root],
  );

  /** The ask exchange in view with this request id: it holds the turn its request frame named. */
  const askExchange = useCallback(
    (requestId: string) => {
      const chat = root.stores.chat.getState();
      const buffer = sessionId === null ? chat.draft : chat.buffers[sessionId];
      return buffer && currentAsk(buffer, requestId);
    },
    [sessionId, root],
  );

  /**
   * Every ask answer goes to the answer queue (#910), never straight to the
   * socket: it is saved on this device first, and the card says "answered"
   * only when the host's receipt does. The binding is the exchange's own:
   * this session, and the turn its request frame named.
   */
  const submitAnswer = useCallback(
    (requestId: string, payload: AnswerPayload) => {
      const exchange = askExchange(requestId);
      void root.answers.submit({
        requestId,
        sessionId,
        ...(exchange?.turnId ? { turnId: exchange.turnId } : {}),
        payload,
      });
    },
    [askExchange, sessionId, root],
  );

  const handleAskUserSubmit = useCallback(
    (
      requestId: string,
      answers: Record<string, string>,
      annotations?: Record<string, AskUserAnnotation>,
    ) =>
      submitAnswer(requestId, {
        kind: "ask_user",
        answers,
        ...(annotations ? { annotations } : {}),
      }),
    [submitAnswer],
  );

  const handleAskUserListSubmit = useCallback(
    (requestId: string, answers: Record<string, string>, notes?: Record<string, string>) =>
      submitAnswer(requestId, { kind: "ask_user_list", answers, ...(notes ? { notes } : {}) }),
    [submitAnswer],
  );

  const handleAskUserRankSubmit = useCallback(
    (requestId: string, order: string[], unchanged: boolean) =>
      submitAnswer(requestId, { kind: "ask_user_rank", order, unchanged }),
    [submitAnswer],
  );

  const handleAskUserFormSubmit = useCallback(
    (requestId: string, answers: AskUserFormAnswers, visibleNodes: string[]) =>
      submitAnswer(requestId, { kind: "ask_user_form", answers, visibleNodes }),
    [submitAnswer],
  );

  /**
   * Dismiss names the turn the ask's request frame named, as an answer does.
   * The card closes only once the cancel went out: a cancel that was not
   * sent leaves the host's question waiting, so the card waits with it.
   */
  const handleAskUserCancel = useCallback(
    (requestId: string) => {
      const turnId = askExchange(requestId)?.turnId;
      const sent = send({
        type: "ask_user_cancel",
        requestId,
        reason: ASK_DISMISS_REASON,
        ...(turnId ? { turnId } : {}),
      });
      if (!sent) return;
      root.stores.chat.getState().cancelAskUser(sessionId, requestId);
      root.answers.dismissed(requestId);
    },
    [askExchange, send, sessionId, root],
  );

  /** A dismissed question asked again (seventh drop, ruling 7). */
  const handleAskUserReask = useCallback(
    (text: string) => sendReask(root.stores, sessionId, text, send),
    [send, sessionId, root],
  );

  const handleSessionResume = useCallback(
    (resumeSessionId: string) => {
      clearMessages();
      setActiveSession(resumeSessionId);
      send({ type: "session_resume", sessionId: resumeSessionId });
    },
    [send, clearMessages, setActiveSession],
  );

  const scrollToBottom = useCallback(() => {
    cancelRestore();
    // The request can outlive a visit to this chat.
    scrollAnchorRef.current = pendingPage ? { latest: dialogueKey } : null;
    if (latestMissing && (!pendingPage || pendingPage.retryable))
      root.connection.conversation.loadDialogue(dialogueKey);
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      autoScrollRef.current = true;
      setScrolledUp(false);
    }
  }, [root, dialogueKey, latestMissing, pendingPage, cancelRestore]);

  /**
   * Pressing Chat while it is shown (D52 N3, as its addendum amends it for
   * Chat). Its start is the latest turn, so an occupied transcript does what
   * `Scroll to latest` does, with the same window; the empty chat's welcome
   * goes to its top. Focus goes to a waiting approval or question's first
   * control, then the latest turn's failure's primary action, then the
   * composer with the caret at the end. On a phone the composer is skipped
   * and focus stays on the Chat tab, so the soft keyboard does not open.
   */
  const areaRef = useRef<HTMLDivElement>(null);
  const welcomeRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  /**
   * Focus for the latest turn, shared by a press of Chat (N3) and opening a
   * tracked session (D52 §4): a waiting approval or question's first
   * control, then the latest turn's failure's primary action, then, from
   * 480 up, the composer with the caret at the end. On a phone nothing
   * else takes focus, so the soft keyboard does not open. Never out of an
   * open modal. Returns whether something took focus.
   */
  const focusLatest = (keyboard: boolean): boolean => {
    const area = areaRef.current;
    const waiting = area?.querySelector<HTMLElement>("[data-approval-card], [data-ask-waiting]");
    const latest = root.stores.chat.getState();
    const failed = activeChat(latest).messages.at(-1)?.failure
      ? [...(area?.querySelectorAll<HTMLElement>("[data-turn-failure]") ?? [])].at(-1)
      : undefined;
    if (
      focusFirst(
        [
          (
            waiting?.querySelector<HTMLElement>("[data-kit-approval-actions]") ?? waiting
          )?.querySelector<HTMLElement>(FIRST_CONTROL),
          failed?.querySelector("[data-kit-turn-error-actions]")?.firstElementChild as
            | HTMLElement
            | null
            | undefined,
        ],
        keyboard,
      )
    )
      return true;
    if (phone || openModal()) return false;
    return composerRef.current?.focusEnd() ?? false;
  };
  useDestinationPress("chat", ({ keyboard }) => {
    if (scrollRef.current) scrollToBottom();
    else {
      cancelRestore();
      welcomeRef.current?.scrollTo({ top: 0, behavior: "instant" });
    }
    if (focusLatest(keyboard) || phone || openModal()) return;
    if (!hasMessages)
      focusFirst([welcomeRef.current?.querySelector<HTMLElement>('[role="heading"]')], keyboard);
  });

  /**
   * Opening a tracked session (D52 §4), from a pill, the Working sheet or a
   * Working row: the session is reattached by the same `session_resume` a
   * session row sends, which starts no turn, and once its history has been
   * replayed the transcript goes to its latest turn and focus moves as
   * `focusLatest` rules. A tracker that waits on the reader also waits for
   * its card, which the host re-delivers after the history, for a few
   * seconds at most. Opening the session already in view replays nothing.
   *
   * Opening clears nothing: the seen observer does, once the latest turn is
   * on screen (`useTrackerSeen`).
   */
  const opening = useRef<{
    sessionId: string;
    loads: number;
    card: boolean;
    until: number;
    seen: number;
    seenAt: number;
  } | null>(null);
  const openingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, setOpeningTick] = useState(0);
  const openTracker = useCallback(
    (id: string) => {
      const chat = root.stores.chat.getState();
      const evidence = root.stores.trackers.getState().evidence[id];
      const resume = chat.activeSessionId !== id;
      const loads = chat.historyLoads[id] ?? 0;
      opening.current = {
        sessionId: id,
        loads: resume ? loads : -1,
        card: (evidence?.pending.length ?? 0) > 0,
        until: Date.now() + OPEN_CARD_WAIT_MS,
        seen: loads,
        seenAt: Date.now(),
      };
      root.stores.ui.getState().setActiveView("chat");
      if (resume) handleSessionResume(id);
      setOpeningTick((n) => n + 1);
    },
    [root, handleSessionResume],
  );
  useEffect(() => {
    const intent = opening.current;
    if (!intent) return;
    const chat = root.stores.chat.getState();
    const ui = root.stores.ui.getState();
    // The reader went somewhere else first, or opened something over Chat:
    // nothing is owed, and focus is not taken from where they went.
    const covered =
      ui.activeView !== "chat" ||
      ui.sessionPanelOpen ||
      ui.filePanelOpen ||
      ui.settingsPanelOpen ||
      ui.syncPanelOpen ||
      ui.whatsupPanelOpen ||
      ui.searchPanelOpen ||
      ui.addPanelOpen ||
      ui.paletteOpen ||
      ui.subagentStack.length > 0 ||
      // The other surfaces over Chat, as the seen observer lists them.
      root.stores.mask.getState().request !== null ||
      root.stores.markup.getState().request !== null ||
      root.stores.secrets.getState().request !== null ||
      root.stores.handoff.getState().sheet !== null;
    if (chat.activeSessionId !== intent.sessionId || covered) {
      opening.current = null;
      return;
    }
    // A long history arrives in several chunks, back to back: the replay is
    // over once a chunk has come and no other has followed it for a moment.
    const now = Date.now();
    const loads = chat.historyLoads[intent.sessionId] ?? 0;
    if (loads !== intent.seen) {
      intent.seen = loads;
      intent.seenAt = now;
    }
    const replayed =
      intent.loads < 0 || (loads > intent.loads && now - intent.seenAt >= REPLAY_QUIET_MS);
    const card = areaRef.current?.querySelector("[data-approval-card], [data-ask-waiting]");
    const left = intent.until - now;
    if (left > 0 && (!replayed || (intent.card && !card))) {
      if (openingTimer.current) clearTimeout(openingTimer.current);
      openingTimer.current = setTimeout(
        () => setOpeningTick((n) => n + 1),
        Math.min(left, REPLAY_QUIET_MS),
      );
      return;
    }
    opening.current = null;
    if (scrollRef.current) scrollToBottom();
    focusLatest(false);
  });
  useEffect(
    () => () => {
      if (openingTimer.current) clearTimeout(openingTimer.current);
    },
    [],
  );

  // Hoist Google read-answer check once per chat instead of subscribing in every assistant row.
  const hasGoogleReadAnswers = useChatStore(
    (s) =>
      (activeChat(s).googleReadAnswers?.length ?? 0) > 0 ||
      (activeChat(s).calendarReceipts?.length ?? 0) > 0,
  );
  const refusedWrite = useMemo(() => latestRefusedWrite(messages), [messages]);
  // Another turn's question can stand below the reply the host still works on.
  const lastReply = useMemo(() => closingReply(messages), [messages]);
  const closeSessionPanel = useCallback(() => setSessionPanelOpen(false), [setSessionPanelOpen]);
  const focusComposerEnd = useCallback(() => {
    composerRef.current?.focusEnd();
  }, []);

  return (
    <ChatSlotsProvider value={LAZY_CHAT_SLOTS}>
      <ChatPolicyProvider value={policy}>
        <ChatProfileSlotProvider value={profileContext}>
          <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
            {/* Mask editor: modal, mounted here because it answers over the socket
          this page owns. Renders nothing unless the agent has asked. Each
          reply names the request's own turn; the editor closes only when the
          reply went out. */}
            <MaskEditorGate
              onSubmit={(request, maskPng) =>
                send({
                  type: "mask_response",
                  requestId: request.requestId,
                  maskPng,
                  ...(request.turnId ? { turnId: request.turnId } : {}),
                })
              }
              onCancel={(request, message) =>
                send({
                  type: "mask_error",
                  requestId: request.requestId,
                  code: "cancelled",
                  message,
                  ...(request.turnId ? { turnId: request.turnId } : {}),
                })
              }
            />
            {/* Markup editor (#3975): the layer is uploaded, a decline goes over the socket. */}
            <MarkupEditorGate
              onDecline={(request, message) =>
                send({
                  type: "markup_error",
                  requestId: request.requestId,
                  code: "cancelled",
                  message,
                  ...(request.turnId ? { turnId: request.turnId } : {}),
                })
              }
            />

            {/* Secret capture card (#5703): the value is posted to the host, never sent on the socket. */}
            <SecretCaptureGate />

            {/* Subagent drill-in: an overlay stack — chat is the residence, the
          drill-in opens over it and backs out level by level. */}
            {subagentStack.length > 0 && (
              <Overlay
                open={subagentStack.length > 0}
                variant="fullscreen"
                label={subagentName ?? "Subagent"}
                onClose={popSubagentView}
                initialFocus={subagentBack}
              >
                {subagentId && (
                  <LazyChunkBoundary
                    label="subagent-view"
                    message="Couldn’t load subagent details. Retry when back online."
                    onDismiss={popSubagentView}
                  >
                    <LazySubagentView
                      spanId={subagentId}
                      backRef={subagentBack}
                      onApproval={handleToolApproval}
                    />
                  </LazyChunkBoundary>
                )}
              </Overlay>
            )}

            {/* Panels */}
            <MountOnOpen open={sessionPanelOpen && !wide}>
              <SessionDrawer
                open={sessionPanelOpen && !wide}
                returnFocus={!wide}
                onClose={closeSessionPanel}
                onResume={handleSessionResume}
                onOpenTracker={openTracker}
              />
            </MountOnOpen>
            <TrackerAnnouncer />
            <TurnPhaseAnnouncer />
            <NetworkTurnAnnouncer />
            <ChatAuxPanels />

            {/* From 1280 the Sessions pane sits beside the transcript, first in
          DOM order so Tab goes rail → pane → transcript → composer (D52 §8). */}
            <div className="flex flex-1 overflow-hidden">
              {wide && (
                <SessionsPane
                  empty={!hasMessages}
                  onResume={handleSessionResume}
                  onOpenTracker={openTracker}
                />
              )}
              <ChatLifetime>
                {/* Message area. A size container, so the transcript can tell whether
              its reading column clears the New chat disc (below). */}
                <div ref={areaRef} className="@container relative flex-1 overflow-hidden">
                  {/* New chat is the Chat header's primary action (D37): a tab is a
                place and starting a chat is an act, so it is neither a rail row
                nor a bar slot. It only appears once there is a conversation to
                leave. Drawn over the transcript rather than in a row above it, so
                the transcript keeps that height (#93), and first in the area so
                Tab reaches it before the messages.

                The kit's overlay disc (D52 §7): a 32px paint in a 44px button
                that reaches 12px left and 6px up and down, and not right, so it
                never sits over a classic scrollbar. Ink at rest as the primary
                act; hover and keyboard focus open the pill leftward. There is no
                confirmation: every session keeps its own draft (D52 §5).

                Below 480 the phone Search disc sits left of it, muted as the
                secondary act, so Search is one tap from occupied Chat (D52 §2).
                It comes first in DOM and tab order. The row is right-anchored,
                so New chat's pill pushes Search leftward and never covers it.
                The empty chat has its Search chip instead.

                From 1280 neither is drawn: the Sessions pane's New conversation
                is New chat there, and the rail carries Search (D52 §1). */}
                  {hasMessages && !wide && (
                    <DiscRow label="Chat actions" style={DISC_ROW_STYLE}>
                      {phone && (
                        <DiscButton
                          name="Search the brain"
                          icon="search"
                          tone="mute"
                          label="Search"
                          onClick={() => runCommand("search")}
                        />
                      )}
                      <DiscButton
                        name="New chat"
                        icon="compose"
                        tone="ink"
                        label="New chat"
                        onClick={clearMessages}
                      />
                    </DiscRow>
                  )}
                  {/* The chat policy disc (D59): top-left of the transcript at every
                width and in every state, in the right-hand discs' vertical band.
                Its label expands rightward, clear of them. */}
                  <ChatPolicyDisc
                    controller={policy}
                    phone={phone}
                    onNewChat={clearMessages}
                    earlier={
                      historyPage
                        ? {
                            load: loadHistory,
                            status: !connected
                              ? "offline"
                              : historySettling
                                ? "loading"
                                : (historyPage.status ?? "ready"),
                          }
                        : undefined
                    }
                    canShow={canShowTurn}
                    onShow={revealInput}
                    style={POLICY_DISC_STYLE}
                  />
                  {!hasMessages && !hasVoicePermission && restoring ? (
                    <div className="h-full overflow-y-auto pt-14">
                      <div className="px-4 md:px-6">
                        <div {...{ [READING_COLUMN_ATTR]: "" }} className="mx-auto max-w-3xl">
                          <OutgoingSnapshots />
                          <UnconfirmedSendsGate />
                        </div>
                      </div>
                      <RestorationState onNewChat={clearMessages} />
                    </div>
                  ) : !hasMessages && !hasVoicePermission ? (
                    <div ref={welcomeRef} className="h-full overflow-y-auto" data-welcome="">
                      {/* Clears the chat policy disc above it. */}
                      <div className="px-4 pt-14 md:px-6">
                        <DigestCardGate Body={LazyDigestCardBody} />
                      </div>
                      {/* A tracked session whose history came back empty can still be acknowledged. */}
                      {unlinked && <MarkAsSeen onMark={markSeen} />}
                      <div className="px-4 md:px-6">
                        <div {...{ [READING_COLUMN_ATTR]: "" }} className="mx-auto max-w-3xl">
                          {/* A session whose history came back empty still says what it did on the network. */}
                          <UnplacedNetworkTurnsGate
                            rows={networkRows}
                            loading={rowsPending}
                            scroll={networkTurnScroll}
                          />
                          <OutgoingSnapshots />
                          <UnconfirmedSendsGate />
                        </div>
                      </div>
                      <WelcomeState onAction={runCommand} briefingWhy={briefingWhy} />
                    </div>
                  ) : (
                    // The top padding keeps the resting first message's text below the
                    // New chat target (54px down; a message pads its own 16px). From
                    // 888px the column fits between the two 60px insets. Centre it
                    // within the scroller but keep its left edge clear of Chat policy
                    // even when a classic scrollbar takes space on the right.
                    <div
                      ref={scrollRef}
                      onWheelCapture={cancelRestore}
                      onTouchStartCapture={cancelRestore}
                      onPointerDownCapture={cancelRestore}
                      onKeyDownCapture={cancelRestore}
                      className="h-full overflow-y-auto px-4 pt-10 md:px-6 @min-[888px]:px-0 @min-[888px]:pt-0"
                    >
                      {/* Tagged so the client-environment probe reports the width text
                    actually renders into, not the whole window. */}
                      <div
                        ref={columnRef}
                        // When following live text, the resize observer owns the
                        // bottom. Native row adjustments can fire a scroll event
                        // before it sees the new height and stop following.
                        style={{ overflowAnchor: scrolledUp ? undefined : "none" }}
                        tabIndex={-1}
                        {...{ [READING_COLUMN_ATTR]: "" }}
                        // A reveal trigger scrolled to the top edge stops below the
                        // discs' band, not under the chat policy disc at the top-left
                        // (D59). Only these: a margin on every control would move
                        // the destination press's scroll off the latest turn.
                        className="mx-auto max-w-3xl @min-[888px]:ml-[max(60px,(100%_-_var(--container-3xl))/2)] [&_[data-transcript-trigger]]:scroll-mt-14"
                      >
                        {dialogueNotice && (
                          <p role="status" className="py-3 text-sm">
                            {dialogueNotice}
                          </p>
                        )}
                        <NetworkGrantsBar />
                        <GoogleReadGrantsPanel />
                        <GoogleUnknownChangesPanel />
                        {dialoguePage?.coverage === "legacy" && (
                          <p className="py-3 text-sm">Earlier spoken dialogue was not saved.</p>
                        )}
                        {(hiddenCount > 0 || historyStart > 0 || earlierCursor) && (
                          <div className="flex flex-wrap justify-center pt-6 pb-3 @min-[888px]:pt-3">
                            <Button
                              tone="ghost"
                              size="sm"
                              icon="expand"
                              block={false}
                              reach
                              buttonRef={earlierHistoryButton}
                              label={
                                hiddenCount > 0
                                  ? `Show ${Math.min(hiddenCount, WINDOW_STEP)} earlier message${
                                      hiddenCount === 1 ? "" : "s"
                                    } · ${hiddenCount} hidden`
                                  : historyLoading
                                    ? "Loading earlier messages…"
                                    : historyPage?.status === "failed"
                                      ? "Retry earlier messages"
                                      : "Show earlier messages"
                              }
                              disabled={earlierHistoryDisabled}
                              onClick={() => {
                                if (document.activeElement === earlierHistoryButton.current) {
                                  pendingHistoryFocus.current = "earlier";
                                }
                                showEarlier();
                              }}
                            />
                            {historyPage && (
                              <Button
                                tone="ghost"
                                size="sm"
                                block={false}
                                reach
                                buttonRef={findHistoryButton}
                                label={
                                  finding && historyPage.status !== "failed"
                                    ? "Loading all messages…"
                                    : "Show all for Find"
                                }
                                disabled={findHistoryDisabled}
                                onClick={() => {
                                  if (document.activeElement === findHistoryButton.current) {
                                    pendingHistoryFocus.current = "find";
                                  }
                                  cancelRestore();
                                  if (scrollRef.current)
                                    scrollAnchorRef.current = readingAnchor(
                                      scrollRef.current,
                                      entries,
                                      dialogueKey,
                                    );
                                  setFindSession(sessionId);
                                  loadHistory();
                                }}
                              />
                            )}
                            {historyPage?.progress && (
                              <p role="status" className="w-full text-center text-sm">
                                Received {historyPage.progress.received} of{" "}
                                {historyPage.progress.total} messages
                              </p>
                            )}
                          </div>
                        )}
                        <TranscriptReadingScope onRead={beginReading} returnFocus={readingFallback}>
                          {visibleEntries.map((entry) => {
                            if (entry.kind === "history-notice")
                              return (
                                <p key={entry.key} className="py-3 text-sm">
                                  {entry.label}
                                </p>
                              );
                            if (entry.kind === "voice-coverage")
                              return (
                                <div
                                  key={entry.key}
                                  data-arrival-key={entry.key}
                                  tabIndex={-1}
                                  className="py-3"
                                >
                                  <ConversationCoverageNotice
                                    conversationId={entry.conversationId}
                                    coverage={entry.coverage}
                                  />
                                </div>
                              );
                            if (entry.kind === "speech")
                              return (
                                <ConversationOutput
                                  key={entry.key}
                                  arrivalKey={entry.key}
                                  output={entry.output}
                                  restored={entry.restored}
                                  cutOff={entry.cutOff}
                                />
                              );
                            if (entry.kind === "voice-boundary")
                              return entry.label === "Voice ended" ? (
                                <div
                                  key={entry.key}
                                  data-arrival-key={entry.key}
                                  tabIndex={-1}
                                  className="py-3"
                                >
                                  <ConversationEndDividerRow durationMs={entry.durationMs} />
                                </div>
                              ) : (
                                <p
                                  key={entry.key}
                                  data-arrival-key={entry.key}
                                  tabIndex={-1}
                                  className="py-3 text-xs text-muted-foreground"
                                >
                                  {entry.label}
                                </p>
                              );
                            if (entry.kind === "recognition") {
                              return (
                                <div key={entry.key} data-arrival-key={entry.key} tabIndex={-1}>
                                  <ConversationRecognitionRow
                                    fragments={entry.fragments}
                                    introduction={recognitionIntroductions.has(entry.key)}
                                  />
                                </div>
                              );
                            }
                            if (entry.section === "tool-start")
                              return (
                                <p
                                  key={entry.key}
                                  data-arrival-key={entry.key}
                                  className="py-2 text-sm text-muted-foreground"
                                >
                                  Started {entry.message.toolCalls[entry.toolIndex!]!.name}
                                </p>
                              );
                            const primary =
                              entry.section === "whole" || entry.section === "progress";
                            const msg = transcriptMessage(entry);
                            const index = entry.index;
                            const turnId = msg.turnId ?? msg.streamTurnId;
                            return (
                              <div key={entry.key} data-arrival-key={entry.key} tabIndex={-1}>
                                <MessageBubbleView
                                  slots={LAZY_CHAT_SLOTS}
                                  revealStep={
                                    inputTarget?.step && msg.toolCalls.includes(inputTarget.step)
                                      ? inputTarget.step
                                      : undefined
                                  }
                                  refusedWrite={
                                    refusedWrite && msg.toolCalls.includes(refusedWrite)
                                      ? refusedWrite
                                      : undefined
                                  }
                                  message={msg}
                                  skipEntrance={scrolledUp}
                                  {...(msg.source === "voice-context"
                                    ? { taskSessionId: sessionId, onRevealTask: revealRequest }
                                    : {})}
                                  arrival={transcriptRange(entry)}
                                  journalVisible={
                                    primary &&
                                    (!turnId || lastAssistantByTurn.get(turnId) === index)
                                  }
                                  onToolApproval={handleToolApproval}
                                  onAskUserSubmit={handleAskUserSubmit}
                                  onAskUserCancel={handleAskUserCancel}
                                  onAskUserReask={handleAskUserReask}
                                  onAskUserListSubmit={handleAskUserListSubmit}
                                  onAskUserRankSubmit={handleAskUserRankSubmit}
                                  onAskUserFormSubmit={handleAskUserFormSubmit}
                                  latestTurn={
                                    (primary || !!entry.terminal) &&
                                    entry.message === messages[messages.length - 1]
                                  }
                                  // A reply split around spoken turns shows none, as voice does.
                                  phaseRow={
                                    entry.section === "whole" && entry.message === lastReply
                                  }
                                  closing={
                                    entry === closingEntry &&
                                    (entry.section === "whole" || entry.section === "answer")
                                  }
                                  anchor={primary ? String(index + historyStart) : undefined}
                                  sessionId={sessionId}
                                  hasGoogleReadAnswers={hasGoogleReadAnswers}
                                  networkTurnScroll={networkTurnScroll}
                                  networkTurnId={networkTurnAt.get(entry.key)}
                                />
                                {/* Tool and progress projections lack the original answer identity. */}
                                {entry === closingEntry &&
                                  (entry.section === "tool" || entry.section === "progress") && (
                                    <AnswerSuggestions message={entry.message} />
                                  )}
                                {entry.section === "answer" && (
                                  <ConversationTaskContext
                                    message={entry.message}
                                    sessionId={sessionId}
                                    result
                                    onReveal={revealRequest}
                                  />
                                )}
                                {/* Where this conversation was continued elsewhere (#61). */}
                                {!historyStart &&
                                  forward.length > 0 &&
                                  forward
                                    .filter(
                                      (link) =>
                                        primary && markerAfter(link, messages) === index + 1,
                                    )
                                    .map((link) => (
                                      <HandoffMarker
                                        key={link.sessionId}
                                        sessionId={link.sessionId}
                                        backendId={link.backendId}
                                        title={link.title}
                                      />
                                    ))}
                              </div>
                            );
                          })}
                        </TranscriptReadingScope>
                        {hasVoicePermission && (
                          <ConversationPermissionOutcomes sessionId={sessionId} />
                        )}
                        <UnplacedNetworkTurnsGate
                          rows={networkRows}
                          loading={rowsPending}
                          scroll={networkTurnScroll}
                        />
                        {!historyPending && <GoogleReadAnsweredOrphansGate />}
                        {earlierReceipts && (
                          <Button
                            tone="ghost"
                            size="sm"
                            reach
                            buttonRef={receiptsHistoryButton}
                            disabled={receiptsHistoryDisabled}
                            label={
                              historyPage?.status === "failed"
                                ? "Retry loading earlier receipts"
                                : "Show all messages and receipts"
                            }
                            onClick={() => {
                              if (document.activeElement === receiptsHistoryButton.current) {
                                pendingHistoryFocus.current = "receipts";
                              }
                              cancelRestore();
                              setFindSession(sessionId);
                              loadHistory();
                            }}
                          />
                        )}
                        {unlinked && <MarkAsSeen onMark={markSeen} />}
                        {/* Live frames drawn before the history arrived (#1328). */}
                        {restoring && <RestorationState onNewChat={clearMessages} />}
                        {/* A send the host never confirmed, held where it was sent (D52 §5). */}
                        <OutgoingSnapshots />
                        <UnconfirmedSendsGate />
                      </div>
                    </div>
                  )}

                  {/* The paint stays 16px above the area's bottom (D52 §3); its 44px
                box reaches 6px past it on every side. */}
                  {showScrollButton && (
                    <DiscButton
                      name="Scroll to latest"
                      icon="latest"
                      anchor="center"
                      onClick={scrollToBottom}
                      style={SCROLL_BTN_STYLE}
                    />
                  )}
                </div>

                <HandoffSheetGate />
                <ChatComposerRow wide={wide} onOpenTracker={openTracker} />
                <StateRoomNotice onDismissFocus={focusComposerEnd} />
                <ChatApprovalStackGate send={send} />
                <RetirementNotice />
                <Composer send={send} handle={composerRef} onSendIntent={cancelRestore} />
              </ChatLifetime>
            </div>
          </div>
        </ChatProfileSlotProvider>
      </ChatPolicyProvider>
    </ChatSlotsProvider>
  );
}

/**
 * D52 R1: the latest turn of a tracked session that no replay links to the
 * host's turn, so the seen observer can never prove it was seen. The row at
 * the end of the transcript offers `Mark as seen`, which clears the tracker
 * as the reader's acknowledgement, stored as such and never as proof.
 */
function MarkAsSeen({ onMark }: { onMark: () => void }) {
  return (
    <div className="flex justify-center py-3" data-mark-seen="">
      <Button
        label="Mark as seen"
        icon="resolved"
        tone="ghost"
        size="sm"
        block={false}
        onClick={onMark}
      />
    </div>
  );
}

/**
 * The Working group's polite live region (D52 §3): once, when a tracker
 * changes to `needs you`, `failed` or `done` (`Tax folder cleanup needs
 * you.`). Which changes count is the tracker client's announcer
 * (`lib/tracker-announcer.ts`); this draws the words, with the label read
 * from the session list. Mounted with Chat at every width, apart from the
 * follow-ups' own region, so the two never interrupt each other.
 *
 * Each announcement is its own node, added after the last, so a burst of
 * frames that changes two trackers says both; a region whose one text was
 * replaced would say only the last. An announcement made before this
 * mounted is not spoken again.
 */
function resolvePendingScrollOrdinal(
  pendingScroll: { sessionId: string | null; anchor: string; fingerprint?: string } | null,
  sessionId: string | null,
  messages: readonly ChatMessage[],
  historyStart: number,
): number | "invalid" | null {
  if (!pendingScroll || pendingScroll.sessionId !== sessionId) return null;
  let ordinal = Number(pendingScroll.anchor);
  if (!Number.isInteger(ordinal) || ordinal < 0) return "invalid";
  if (ordinal < historyStart) return null;
  ordinal -= historyStart;
  if (messages.length <= ordinal && !pendingScroll.fingerprint) return null;
  // The replay may hold other rows than the page did (a local exchange it
  // never kept): the place is checked against what was there, and the
  // message looked for nearby when it moved. Not found, nothing moves.
  const print = pendingScroll.fingerprint;
  if (print && (ordinal >= messages.length || messageFingerprint(messages[ordinal]!) !== print)) {
    if (historyStart) return null;
    const at = messages
      .map((m, i) => (messageFingerprint(m) === print ? i : -1))
      .filter((i) => i >= 0);
    if (at.length === 0) return messages.length > ordinal ? "invalid" : null;
    ordinal = at.reduce((a, b) => (Math.abs(b - ordinal) < Math.abs(a - ordinal) ? b : a));
  }
  return ordinal + historyStart;
}

const TrackerAnnouncer = memo(function TrackerAnnouncer() {
  const root = useBrainUiRoot();
  const announcements = useRootStore("trackers", (s) => s.announcements);
  const sessions = useRootStore("sessions", (s) => s.sessions);
  // The words are fixed when the announcement is made: a label that arrives
  // later must not change the region's text, which would speak it again.
  // Each root counts its own, so a replacement root starts over.
  const [seen, setSeen] = useState<{
    root: typeof root;
    after: number;
    spoken: ReadonlyMap<number, string>;
  }>(() => ({
    root,
    after: announcements.at(-1)?.seq ?? 0,
    spoken: new Map(),
  }));
  let active = seen;
  if (active.root !== root) {
    active = { root, after: announcements.at(-1)?.seq ?? 0, spoken: new Map() };
    setSeen(active);
  }
  const fresh = announcements.filter((a) => a.seq > active.after);
  const needsUpdate =
    fresh.some((a) => !active.spoken.has(a.seq)) ||
    [...active.spoken.keys()].some((seq) => !fresh.some((a) => a.seq === seq));
  if (needsUpdate) {
    const nextSpoken = new Map<number, string>();
    for (const a of fresh) {
      // The buffers are read as the words are fixed, never subscribed to:
      // a streamed frame must not re-render the region (#4750).
      nextSpoken.set(
        a.seq,
        active.spoken.get(a.seq) ??
          announcementText(
            a,
            trackerLabel(
              a.sessionId,
              sessions.find((x) => x.id === a.sessionId),
              root.stores.chat.getState(),
            ),
          ),
      );
    }
    active = { root: active.root, after: active.after, spoken: nextSpoken };
    setSeen(active);
  }
  return (
    <div className="sr-only" aria-live="polite" aria-relevant="additions" data-working-live="">
      {fresh.map((a) => (
        <span key={a.seq}>{active.spoken.get(a.seq)}</span>
      ))}
    </div>
  );
});
