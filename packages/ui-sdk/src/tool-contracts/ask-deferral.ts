/**
 * A question that is not answered promptly ends its turn, and the owner's
 * later answer starts the next one (#5691).
 *
 * An ask waits up to {@link ASK_GRACE_WINDOW_MS} for its answer. An answer in
 * that time returns the ask's ordinary payload in the same turn. Otherwise the
 * ask returns {@link ASK_DEFERRED_PAYLOAD}, the model ends its turn, and the
 * answer arrives later as the next user message, written by
 * {@link askAnswerMessage}. Everything here is fixed text: the deferred result,
 * the guard's refusal and the backstop's stop reason are byte-stable, so
 * provider history stays append-only.
 *
 * Declarative only, so the browser can import it: the client rebuilds an
 * answered card from the answer message with {@link parseAskAnswerMessage}.
 */

import type { AskUserFormAnswers } from "./form.js";

/** How long an ask waits for its answer inside its turn before it defers. */
export const ASK_GRACE_WINDOW_MS = 120_000;

/** What the model is told when its question defers. */
export const ASK_DEFERRED_MESSAGE =
  "The question is shown to the user, who has not answered yet. Their answer will arrive as their next message, labelled with this tool call's id. End your turn now: do not call another tool.";

/** The tool result of an ask that deferred its answer. */
export interface AskDeferredPayload {
  deferred: true;
  message: string;
}

/** The one deferred result every ask kind returns, byte for byte. */
export const ASK_DEFERRED_PAYLOAD: Readonly<AskDeferredPayload> = /* @__PURE__ */ Object.freeze({
  deferred: true,
  message: ASK_DEFERRED_MESSAGE,
});

/** Whether a parsed tool result is the deferred result. */
export function isAskDeferredPayload(value: unknown): value is AskDeferredPayload {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { deferred?: unknown }).deferred === true &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

/** Whether a tool's output text is the deferred result. */
export function isAskDeferredOutput(output: string | undefined): boolean {
  if (!output) return false;
  try {
    return isAskDeferredPayload(JSON.parse(output));
  } catch {
    return false;
  }
}

/** The fixed refusal of a tool call made after a question in the same turn deferred. */
export const ASK_DEFERRED_GUARD_REASON =
  "A question in this turn is waiting for the user's answer, so no further tool runs in this turn. End your turn now; the answer will arrive as the user's next message.";

/** The fixed stop reason when the model called a tool anyway after a deferral. */
export const ASK_DEFERRED_STOP_REASON =
  "The turn ended because a question is waiting for the user's answer.";

/** The answers to an `ask_user`, keyed `q1`…`q4` by question position. */
export interface AskUserAnswerBody {
  answers: Record<string, string>;
  /** The user's own notes, keyed like `answers`. */
  notes?: Record<string, string>;
}

/** The body of an answer message, by ask kind. Never the model's question text. */
export type AskAnswerBody =
  | ({ kind: "ask_user" } & AskUserAnswerBody)
  | {
      kind: "ask_user_list";
      answers: Record<string, string>;
      skipped: string[];
      notes?: Record<string, string>;
    }
  | { kind: "ask_user_rank"; order: string[]; unchanged: boolean }
  | { kind: "ask_user_form"; answers: AskUserFormAnswers; visibleNodes: string[] };

/** The key one `ask_user` question's answer travels under. */
export function askUserAnswerKey(index: number): string {
  return `q${index + 1}`;
}

const LABEL = "Answer to your earlier question";
/** A request id is a backend's tool call id: Claude's `toolu_…`, pi's `call_…|fc_…`. */
const HEAD = /^Answer to your earlier question \(([^\s(),]{1,256}), ([a-z_]{1,20})\):\n/;

/**
 * The user message that carries a late answer: a short fixed label, the
 * request id (the ask's tool call id), its kind, and the answers as JSON
 * keyed by question position, item or node id. It never quotes the question:
 * the model already has it in its own tool call, and the text may carry
 * injected content.
 */
export function askAnswerMessage(requestId: string, body: AskAnswerBody): string {
  const { kind, ...answer } = body;
  return `${LABEL} (${requestId}, ${kind}):\n${JSON.stringify(answer)}`;
}

/** Read an answer message back; undefined for any other text. */
export function parseAskAnswerMessage(
  text: string,
): { requestId: string; body: AskAnswerBody } | undefined {
  const head = HEAD.exec(text);
  if (!head) return undefined;
  const kind = head[2];
  if (
    kind !== "ask_user" &&
    kind !== "ask_user_list" &&
    kind !== "ask_user_rank" &&
    kind !== "ask_user_form"
  )
    return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(head[0].length));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const strings = (v: unknown): v is Record<string, string> =>
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === "string");
  const ids = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  const requestId = head[1]!;
  if (kind === "ask_user") {
    if (!strings(record.answers) || (record.notes !== undefined && !strings(record.notes)))
      return undefined;
    return {
      requestId,
      body: {
        kind,
        answers: record.answers,
        ...(record.notes ? { notes: record.notes } : {}),
      },
    };
  }
  if (kind === "ask_user_list") {
    if (
      !strings(record.answers) ||
      !ids(record.skipped) ||
      (record.notes !== undefined && !strings(record.notes))
    )
      return undefined;
    return {
      requestId,
      body: {
        kind,
        answers: record.answers,
        skipped: record.skipped,
        ...(record.notes ? { notes: record.notes } : {}),
      },
    };
  }
  if (kind === "ask_user_rank") {
    if (!ids(record.order) || typeof record.unchanged !== "boolean") return undefined;
    return { requestId, body: { kind, order: record.order, unchanged: record.unchanged } };
  }
  if (
    !record.answers ||
    typeof record.answers !== "object" ||
    Array.isArray(record.answers) ||
    !ids(record.visibleNodes)
  )
    return undefined;
  return {
    requestId,
    body: {
      kind,
      answers: record.answers as AskUserFormAnswers,
      visibleNodes: record.visibleNodes,
    },
  };
}

/** The sentence every ask tool's description ends with. Fixed text. */
export const ASK_DEFERRAL_DESCRIPTION =
  'If the user does not answer within about two minutes, the result is {"deferred":true,...} instead: end your turn at once, without calling another tool. Their answer then arrives as their next message, labelled with this call\'s id. Keep anything you will need after the answer outside turn temp.';
