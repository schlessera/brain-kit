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

/** What a session's long-chat dismissals record: the step each variant was dismissed at. */
export interface LongChatDismissal {
  size?: number;
  idle?: number;
}

/**
 * Whether the notice shows, and which variant: the idle one when the cache has
 * expired and it was not dismissed at this step, else the size one unless it
 * was. Unknown, or below the first step (a fresh chat at its own baseline),
 * shows nothing.
 */
export function longChatNotice(
  observation: ContextSizeObservation | undefined,
  dismissed: LongChatDismissal | undefined,
  now: number,
): { step: number; variant: "size" | "idle" } | null {
  if (!observation) return null;
  const step = longChatStep(observation);
  if (step < 1) return null;
  if (longChatIdle(observation, now) && (dismissed?.idle ?? 0) < step)
    return { step, variant: "idle" };
  if ((dismissed?.size ?? 0) < step) return { step, variant: "size" };
  return null;
}
