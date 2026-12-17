import type { InferenceRelayEvent } from "@schlessera/brain-host-runtime/internal";
import type { RelayRefusal } from "./host-refusal.js";

/** The relay's answer when it has no usable credential (`INFERENCE_REFUSAL_MESSAGES`). */
const CREDENTIALS_UNAVAILABLE = "Inference credentials unavailable";

/** The refusals one turn's relay keeps for binding tool results (#5690): far more than one turn answers. */
const REFUSALS_KEPT = 256;

/** A refusal's identity as a runtime repeats it (`refusalIdentity`, `packages/host-runtime/src/server/inference-relay.ts`). */
const REFUSAL_IDENTITY = /\bbrain-refusal-[0-9a-f]{32}\b/g;

/** One refusal the relay answered: when, its cause and identity, and the status and message it answered with. */
interface RefusalEntry {
  at: number;
  reason: string | undefined;
  refusal: string | undefined;
  message: string | undefined;
  status: number;
}

/**
 * Every refusal one turn's relay answered, when (`performance.now()`), with its cause and identity (#5690). Read, never
 * spent, so a tool result bound to one leaves the turn's own failure its evidence (`InferenceRefusalEvidence`).
 * Host-only. Bounded: the oldest drop first.
 */
export class RelayRefusalLog {
  readonly #refusals: RefusalEntry[] = [];

  /** Each event the relay reports; only refusals are kept. */
  observe(event: InferenceRelayEvent, at = performance.now()): void {
    // A refusal for want of a usable credential is a real sign-in failure: the runtime's own words for it are true,
    // so no tool result is relabelled for it (#5690 review).
    if (event.outcome !== "refused" || event.reason === CREDENTIALS_UNAVAILABLE) return;
    this.#refusals.push({
      at,
      reason: event.denialReason,
      refusal: event.refusal,
      message: event.reason,
      status: event.status,
    });
    if (this.#refusals.length > REFUSALS_KEPT) this.#refusals.shift();
  }

  /**
   * The refusal the relay answered at or after `since` that a tool's result `text` repeats, or undefined when it
   * answered none. The result must repeat the refusal's message, and its status too when it states one (`API Error:
   * 403 …`); one that names a refusal's identity binds only that refusal, and one that names two binds none. One that
   * names none binds a refusal only where `alone` says no other call was in progress when it was answered. Its cause is the one those refusals share, undefined when they differ. The relay's own record decides,
   * never the result text alone, so a fetched page that repeats the words binds nothing.
   */
  during(since: number, text: string, alone?: (at: number) => boolean): RelayRefusal | undefined {
    const named = new Set(text.match(REFUSAL_IDENTITY) ?? []);
    // Two identities in one result name no single refusal.
    if (named.size > 1) return undefined;
    const status = /\bAPI Error: ([1-5]\d\d)\b/.exec(text)?.[1];
    const repeats = (entry: RefusalEntry) =>
      (named.size > 0
        ? entry.refusal !== undefined && named.has(entry.refusal)
        : alone === undefined || alone(entry.at)) &&
      entry.message !== undefined &&
      text.includes(entry.message) &&
      (status === undefined || Number(status) === entry.status);
    const during = this.#refusals.filter((entry) => entry.at >= since && repeats(entry));
    if (!during.length) return undefined;
    const reasons = new Set(during.map((entry) => entry.reason));
    return { reason: reasons.size === 1 ? during[0]!.reason : undefined };
  }
}
