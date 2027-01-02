import { useEffect, useSyncExternalStore } from "react";
import type { ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import type { ShowBlockPayload } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  activeChat,
  awaitsDecision,
  useChatStore,
  type ToolCall,
} from "../../stores/chat-store.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { usedNetwork } from "../../lib/network-turns.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import type { ChatSlots } from "./chat-slots.js";
import { needsHeavyRenderer } from "./renderers/heavy-names.js";
import {
  getHeavyRenderersSnapshot,
  getLoadedHeavyModule,
  loadHeavyRenderers,
  subscribeHeavyRenderers,
} from "./renderers/heavy-loader.js";
import { LazyDeliveredExchangeInner } from "./delivered-exchange-lazy.js";
import { StatsAnswer } from "./stats/stats-answer.js";
import { TurnErrorView } from "./turn-error-view.js";

const loadToolCallEntry = () =>
  import("./tool-call-entry.js").then((m) => ({ default: m.ToolCallEntry }));
const LazyToolCallEntryInner = eagerLazyChunk(loadToolCallEntry);
export const preloadToolCallEntry = () => LazyToolCallEntryInner.preload();
const LazyToolCallEntry: ChatSlots["ToolCallEntry"] = (props) => {
  const { policyChange, approvalKind } = props.toolCall;
  const pendingDecision = awaitsDecision(props.toolCall);
  useEffect(() => {
    if (policyChange) {
      void LazyPolicyChangeCardInner.preload();
    } else if (approvalKind === "google") {
      // Google approvals render either GoogleReadApproval or ToolPermissionCard
      // depending on the tool payload; preload in parallel with ToolCallEntry
      // to avoid a serial chunk waterfall.
      void LazyGoogleReadApprovalInner.preload();
      if (pendingDecision) void LazyToolPermissionCardInner.preload();
    } else if (pendingDecision) {
      void LazyToolPermissionCardInner.preload();
    }
  }, [policyChange, approvalKind, pendingDecision]);
  return (
    <LazyChunkBoundary
      label="tool-call-entry"
      message="Couldn’t load tool call details. Retry when back online."
    >
      <LazyToolCallEntryInner {...props} />
    </LazyChunkBoundary>
  );
};

const LazyDiagnosticReviewInner = eagerLazyChunk(() =>
  import("../report/diagnostic-review.js").then((m) => ({ default: m.DiagnosticReview })),
);

const LazyDiagnosticReview: Parameters<typeof TurnErrorView>[0]["DiagnosticReview"] = (props) => (
  <LazyChunkBoundary
    label="diagnostic-review"
    variant="dialog"
    title="Error details"
    message="Couldn’t load the diagnostic review dialog. Retry when back online."
    onDismiss={props.onClose}
  >
    <LazyDiagnosticReviewInner {...props} />
  </LazyChunkBoundary>
);

const LazyTurnError: ChatSlots["TurnError"] = (props) => (
  <TurnErrorView {...props} DiagnosticReview={LazyDiagnosticReview} />
);

const LazyBlockCardInner = eagerLazyChunk(() =>
  import("./tool-cards/block-card.js").then((m) => ({ default: m.BlockCard })),
);
const LazyBlockCard: ChatSlots["BlockCard"] = Object.assign(
  (props: ShowBlockPayload) => (
    <LazyChunkBoundary
      label="block-card"
      message="Couldn’t load this card. Retry when back online."
    >
      <LazyBlockCardInner {...props} />
    </LazyChunkBoundary>
  ),
  {
    isLoaded: LazyBlockCardInner.isLoaded,
    subscribe: LazyBlockCardInner.subscribe,
  },
);
const LazyGoogleReadAnsweredTurnInner = eagerLazyChunk(() =>
  import("./google-read-answered.js").then((m) => ({ default: m.GoogleReadAnsweredTurn })),
);
const LazyNetworkTurnInner = eagerLazyChunk(() =>
  import("./network-turns.js").then((m) => ({ default: m.NetworkTurn })),
);
const LazyToolPermissionCardInner = eagerLazyChunk(() =>
  import("./tool-permission-card.js").then((m) => ({ default: m.ToolPermissionCard })),
);
const LazyGoogleReadApprovalInner = eagerLazyChunk(() =>
  import("./google-read-approval.js").then((m) => ({ default: m.GoogleReadApproval })),
);
const LazyPolicyChangeCardInner = eagerLazyChunk(() =>
  import("./policy-change-card.js").then((m) => ({ default: m.PolicyChangeCard })),
);

function useLazyRenderers(
  registry: ToolRendererRegistry,
  toolCalls: readonly ToolCall[],
  active = true,
): number {
  const heavySnap = useSyncExternalStore(
    subscribeHeavyRenderers,
    getHeavyRenderersSnapshot,
    getHeavyRenderersSnapshot,
  );
  const needsHeavy = active && toolCalls.some((t) => needsHeavyRenderer(t));
  const heavyModule = getLoadedHeavyModule();
  if (active && heavyModule) {
    // Register heavy packs before core packs to preserve precedence order.
    heavyModule.registerHeavyRenderers(registry);
  }
  useEffect(() => {
    if (!needsHeavy || getLoadedHeavyModule()) return;
    if (heavySnap.status === "idle") {
      void loadHeavyRenderers(registry);
      return;
    }
    if (heavySnap.status !== "error" || typeof window === "undefined") return;
    const retry = () => {
      void loadHeavyRenderers(registry);
    };
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("online", retry);
    };
  }, [needsHeavy, heavySnap.status, registry]);
  // Bump the returned revision once heavy packs are registered on this active
  // view so memoized `ToolCallEntry` rows that first mounted while collapsed
  // re-resolve their renderer even when `heavyModule` was already cached.
  return active && heavyModule ? heavySnap.version + 1 : heavySnap.version;
}

const LazyGoogleReadAnsweredTurn: ChatSlots["GoogleReadAnsweredTurn"] = (props) => {
  const hasAnswers = useChatStore(
    (s) =>
      (activeChat(s).googleReadAnswers?.length ?? 0) > 0 ||
      (activeChat(s).calendarReceipts?.length ?? 0) > 0,
  );
  if (!hasAnswers) return null;
  return (
    <LazyChunkBoundary
      label="google-read-answered-turn"
      message="Couldn’t load Google and Calendar approval receipts. Retry when back online."
    >
      <LazyGoogleReadAnsweredTurnInner {...props} />
    </LazyChunkBoundary>
  );
};

const LazyNetworkTurn: ChatSlots["NetworkTurn"] = (props) => {
  const used = useChatStore((s) => usedNetwork(activeChat(s).networkTurns, props.turnId));
  if (!used) return null;
  return (
    <LazyChunkBoundary
      label="network-turn"
      message="Couldn’t load what this turn did on the network. Retry when back online."
    >
      <LazyNetworkTurnInner {...props} />
    </LazyChunkBoundary>
  );
};

const LazyToolPermissionCard: ChatSlots["ToolPermissionCard"] = (props) => (
  <LazyChunkBoundary
    label="tool-permission-card"
    message="Couldn’t load approval controls. Nothing was approved — retry when back online."
  >
    <LazyToolPermissionCardInner {...props} />
  </LazyChunkBoundary>
);

const LazyGoogleReadApproval: ChatSlots["GoogleReadApproval"] = (props) => (
  <LazyChunkBoundary
    label="google-read-approval"
    message="Couldn’t load Google read approval. Nothing was approved — retry when back online."
  >
    <LazyGoogleReadApprovalInner {...props} />
  </LazyChunkBoundary>
);

const LazyPolicyChangeCard: ChatSlots["PolicyChangeCard"] = (props) => (
  <LazyChunkBoundary
    label="policy-change-card"
    message="Couldn’t load policy change review. Nothing was changed — retry when back online."
  >
    <LazyPolicyChangeCardInner {...props} />
  </LazyChunkBoundary>
);

/** Lazy chat slots used by `ChatPage` to defer heavy cards, packs, and `tldts`. */
export const LAZY_CHAT_SLOTS: ChatSlots = {
  BlockCard: LazyBlockCard,
  DeliveredExchange: LazyDeliveredExchangeInner,
  StatsAnswer,
  GoogleReadAnsweredTurn: LazyGoogleReadAnsweredTurn,
  NetworkTurn: LazyNetworkTurn,
  ToolPermissionCard: LazyToolPermissionCard,
  GoogleReadApproval: LazyGoogleReadApproval,
  PolicyChangeCard: LazyPolicyChangeCard,
  ToolCallEntry: LazyToolCallEntry,
  preloadToolCallEntry,
  TurnError: LazyTurnError,
  useEnsureRenderers: useLazyRenderers,
};
