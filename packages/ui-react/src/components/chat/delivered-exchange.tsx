import { AskUserCard } from "./ask-user-card.js";
import { AskUserRankExchangeCard } from "./ask-user-rank-card.js";
import { AskUserListExchangeCard } from "./ask-user-list-card.js";
import { AskUserFormExchangeCard } from "./ask-user-form-card.js";
import {
  DeliveredExchangeShell,
  type DeliveredExchangeCards,
  type DeliveredExchangeProps,
} from "./delivered-exchange-shell.js";

export type { DeliveredExchangeProps };

const SYNC_CARDS: DeliveredExchangeCards = {
  AskCard: AskUserCard,
  FormCard: AskUserFormExchangeCard,
  RankCard: AskUserRankExchangeCard,
  ListCard: AskUserListExchangeCard,
};

/**
 * One ask card and, once an answer was submitted, where that answer stands.
 */
export function DeliveredExchange(props: DeliveredExchangeProps) {
  return <DeliveredExchangeShell {...props} cards={SYNC_CARDS} />;
}
