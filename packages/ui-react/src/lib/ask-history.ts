import {
  ASK_USER_FORM_INPUT_SCHEMA,
  isAskDeferredOutput,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { askUserFormSpec, askUserFormPayload } from "@schlessera/brain-ui-sdk/internal/client";
import type {
  AskUserFormSpec,
  AskUserListSpec,
  AskUserQuestion,
  AskUserRankSpec,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AskUserExchange, ToolCall } from "../stores/chat-state.js";
import {
  isAskUserFormTool,
  isAskUserListTool,
  isAskUserRankTool,
  isAskUserTool,
} from "./tool-names.js";

/** What a persisted ask call keeps, as the transcript holds it. */
type AskCall = Pick<
  ToolCall,
  "id" | "name" | "bridgeTool" | "input" | "output" | "outputCut" | "isError"
>;

type AskResult = Pick<AskCall, "output" | "isError" | "outputCut">;

/**
 * Rebuild ask_user exchanges from a resumed message's tool calls.
 *
 * The persisted tool output is `{answers, annotations}` (Claude) or the bare
 * answers map (pi). Neither carries whether the answer was chosen from the
 * options or typed into the composer (`AskUserExchange.typed`), nor when it
 * was given, so a resumed exchange comes back as a plain `answered` one with
 * no time. Carrying `typed` would mean widening the `ask_user` response —
 * a `CONTRACT:` change — not guessing here.
 */
function isBareAnswersMap(v: unknown): v is Record<string, string> {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === "string")
  );
}

/**
 * A call whose answer the replayed history withheld (#4652): marked
 * `outputCut`, with no output. A result exists, so the question was answered;
 * only what was chosen is not here. An errored call stays as it reads today.
 */
function answerWithheld(tc: AskResult): boolean {
  return tc.outputCut === true && tc.output === undefined && !tc.isError;
}

/**
 * A card whose ask returned the deferred result (#5691). Drawn as ended, with
 * Send as message, until the host re-sends it as still awaiting or a later
 * message carries its answer (`joinAskAnswers`).
 */
function deferredExchange(exchange: AskUserExchange): AskUserExchange {
  const {
    answers: _a,
    annotations: _n,
    notes: _o,
    order: _r,
    unchanged: _u,
    formAnswers: _f,
    visibleNodes: _v,
    cancelled: _c,
    ...rest
  } = exchange;
  return { ...rest, deferred: true, terminal: true };
}

export function reconstructAskUserExchanges(
  toolCalls: readonly AskCall[],
): AskUserExchange[] | undefined {
  const built = reconstructAskExchanges(toolCalls);
  if (!built) return undefined;
  return built.map((exchange) => {
    const call = toolCalls.find((tc) => tc.id === exchange.requestId);
    return call && !call.isError && isAskDeferredOutput(call.output)
      ? deferredExchange(exchange)
      : exchange;
  });
}

function reconstructAskExchanges(toolCalls: readonly AskCall[]): AskUserExchange[] | undefined {
  const exchanges: AskUserExchange[] = [];
  for (const tc of toolCalls) {
    if (isAskUserFormTool(tc)) {
      exchanges.push(reconstructFormExchange(tc));
      continue;
    }
    if (isAskUserRankTool(tc)) {
      exchanges.push(reconstructRankExchange(tc));
      continue;
    }
    if (isAskUserListTool(tc)) {
      exchanges.push(reconstructListExchange(tc));
      continue;
    }
    if (!isAskUserTool(tc)) continue;
    const questions = (tc.input?.questions as AskUserQuestion[]) ?? [];
    const exchange: AskUserExchange = { requestId: tc.id, questions };
    exchanges.push(questionResult(exchange, tc));
  }
  return exchanges.length ? exchanges : undefined;
}

function questionResult(exchange: AskUserExchange, tc: AskResult): AskUserExchange {
  if (answerWithheld(tc)) {
    return { ...exchange, answers: {}, answerWithheld: true };
  }
  if (tc.output) {
    try {
      const payload = JSON.parse(tc.output) as {
        answers?: Record<string, string>;
        annotations?: AskUserExchange["annotations"];
      };
      if (payload && typeof payload === "object" && payload.answers) {
        exchange.answers = payload.answers;
        exchange.annotations = payload.annotations;
      } else if (isBareAnswersMap(payload)) {
        // The pi backend persists the bare answers map, without the
        // `{answers}` envelope the Claude tool writes.
        exchange.answers = payload;
      }
    } catch {
      // Non-JSON output means the question was dismissed or errored out.
      exchange.cancelled = true;
    }
  }
  if (tc.isError && !exchange.answers) exchange.cancelled = true;
  return exchange;
}

/** The reason this app sends with a dismissal. */
export const ASK_DISMISS_REASON = "User dismissed";

/** A dismissed ask's result carries the reason its client sent, or the host's
 * own words when it sent none. Any other failure says only that it ended. */
export function askWasDismissed(output: string): boolean {
  return output.includes(ASK_DISMISS_REASON) || output.includes("User cancelled the question");
}

/** The host refused a second call that reused a pending question's id (#2773). */
export function askDuplicateRefused(output: string): boolean {
  return output.includes("Duplicate ask-user request id");
}

/** The host can return an answer submitted on a different device before
 * the tool itself is saved. Use the same decoders as a full replay. */
export function receivedAskResult(card: AskUserExchange, output: string) {
  const call = { output };
  const exchange = { ...card };
  if (card.list) return listResult(exchange, call);
  if (card.rank) return rankResult(exchange, card.rank, call);
  if (card.form) return formResult(exchange, card.form, call);
  return questionResult(exchange, call);
}

/**
 * The list request as the card drew it, from the tool call's own input, with
 * the tool's defaults applied. The persisted result carries only the answers
 * (`{answers, skipped, notes?}`), so the input is the one place the items and
 * the scale survive a reload.
 */
function listSpecFromInput(input: Record<string, unknown> | undefined): AskUserListSpec {
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const scale = (Array.isArray(input?.scale) ? input.scale : []).filter(record).flatMap((o) => {
    const label = str(o.label);
    const description = str(o.description);
    return label ? [{ label, ...(description ? { description } : {}) }] : [];
  });
  const items = (Array.isArray(input?.items) ? input.items : []).filter(record).flatMap((i) => {
    const id = str(i.id);
    const label = str(i.label);
    const detail = str(i.detail);
    const link = str(i.link);
    return id && label
      ? [{ id, label, ...(detail ? { detail } : {}), ...(link ? { link } : {}) }]
      : [];
  });
  return {
    prompt: str(input?.prompt) ?? "",
    scale,
    items,
    allowSkip: input?.allowSkip !== false,
    notes: input?.notes === true,
  };
}

function reconstructListExchange(tc: AskCall): AskUserExchange {
  const exchange: AskUserExchange = {
    requestId: tc.id,
    questions: [],
    list: listSpecFromInput(tc.input),
  };
  return listResult(exchange, tc);
}

function listResult(exchange: AskUserExchange, tc: AskResult): AskUserExchange {
  if (answerWithheld(tc)) return { ...exchange, answers: {}, answerWithheld: true };
  if (tc.output && !tc.isError) {
    try {
      const payload = JSON.parse(tc.output) as {
        answers?: unknown;
        notes?: unknown;
      };
      if (payload && isBareAnswersMap(payload.answers)) {
        exchange.answers = payload.answers;
        if (isBareAnswersMap(payload.notes)) exchange.notes = payload.notes;
      } else {
        exchange.cancelled = true;
      }
    } catch {
      exchange.cancelled = true;
    }
  } else if (tc.isError) {
    exchange.cancelled = true;
  }
  return exchange;
}

export function formSpecFromInput(input: Record<string, unknown> | undefined): AskUserFormSpec {
  const parsed = ASK_USER_FORM_INPUT_SCHEMA.parse(input);
  // A historical request already passed its host configuration. Check structure
  // without imposing this client's defaults on a host's larger valid form.
  return askUserFormSpec(parsed, {
    maxDepth: parsed.nodes.length,
    maxNodes: parsed.nodes.length,
    maxOptions: Math.max(
      2,
      ...parsed.nodes.map((node) =>
        node.kind === "single" || node.kind === "multi"
          ? node.options.length
          : node.kind === "scale"
            ? node.scale.length
            : 0,
      ),
    ),
  });
}
function reconstructFormExchange(tc: AskCall): AskUserExchange {
  const exchange: AskUserExchange = {
    requestId: tc.id,
    questions: [],
    form: { prompt: "Conditional questions", nodes: [] },
  };
  try {
    exchange.form = formSpecFromInput(tc.input);
    return formResult(exchange, exchange.form, tc);
  } catch {
    return { ...exchange, cancelled: true };
  }
}

function formResult(
  exchange: AskUserExchange,
  form: AskUserFormSpec,
  tc: AskResult,
): AskUserExchange {
  try {
    if (answerWithheld(tc)) {
      exchange.formAnswers = {};
      exchange.visibleNodes = [];
      exchange.answerWithheld = true;
    } else if (tc.output && !tc.isError) {
      const result = askUserFormPayload(form, JSON.parse(tc.output));
      exchange.formAnswers = result.answers;
      exchange.visibleNodes = result.visibleNodes;
    } else if (tc.isError) exchange.cancelled = true;
    // No output yet: the question is still open, as for the other three
    // kinds, so the host's re-delivery can bind to this card (#910).
  } catch {
    exchange.cancelled = true;
  }
  return exchange;
}

function rankSpecFromInput(input: Record<string, unknown> | undefined): AskUserRankSpec {
  const list = listSpecFromInput(input);
  const cutoff = typeof input?.cutoff === "number" ? input.cutoff : undefined;
  return { prompt: list.prompt, items: list.items, ...(cutoff !== undefined ? { cutoff } : {}) };
}
function reconstructRankExchange(tc: AskCall): AskUserExchange {
  const rank = rankSpecFromInput(tc.input);
  const exchange: AskUserExchange = { requestId: tc.id, questions: [], rank };
  return rankResult(exchange, rank, tc);
}

function rankResult(
  exchange: AskUserExchange,
  rank: AskUserRankSpec,
  tc: AskResult,
): AskUserExchange {
  if (answerWithheld(tc)) return { ...exchange, order: [], answerWithheld: true };
  if (tc.output && !tc.isError) {
    try {
      const payload = JSON.parse(tc.output);
      const ids = rank.items.map((item) => item.id);
      if (
        !Array.isArray(payload.order) ||
        payload.order.length !== ids.length ||
        new Set(payload.order).size !== ids.length ||
        payload.order.some((item: unknown) => typeof item !== "string" || !ids.includes(item)) ||
        typeof payload.unchanged !== "boolean"
      )
        throw new Error("Invalid rank result");
      exchange.order = payload.order;
      exchange.unchanged = ids.every((item, index) => item === payload.order[index]);
    } catch {
      exchange.cancelled = true;
    }
  } else if (tc.isError) exchange.cancelled = true;
  return exchange;
}
