/**
 * A deferred question's late answer, joined back onto its card (#5691).
 *
 * A question nobody answered within its grace window returned the deferred
 * result, and its answer travelled as the chat's next user message, written
 * by the host (`source: "ask_answer"`). That message carries the request id
 * and the answers keyed by question position, item or node id. Replayed
 * history has both halves; this puts the answer on the card that asked, so
 * the card reads as answered after a reload exactly as it did live.
 */

import {
  askUserAnswerKey,
  parseAskAnswerMessage,
  type AskAnswerBody,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AskUserAnnotation } from "@schlessera/brain-ui-sdk/protocol";
import type { AskUserExchange, ChatMessage } from "../stores/chat-state.js";

/** The exchange with the late answer applied; unchanged when it does not fit. */
function answered(exchange: AskUserExchange, body: AskAnswerBody): AskUserExchange {
  const { terminal: _t, endedBy: _e, cancelled: _c, awaiting: _a, ...rest } = exchange;
  switch (body.kind) {
    case "ask_user": {
      if (exchange.list || exchange.rank || exchange.form) return exchange;
      const answers: Record<string, string> = {};
      const annotations: Record<string, AskUserAnnotation> = {};
      exchange.questions.forEach((question, index) => {
        const key = askUserAnswerKey(index);
        const value = Object.hasOwn(body.answers, key) ? body.answers[key] : undefined;
        if (value !== undefined) answers[question.question] = value;
        const note = body.notes && Object.hasOwn(body.notes, key) ? body.notes[key] : undefined;
        if (note !== undefined) annotations[question.question] = { notes: note };
      });
      return {
        ...rest,
        answers,
        ...(Object.keys(annotations).length ? { annotations } : {}),
      };
    }
    case "ask_user_list":
      if (!exchange.list) return exchange;
      return { ...rest, answers: body.answers, ...(body.notes ? { notes: body.notes } : {}) };
    case "ask_user_rank":
      if (!exchange.rank) return exchange;
      return { ...rest, order: body.order, unchanged: body.unchanged };
    case "ask_user_form":
      if (!exchange.form) return exchange;
      return { ...rest, formAnswers: body.answers, visibleNodes: body.visibleNodes };
  }
}

/**
 * Join every late answer in `messages` onto the deferred card it answers,
 * found by request id in an earlier message. A message that is no host-written
 * answer, or names no deferred card here, changes nothing.
 */
export function joinAskAnswers(messages: readonly ChatMessage[]): ChatMessage[] {
  let out: ChatMessage[] | undefined;
  messages.forEach((message, index) => {
    if (message.role !== "user" || message.source !== "ask_answer") return;
    const parsed = parseAskAnswerMessage(message.content);
    if (!parsed) return;
    const list = out ?? [...messages];
    for (let i = index - 1; i >= 0; i--) {
      const owner = list[i]!;
      const at = owner.askUserExchanges?.findIndex((e) => e.requestId === parsed.requestId) ?? -1;
      if (at === -1) continue;
      const exchange = owner.askUserExchanges![at]!;
      if (!exchange.deferred || exchange.answers || exchange.order || exchange.formAnswers) break;
      const joined = answered(exchange, parsed.body);
      if (joined === exchange) break;
      const exchanges = [...owner.askUserExchanges!];
      exchanges[at] = joined;
      list[i] = { ...owner, askUserExchanges: exchanges };
      out = list;
      break;
    }
  });
  return out ?? [...messages];
}
