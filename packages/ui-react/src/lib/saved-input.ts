const ELIDED = /\n…\[\d+ chars elided\]$/;

/**
 * Whether a saved tool input can be the input a request carries. The host
 * bounds history: a long string keeps its head, a long array its first
 * items, a large record its first keys. Only what is there can disagree.
 */
export function savedInputMatches(saved: unknown, live: unknown): boolean {
  if (typeof saved === "string" && typeof live === "string") {
    const elided = saved.match(ELIDED);
    return elided ? live.startsWith(saved.slice(0, elided.index)) : saved === live;
  }
  if (Array.isArray(saved) && Array.isArray(live))
    return saved.length <= live.length && saved.every((v, i) => savedInputMatches(v, live[i]));
  if (saved && live && typeof saved === "object" && typeof live === "object") {
    if (Array.isArray(saved) || Array.isArray(live)) return false;
    const other = live as Record<string, unknown>;
    return Object.entries(saved).every(
      ([key, value]) =>
        value === undefined || other[key] === undefined || savedInputMatches(value, other[key]),
    );
  }
  return saved === live;
}
