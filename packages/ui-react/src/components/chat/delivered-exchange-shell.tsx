import { useState, type ComponentType } from "react";
import type { AskUserAnnotation, AskUserFormAnswers } from "@schlessera/brain-ui-sdk/protocol";
import { AskDraftOwner } from "@schlessera/brain-ui-kit/internal";
import { useBrainUiRoot } from "../../root-context.js";
import { cardDelivery, currentAsk, draftOwner } from "../../lib/ask-exchanges.js";
import { activeChat, useChatStore, type AskUserExchange } from "../../stores/chat-store.js";
import { isSettledExchange } from "../../stores/chat-state.js";
import { isRefusedAdmission, type AnswerPayload } from "../../lib/answer-delivery/types.js";
import type { AskUserCard } from "./ask-user-card.js";
import type { AskUserRankExchangeCard } from "./ask-user-rank-card.js";
import type { AskUserListExchangeCard } from "./ask-user-list-card.js";
import type { AskUserFormExchangeCard } from "./ask-user-form-card.js";
import { AnswerDeliveryStatus } from "./answer-delivery-status.js";
import { answerAsMessage, UNCONFIRMED_RECORD, withSubmittedAnswer } from "./answer-text.js";

export interface DeliveredExchangeCards {
  AskCard: ComponentType<Parameters<typeof AskUserCard>[0]>;
  FormCard: ComponentType<Parameters<typeof AskUserFormExchangeCard>[0]>;
  RankCard: ComponentType<Parameters<typeof AskUserRankExchangeCard>[0]>;
  ListCard: ComponentType<Parameters<typeof AskUserListExchangeCard>[0]>;
}

export interface DeliveredExchangeProps {
  exchange: AskUserExchange;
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
}

export function DeliveredExchangeShell({
  cards,
  cardReady = true,
  exchange,
  onAskUserSubmit,
  onAskUserCancel,
  onAskUserReask,
  onAskUserListSubmit,
  onAskUserRankSubmit,
  onAskUserFormSubmit,
}: DeliveredExchangeProps & { cards: DeliveredExchangeCards; cardReady?: boolean }) {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const turnId = useChatStore((s) => {
    const current = currentAsk(activeChat(s), exchange.requestId);
    if (!current.exchange) return exchange.turnId;
    return current.exchange === exchange ? current.turnId : null;
  });
  const delivery = useChatStore((s) => {
    if (turnId === null) return undefined;
    return cardDelivery(activeChat(s), s.deliveries, exchange, {
      sessionId: s.activeSessionId,
      turnId,
    });
  });
  const [endedDismissed, setEndedDismissed] = useState(false);
  // An older occurrence cannot open an editor whose submit callback
  // would now address a different question with this id.
  const ended =
    turnId !== null &&
    exchange.terminal === true &&
    !endedDismissed &&
    (!delivery || isRefusedAdmission(delivery.state));
  const endedBy =
    exchange.endedBy === "timeout"
      ? "timed out"
      : exchange.endedBy === "host_stop"
        ? "was stopped by the host"
        : "ended";
  const keep = (payload: AnswerPayload) => {
    const at = Date.now();
    root.stores.chat.getState().setDelivery(exchange.requestId, {
      requestId: exchange.requestId,
      submissionId: "",
      sessionId,
      turnId: turnId ?? exchange.turnId,
      state: "closed",
      reason: "ended",
      payload,
      submittedAt: at,
      settledAt: at,
      focus: true,
    });
  };
  const submitAsk = ended
    ? (
        _: string,
        answers: Record<string, string>,
        annotations?: Record<string, AskUserAnnotation>,
      ) => keep({ kind: "ask_user", answers, ...(annotations ? { annotations } : {}) })
    : onAskUserSubmit;
  const submitList = ended
    ? (_: string, answers: Record<string, string>, notes?: Record<string, string>) =>
        keep({ kind: "ask_user_list", answers, ...(notes ? { notes } : {}) })
    : onAskUserListSubmit;
  const submitRank = ended
    ? (_: string, order: string[], unchanged: boolean) =>
        keep({ kind: "ask_user_rank", order, unchanged })
    : onAskUserRankSubmit;
  const submitForm = ended
    ? (_: string, answers: AskUserFormAnswers, visibleNodes: string[]) =>
        keep({ kind: "ask_user_form", answers, visibleNodes })
    : onAskUserFormSubmit;
  const cancel = ended ? () => setEndedDismissed(true) : onAskUserCancel;
  // A deferred question awaits its answer after its turn ended (#5691): its
  // Submit answers the request, and the answer starts the next turn.
  const awaiting = exchange.awaiting === true && !exchange.cancelled && !ended && !delivery;
  const endedPrompt = ended
    ? `The turn ${endedBy} before you answered · Submit keeps your answer here to send as a new message`
    : awaiting
      ? `Waiting for your answer · ${root.config.assistantName} continues when you send it`
      : undefined;
  const lapsedNote = exchange.terminal ? `no longer waiting · the turn ${endedBy}` : undefined;
  const shown = delivery && delivery.state !== "saving" && !isRefusedAdmission(delivery.state);
  // An ended question that is dismissed here, or belongs to an earlier use of
  // the id, keeps no controls: they would address the host's current question.
  const closed = exchange.terminal === true && !delivery;
  const base = ended
    ? { ...exchange, cancelled: undefined }
    : closed && !isSettledExchange(exchange)
      ? { ...exchange, cancelled: true }
      : exchange;
  const ex = shown ? withSubmittedAnswer(base, delivery) : base;
  const record = shown && delivery.state !== "answered" ? UNCONFIRMED_RECORD : undefined;
  const { AskCard, FormCard, RankCard, ListCard } = cards;
  const card = ex.form ? (
    <FormCard
      record={record}
      requestId={ex.requestId}
      form={ex.form}
      answers={ex.formAnswers}
      answerWithheld={ex.answerWithheld}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      answeredAt={ex.answeredAt}
      onSubmit={submitForm}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  ) : ex.rank ? (
    <RankCard
      record={record}
      requestId={ex.requestId}
      rank={ex.rank}
      order={ex.order}
      unchanged={ex.unchanged}
      answerWithheld={ex.answerWithheld}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      answeredAt={ex.answeredAt}
      onSubmit={submitRank}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  ) : ex.list ? (
    <ListCard
      record={record}
      requestId={ex.requestId}
      list={ex.list}
      answered={ex.answers}
      answerWithheld={ex.answerWithheld}
      notes={ex.notes}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      answeredAt={ex.answeredAt}
      onSubmit={submitList}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  ) : (
    <AskCard
      record={record}
      requestId={ex.requestId}
      questions={ex.questions}
      tooLong={
        delivery?.state === "tooLong" && delivery.payload.kind === "ask_user"
          ? {
              sessionId: delivery.sessionId,
              turnId: delivery.turnId,
              typed: delivery.payload.typed,
            }
          : undefined
      }
      answered={ex.answers}
      answerWithheld={ex.answerWithheld}
      cancelled={ex.cancelled}
      lapsedNote={lapsedNote}
      endedPrompt={endedPrompt}
      typed={ex.typed}
      answeredAt={ex.answeredAt}
      onSubmit={submitAsk}
      onCancel={cancel}
      onReask={onAskUserReask}
    />
  );
  const open =
    (!delivery || isRefusedAdmission(delivery.state)) &&
    !exchange.terminal &&
    !exchange.cancelled &&
    exchange.answers === undefined &&
    exchange.order === undefined &&
    exchange.formAnswers === undefined;
  // An earlier use of the id is never the chat's waiting question.
  const waiting = open && turnId !== null;
  return (
    <div
      data-ask-waiting={waiting && cardReady ? "" : undefined}
      data-ask-ended={ended ? "" : undefined}
      data-ask-awaiting={awaiting ? "" : undefined}
    >
      {/* A saved deferral can mount as ended before the host re-confirms it,
          and a confirmed one can end. Mount its editor again to read the
          draft, which an ended question keeps for Send as message (#3356). */}
      <AskDraftOwner.Provider
        key={ended && exchange.deferred ? "ended" : "active"}
        value={(open || ended) && exchange.turnId ? draftOwner(exchange) : null}
      >
        {card}
      </AskDraftOwner.Provider>
      {delivery ? (
        <AnswerDeliveryStatus
          delivery={delivery}
          answerText={() => answerAsMessage(exchange, delivery.payload)}
          onSendAsMessage={onAskUserReask}
        />
      ) : null}
    </div>
  );
}
