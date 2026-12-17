import { Suspense, useEffect, useState } from "react";
import type { ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import { activeChat, useChatStore, type ToolCall } from "../../stores/chat-store.js";
import { lazyChunk } from "../../lib/lazy-chunk.js";
import type { ChatSlots } from "./chat-slots.js";
import { needsHeavyRenderer } from "./renderers/heavy-names.js";
import { LazyDeliveredExchangeInner } from "./delivered-exchange-lazy.js";
import { TurnErrorView } from "./turn-error-view.js";

const loadToolCallEntry = () =>
  import("./tool-call-entry.js").then((m) => ({ default: m.ToolCallEntry }));
const LazyToolCallEntryInner = lazyChunk(loadToolCallEntry);
const preloadToolCallEntry = () => {
  void loadToolCallEntry().catch(() => {});
};
const LazyToolCallEntry: ChatSlots["ToolCallEntry"] = (props) => (
  <Suspense fallback={null}>
    <LazyToolCallEntryInner {...props} />
  </Suspense>
);

const LazyDiagnosticReviewInner = lazyChunk(() =>
  import("../report/diagnostic-review.js").then((m) => ({ default: m.DiagnosticReview })),
);

const LazyDiagnosticReview: Parameters<typeof TurnErrorView>[0]["DiagnosticReview"] = (props) => (
  <Suspense fallback={null}>
    <LazyDiagnosticReviewInner {...props} />
  </Suspense>
);

const LazyTurnError: ChatSlots["TurnError"] = (props) => (
  <TurnErrorView {...props} DiagnosticReview={LazyDiagnosticReview} />
);

const LazyBlockCardInner = lazyChunk(() =>
  import("./tool-cards/block-card.js").then((m) => ({ default: m.BlockCard })),
);
const LazyStatsAnswerInner = lazyChunk(() =>
  import("./stats/stats-answer.js").then((m) => ({ default: m.StatsAnswer })),
);
const LazyGoogleReadAnsweredTurnInner = lazyChunk(() =>
  import("./google-read-answered.js").then((m) => ({ default: m.GoogleReadAnsweredTurn })),
);
const LazyToolPermissionCardInner = lazyChunk(() =>
  import("./tool-permission-card.js").then((m) => ({ default: m.ToolPermissionCard })),
);
const LazyGoogleReadApprovalInner = lazyChunk(() =>
  import("./google-read-approval.js").then((m) => ({ default: m.GoogleReadApproval })),
);
const LazyPolicyChangeCardInner = lazyChunk(() =>
  import("./policy-change-card.js").then((m) => ({ default: m.PolicyChangeCard })),
);

type HeavyModule = typeof import("./renderers/heavy.js");
let heavyModule: HeavyModule | null = null;
let heavyPromise: Promise<HeavyModule> | null = null;

function loadHeavyModule(): Promise<HeavyModule> {
  if (!heavyPromise) {
    heavyPromise = import("./renderers/heavy.js").then(
      (m) => {
        heavyModule = m;
        return m;
      },
      (error: unknown) => {
        heavyPromise = null;
        throw error;
      },
    );
  }
  return heavyPromise;
}

function useLazyRenderers(
  registry: ToolRendererRegistry,
  toolCalls: readonly ToolCall[],
  active = true,
): number {
  const [rev, setRev] = useState(0);
  const needsHeavy = active && toolCalls.some((t) => needsHeavyRenderer(t.name));
  const hasHeavy = active && heavyModule !== null;
  if (active && heavyModule) {
    // Register heavy packs before core packs to preserve precedence order.
    heavyModule.registerHeavyRenderers(registry);
  }
  useEffect(() => {
    if (!needsHeavy || heavyModule) return;
    let live = true;
    loadHeavyModule().then(
      (heavy) => {
        heavy.registerHeavyRenderers(registry);
        if (live) setRev((n) => n + 1);
      },
      (error: unknown) => {
        console.error("[renderers] Failed to load heavy tool renderers.", error);
      },
    );
    return () => {
      live = false;
    };
  }, [needsHeavy, registry]);
  // Bump the returned revision once heavy packs are registered on this active
  // view so memoized `ToolCallEntry` rows that first mounted while collapsed
  // re-resolve their renderer even when `heavyModule` was already cached.
  return hasHeavy ? rev + 1 : rev;
}

const LazyStatsAnswer: ChatSlots["StatsAnswer"] = (props) => (
  <Suspense fallback={null}>
    <LazyStatsAnswerInner {...props} />
  </Suspense>
);

const LazyGoogleReadAnsweredTurn: ChatSlots["GoogleReadAnsweredTurn"] = (props) => {
  const hasAnswers = useChatStore(
    (s) =>
      (activeChat(s).googleReadAnswers?.length ?? 0) > 0 ||
      (activeChat(s).calendarReceipts?.length ?? 0) > 0,
  );
  if (!hasAnswers) return null;
  return (
    <Suspense fallback={null}>
      <LazyGoogleReadAnsweredTurnInner {...props} />
    </Suspense>
  );
};

const LazyToolPermissionCard: ChatSlots["ToolPermissionCard"] = (props) => (
  <Suspense fallback={null}>
    <LazyToolPermissionCardInner {...props} />
  </Suspense>
);

const LazyGoogleReadApproval: ChatSlots["GoogleReadApproval"] = (props) => (
  <Suspense fallback={null}>
    <LazyGoogleReadApprovalInner {...props} />
  </Suspense>
);

const LazyPolicyChangeCard: ChatSlots["PolicyChangeCard"] = (props) => (
  <Suspense fallback={null}>
    <LazyPolicyChangeCardInner {...props} />
  </Suspense>
);

/** Lazy chat slots used by `ChatPage` to defer heavy cards, packs, and `tldts`. */
export const LAZY_CHAT_SLOTS: ChatSlots = {
  BlockCard: LazyBlockCardInner,
  DeliveredExchange: LazyDeliveredExchangeInner,
  StatsAnswer: LazyStatsAnswer,
  GoogleReadAnsweredTurn: LazyGoogleReadAnsweredTurn,
  ToolPermissionCard: LazyToolPermissionCard,
  GoogleReadApproval: LazyGoogleReadApproval,
  PolicyChangeCard: LazyPolicyChangeCard,
  ToolCallEntry: LazyToolCallEntry,
  preloadToolCallEntry,
  TurnError: LazyTurnError,
  useEnsureRenderers: useLazyRenderers,
};
