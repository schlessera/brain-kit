import { Suspense } from "react";
import { lazyChunk } from "../../lib/lazy-chunk.js";
import type { DeliveredExchangeProps } from "./delivered-exchange.js";
import { DeliveredExchangeShell, type DeliveredExchangeCards } from "./delivered-exchange-shell.js";

const LazyAskUserCardInner = lazyChunk(() =>
  import("./ask-user-card.js").then((m) => ({ default: m.AskUserCard })),
);
const LazyAskUserFormInner = lazyChunk(() =>
  import("./ask-user-form-card.js").then((m) => ({ default: m.AskUserFormExchangeCard })),
);
const LazyAskUserRankInner = lazyChunk(() =>
  import("./ask-user-rank-card.js").then((m) => ({ default: m.AskUserRankExchangeCard })),
);
const LazyAskUserListInner = lazyChunk(() =>
  import("./ask-user-list-card.js").then((m) => ({ default: m.AskUserListExchangeCard })),
);

const LAZY_EXCHANGE_CARDS: DeliveredExchangeCards = {
  AskCard: (props) => (
    <Suspense fallback={null}>
      <LazyAskUserCardInner {...props} />
    </Suspense>
  ),
  FormCard: (props) => (
    <Suspense fallback={null}>
      <LazyAskUserFormInner {...props} />
    </Suspense>
  ),
  RankCard: (props) => (
    <Suspense fallback={null}>
      <LazyAskUserRankInner {...props} />
    </Suspense>
  ),
  ListCard: (props) => (
    <Suspense fallback={null}>
      <LazyAskUserListInner {...props} />
    </Suspense>
  ),
};

export function LazyDeliveredExchangeInner(props: DeliveredExchangeProps) {
  return <DeliveredExchangeShell {...props} cards={LAZY_EXCHANGE_CARDS} />;
}
