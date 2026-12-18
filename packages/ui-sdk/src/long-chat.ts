import type { ContextSizeObservation } from "./protocol.js";

/**
 * The long-chat notice (#5695): when a conversation has grown far enough past
 * its own starting size that resuming it costs much more than a new one, the
 * client offers a reviewed handoff. These rules never change admission.
 * Thresholds and copy: `docs/decisions/long-chat-notice.md`.
 */

/** The first step is the session's baseline plus this many prompt-side tokens. */
export const LONG_CHAT_STEP_TOKENS = 100_000;

/** The provider cache lifetime assumed when a session never reported one. */
export const CACHE_LIFETIME_FALLBACK_MS = 5 * 60_000;

/**
 * The step a context-size observation has reached: 0 below baseline + 100K,
 * 1 from baseline + 100K, 2 from + 200K, 3 from + 400K, and so on (each step
 * doubles the excess). A dismissal lasts until the step rises.
 */
export function longChatStep(observation: ContextSizeObservation): number {
  const excess = observation.promptTokens - observation.baselineTokens;
  let step = 0;
  for (let threshold = LONG_CHAT_STEP_TOKENS; excess >= threshold; threshold *= 2) step++;
  return step;
}

/** The last settled turn is older than the session's cache lifetime, so the next send rebuilds it. */
export function longChatIdle(observation: ContextSizeObservation, now: number): boolean {
  return now - observation.observedAt > (observation.cacheLifetimeMs ?? CACHE_LIFETIME_FALLBACK_MS);
}

/** A token count as the notice states it: `about 720K`, `about 80K`, `about 1.2M`. */
export function approximateTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${Math.round(tokens / 1_000)}K`;
  const tens = Math.round(tokens / 10_000);
  if (tens < 100) return `${tens * 10}K`;
  return `${Number((tokens / 1_000_000).toFixed(1)).toLocaleString("en-US")}M`;
}

/** The notice's sentence: the token figure and the session's own starting size, never money. */
export function longChatCopy(observation: ContextSizeObservation, idle: boolean): string {
  const size = approximateTokens(observation.promptTokens);
  const start = `A new conversation starts from about ${approximateTokens(observation.baselineTokens)}.`;
  return idle
    ? `The provider's cache for this chat has expired, so the next message re-reads about ${size} tokens from scratch. ${start}`
    : `This chat re-reads about ${size} tokens with every message. ${start}`;
}

/**
 * Whether the notice shows, and which variant. Unknown, below the first step
 * (a fresh chat at its own baseline) or dismissed at this step or later shows
 * nothing: a dismissal of either variant lasts until the next step. Past the
 * cache lifetime it is the idle variant, unless a turn is running, whose own
 * requests keep the cache warm.
 */
export function longChatNotice(
  observation: ContextSizeObservation | undefined,
  dismissedStep: number | undefined,
  now: number,
  running: boolean = false,
): { step: number; variant: "size" | "idle" } | null {
  if (!observation) return null;
  const step = longChatStep(observation);
  if (step < 1 || (dismissedStep ?? 0) >= step) return null;
  return { step, variant: !running && longChatIdle(observation, now) ? "idle" : "size" };
}
