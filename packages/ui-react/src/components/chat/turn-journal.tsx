import { Disclosure } from "@schlessera/brain-ui-kit";
import type { TurnJournalSummary } from "@schlessera/brain-ui-sdk/protocol";
import { memo, useEffect, useRef, useState } from "react";
import { turnJournalChangeCount } from "./turn-journal-count.js";
import { useChatStore } from "../../stores/chat-store.js";
import { receiptApify, usd } from "../../lib/apify-receipt.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";

import { ScopeCapCard } from "./scope-cap-card.js";

const LazyTurnJournalBody = eagerLazyChunk(() =>
  import("./turn-journal-body.js").then((m) => ({ default: m.TurnJournalBody })),
);
const LazyApifyTurnNoticeRow = eagerLazyChunk(() =>
  import("./apify-turn-notice-row.js").then((m) => ({ default: m.ApifyTurnNoticeRow })),
);

/** One initially collapsed receipt for a host turn, including known no-change turns. */
export const TurnJournal = memo(function TurnJournal({
  turnId,
  summary,
  live = false,
  sessionId: sessionIdProp,
}: {
  turnId?: string;
  summary?: TurnJournalSummary;
  live?: boolean;
  /** Passed by `ChatPage` to avoid subscribing every message row individually. */
  sessionId?: string | null;
}) {
  const storeSessionId = useChatStore((state) =>
    sessionIdProp === undefined ? state.activeSessionId : null,
  );
  const sessionId = sessionIdProp !== undefined ? sessionIdProp : storeSessionId;
  const [cardScope, setCardScope] = useState({ turnId, sessionId });
  if (cardScope.turnId !== turnId) {
    setCardScope({ turnId, sessionId });
  }
  const cardSession = cardScope.turnId === turnId ? cardScope.sessionId : sessionId;
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  const [bodyFailed, setBodyFailed] = useState(false);
  const [bodySlot, setBodySlot] = useState<HTMLDivElement | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const liveRegion = useRef<HTMLSpanElement>(null);

  const [prevTurnKey, setPrevTurnKey] = useState({ sessionId, turnId });
  if (prevTurnKey.sessionId !== sessionId || prevTurnKey.turnId !== turnId) {
    setPrevTurnKey({ sessionId, turnId });
    setOpen(false);
    setEverOpened(false);
    setBodyFailed(false);
  }
  if (!open && bodyFailed) {
    setBodyFailed(false);
    setEverOpened(false);
  }

  const state = summary?.state ?? "unrecorded";
  const changes = turnJournalChangeCount(summary);
  const steering =
    summary?.steeringFiles == null ? "Steering unknown" : `${summary.steeringFiles} steering`;
  const cost =
    summary?.costUsd == null
      ? "Cost unknown"
      : `${summary.costIsEstimate ? "Estimated " : ""}$${summary.costUsd.toFixed(4)}`;
  const budget = summary?.budget;
  const apifyShare = receiptApify(budget);
  const apifyRelevant =
    apifyShare.state === "unknown" || (apifyShare.state === "known" && apifyShare.apifyUsd > 0);
  // Apify stays its own figure beside inference, never folded into one exact sum (#3163).
  const apifyLabel =
    apifyShare.state === "unknown"
      ? " + Apify unknown"
      : apifyShare.state === "known" && apifyShare.apifyUsd > 0
        ? ` + Apify estimate ${usd(apifyShare.apifyUsd)}`
        : "";
  const budgetLabel = budget?.scopes.some((item) => item.blocked)
    ? "Budget reached"
    : budget?.scopes.some((item) => item.warning)
      ? "Budget warning"
      : budget
        ? "Inference limits"
        : summary?.scope
          ? "Scope limits recorded"
          : "Limits unknown";
  const label = `${changes} · ${steering} · ${cost}${apifyLabel} · ${budgetLabel}${state === "recording" ? " · Recording" : state === "partial" ? " · Incomplete" : state === "expired" ? " · Details expired" : state === "unrecorded" || state === "unknown" ? " · Unrecorded" : ""}`;

  // Equal text does not update the live region; authoritative cost/state
  // changes do. Never retain another session's or expired turn's status.
  const announcement =
    live && turnId && cardSession === sessionId && ["complete", "partial"].includes(state)
      ? `Turn journal: ${changes} · ${cost}. ${state === "partial" ? "Incomplete." : ""}`
      : "";
  useEffect(() => {
    const node = liveRegion.current;
    if (node && node.textContent !== announcement) node.textContent = announcement;
  }, [live, announcement]);

  const receipts = summary?.scope?.receipts;
  const lastPause = receipts?.findLast((receipt) => receipt.state === "paused");

  return (
    <div ref={wrapper} className="mt-3 min-w-0" data-turn-journal={turnId ?? "unrecorded"}>
      {live && <span ref={liveRegion} className="sr-only" role="status" aria-live="polite" />}
      {turnId &&
        cardSession &&
        receipts &&
        receipts.map((receipt) =>
          receipt.state === "paused" && summary?.actor === "voice" ? null : (
            <ScopeCapCard
              key={receipt.eventId}
              receipt={receipt}
              turnId={turnId}
              sessionId={cardSession}
              blockedBy={
                receipt.state === "paused" && receipt.eventId !== lastPause?.eventId
                  ? lastPause
                  : undefined
              }
            />
          ),
        )}
      {apifyRelevant && (
        <LazyChunkBoundary
          label="apify-turn-notice"
          message="Couldn’t check unresolved Apify runs. Retry when back online."
        >
          <LazyApifyTurnNoticeRow budget={budget} sessionId={sessionId} turnId={turnId} />
        </LazyChunkBoundary>
      )}
      <Disclosure
        label={label}
        badge={
          summary?.configurationCoverage === "incomplete"
            ? { icon: "unproven", label: "configuration coverage incomplete" }
            : undefined
        }
        open={open}
        onOpenChange={(next) => {
          if (next) {
            setEverOpened(true);
            if (bodyFailed) setBodyFailed(false);
          }
          setOpen(next);
        }}
      >
        <div ref={setBodySlot} className="contents" />
      </Disclosure>
      {everOpened && (
        <LazyChunkBoundary
          label="turn-journal"
          message="Couldn’t load retained turn details. Retry when back online."
          resetKeys={[sessionId, turnId]}
          onError={() => setBodyFailed(true)}
          onReset={() => setBodyFailed(false)}
        >
          <LazyTurnJournalBody
            sessionId={sessionId}
            turnId={turnId}
            summary={summary}
            wrapper={wrapper}
            open={open}
            container={bodySlot}
          />
        </LazyChunkBoundary>
      )}
    </div>
  );
});
