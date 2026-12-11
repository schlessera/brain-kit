import { inferenceRefusalText } from "@schlessera/brain-host-runtime/internal";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describeRetry, hostRefusalMessage } from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage, TurnFailure, TurnRetry } from "@schlessera/brain-ui-sdk/server";

/**
 * Follows one turn's provider failures (#575).
 *
 * pi does not throw when a model call fails: `prompt()` resolves, and the
 * failure is the turn's last assistant message, with `stopReason: "error"` and
 * the provider's text in `errorMessage` (pi-coding-agent 1.8.0,
 * `_handlePostAgentRun` in `dist/core/agent-session.js`). A retryable one is
 * retried first, announced by `auto_retry_start`. So the failure is whatever
 * the last settled assistant message says, and a later answer clears it.
 */
export interface TurnFailureTracker {
  /** Observe one event; returns the frames it produces (a retry's status). */
  observe(ev: AgentSessionEvent): ServerMessage[];
  /** The failure the turn ended on, or null when its last answer settled. */
  failure(fallback?: TurnFailure): TurnFailure | null;
}

/**
 * The refusal the turn's host inference relay binds to one failure (#5612 items 25 and 64): the host cause and status
 * it refused with, each undefined when unknown or conflicting. Host-only, never model prose.
 */
export interface RelayRefusal {
  reason: string | undefined;
  status: number | undefined;
}

/**
 * Hands over the refusal the turn's relay binds to the failure pi reported as `text`, spending it (#5612 item 64): for
 * the relay's words, a refusal; for a broken connection (`piBrokenStream`), the relay's own stop of that stream (#5612
 * item 86).
 */
export type RelayRefusalClaim = (text: string) => RelayRefusal | undefined;

/**
 * The words a pi turn's failure has for a model answer whose stream broke after its headers (#5612 item 86): Bun's
 * fetch, under the installed pi-ai providers, reports a socket closed mid-answer so, behind the worker's loopback route
 * to the relay (`worker-entry.ts`), whether the relay ended the stream itself or it broke upstream
 * (`api-failure.test.ts`). Other wordings are never read as the relay's stop.
 */
const BROKEN_STREAM = /^The socket connection was closed unexpectedly\b/;

/** Whether pi's failure `text` is a broken connection, which only the relay's own stop can make the host's. */
export function piBrokenStream(text: string): boolean {
  return BROKEN_STREAM.test(text.trim());
}

export function createTurnFailureTracker(refusal?: RelayRefusalClaim): TurnFailureTracker {
  let current: TurnFailure | null = null;
  let attempts: number | undefined;
  return {
    observe(ev) {
      if (ev.type === "message_end") {
        const { message } = ev;
        if (!("role" in message) || message.role !== "assistant") return [];
        if (message.stopReason === "error") {
          current = failureFromPiError(message.errorMessage, refusal);
        } else if (message.stopReason !== "aborted") {
          current = null;
        }
        return [];
      }
      if (ev.type === "auto_retry_start") {
        if (Number.isSafeInteger(ev.attempt) && ev.attempt > 0) attempts = ev.attempt;
        const { status, errorClass } = classify(ev.errorMessage);
        const retry: TurnRetry = {
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
          delayMs: ev.delayMs,
          ...(errorClass !== "unknown" ? { errorClass } : {}),
          ...(status !== undefined ? { status } : {}),
        };
        return [{ type: "status", status: "thinking", detail: describeRetry(retry), retry }];
      }
      return [];
    },
    failure: (fallback) => {
      const failure = fallback ?? current;
      return failure ? { ...failure, ...(attempts !== undefined ? { attempts } : {}) } : null;
    },
  };
}

/**
 * A live pi turn's provider error as a wire failure. pi keeps only the
 * provider's text, so the status is the one the text opens with — how pi-ai's
 * providers write it ("400 {…}", "429: …") — and the class is read from that
 * status alone.
 *
 * The host inference relay's own refusal is `host_refused` (#5612 item 25):
 * pi's providers keep the relay's `brain_inference_refused` body in the text
 * ("OpenAI API error (403): {…}") or its message alone, and that message ends
 * with the refusal's identity (#5612 item 63). That text is a provider's too,
 * so a live turn's failure is the host's refusal only when `claim`, the turn's
 * own relay, binds a refusal to this failure (review F3; #5612 item 64), by
 * the rule Claude's relay uses too (`InferenceRefusalEvidence`,
 * `packages/host-runtime/src/server/inference-relay.ts`): it is asked once,
 * only for the relay's words as both backends read them, live and on replay
 * (`inferenceRefusalText`), and spends what it hands over. It then says why
 * and with which status, in the words Claude's refusal uses. The text alone
 * keeps the provider's handling. A broken connection (`piBrokenStream`) is
 * asked about too, once: the relay's own stop of that stream, when it binds
 * one, makes it the host's refusal with the stop's cause (#5612 item 86); a
 * stream that broke upstream keeps the provider's handling.
 */
export function failureFromPiError(
  errorMessage: string | undefined,
  claim?: RelayRefusalClaim,
): TurnFailure {
  const message = errorMessage?.trim() || "The model call failed.";
  if (claim && (inferenceRefusalText(message) || piBrokenStream(message))) {
    const refusal = claim(message);
    if (refusal) return hostRefused(message, refusal);
  }
  const { status, errorClass } = classify(message);
  return { errorClass, ...(status !== undefined ? { status } : {}), message };
}

/**
 * A replayed pi failure (`history.ts`). pi's session keeps only the text, never
 * what the relay observed, so a replay alone reads the relay's words from the
 * text, as a live turn reads them (`inferenceRefusalText`), so it recognises
 * every refusal a live turn binds (#5612 F1 review F3), in the reviewed words
 * and never with its identity, and claims no finer cause
 * (`docs/integration-contract/wire.md`). This text-only reading is confined
 * to replay: a live turn needs its relay's observation (`failureFromPiError`).
 */
export function replayedFailureFromPiError(errorMessage: string | undefined): TurnFailure {
  const message = errorMessage?.trim() || "The model call failed.";
  return inferenceRefusalText(message)
    ? hostRefused(message, { reason: undefined, status: undefined })
    : failureFromPiError(message);
}

/** The relay's refusal in the host's words, with the status it observed or else the one the text names. */
function hostRefused(message: string, refusal: RelayRefusal): TurnFailure {
  const status = refusal.status ?? textStatus(message);
  return {
    errorClass: FIRST_PARTY_FAILURE_CLASSES.host_refused,
    ...(status !== undefined ? { status } : {}),
    message: hostRefusalMessage(refusal.reason),
  };
}

function classify(text: string): { status?: number; errorClass: string } {
  const match = /^([1-5]\d\d)(?=[\s:])/.exec(text.trim());
  if (!match) return { errorClass: FIRST_PARTY_FAILURE_CLASSES.unknown };
  const status = Number(match[1]);
  return { status, errorClass: classForStatus(status) };
}

/** The status a provider's text names: leading ("403 {…}") or in pi-ai's OpenAI form ("OpenAI API error (403): …"). */
function textStatus(text: string): number | undefined {
  const status = classify(text).status;
  if (status !== undefined) return status;
  const named = /\bAPI error \(([1-5]\d\d)\)/.exec(text);
  return named ? Number(named[1]) : undefined;
}

/**
 * The class a status implies, in the Claude Agent SDK's vocabulary. Only the
 * statuses whose meaning does not depend on the provider are mapped.
 */
function classForStatus(status: number): string {
  if (status === 400) return FIRST_PARTY_FAILURE_CLASSES.invalid_request;
  if (status === 401) return FIRST_PARTY_FAILURE_CLASSES.authentication_failed;
  if (status === 429) return FIRST_PARTY_FAILURE_CLASSES.rate_limit;
  if (status === 529) return FIRST_PARTY_FAILURE_CLASSES.overloaded;
  if (status >= 500) return FIRST_PARTY_FAILURE_CLASSES.server_error;
  return FIRST_PARTY_FAILURE_CLASSES.unknown;
}
