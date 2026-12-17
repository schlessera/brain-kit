import { useSyncExternalStore } from "react";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import type { DeliveredExchangeProps } from "./delivered-exchange.js";
import { DeliveredExchangeShell, type DeliveredExchangeCards } from "./delivered-exchange-shell.js";

const LazyAskUserCardInner = eagerLazyChunk(() =>
  import("./ask-user-card.js").then((m) => ({ default: m.AskUserCard })),
);
const LazyAskUserFormInner = eagerLazyChunk(() =>
  import("./ask-user-form-card.js").then((m) => ({ default: m.AskUserFormExchangeCard })),
);
const LazyAskUserRankInner = eagerLazyChunk(() =>
  import("./ask-user-rank-card.js").then((m) => ({ default: m.AskUserRankExchangeCard })),
);
const LazyAskUserListInner = eagerLazyChunk(() =>
  import("./ask-user-list-card.js").then((m) => ({ default: m.AskUserListExchangeCard })),
);

const LAZY_EXCHANGE_CARDS: DeliveredExchangeCards = {
  AskCard: (props) => (
    <LazyChunkBoundary
      label="ask-user-card"
      message="Couldn’t load question card. Retry when back online."
    >
      <LazyAskUserCardInner {...props} />
    </LazyChunkBoundary>
  ),
  FormCard: (props) => (
    <LazyChunkBoundary
      label="ask-user-form"
      message="Couldn’t load form card. Retry when back online."
    >
      <LazyAskUserFormInner {...props} />
    </LazyChunkBoundary>
  ),
  RankCard: (props) => (
    <LazyChunkBoundary
      label="ask-user-rank"
      message="Couldn’t load ranking card. Retry when back online."
    >
      <LazyAskUserRankInner {...props} />
    </LazyChunkBoundary>
  ),
  ListCard: (props) => (
    <LazyChunkBoundary
      label="ask-user-list"
      message="Couldn’t load list card. Retry when back online."
    >
      <LazyAskUserListInner {...props} />
    </LazyChunkBoundary>
  ),
};

export function LazyDeliveredExchangeInner(props: DeliveredExchangeProps) {
  const activeChunk = props.exchange.form
    ? LazyAskUserFormInner
    : props.exchange.rank
      ? LazyAskUserRankInner
      : props.exchange.list
        ? LazyAskUserListInner
        : LazyAskUserCardInner;
  const cardReady = useSyncExternalStore(
    activeChunk.subscribe,
    activeChunk.isLoaded,
    activeChunk.isLoaded,
  );
  return <DeliveredExchangeShell {...props} cards={LAZY_EXCHANGE_CARDS} cardReady={cardReady} />;
}
