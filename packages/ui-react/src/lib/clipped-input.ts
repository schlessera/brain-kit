import { sameJsonValue } from "./same-json-value.js";

const CUT_TEXT = /\n…\[(\d+) chars elided\]$/;
/**
 * The list and field counts the host cuts a long history row to
 * (`SHRINK_PASSES`, packages/ui-server/src/ws/shrink.ts). A cut list has no
 * mark, so the host's last two bounds, 4 and 1, are left out: a short list
 * is far more likely to be a different request than a cut one.
 */
const CUT_LENGTHS = [256, 128, 64, 32, 16];

function cutText(text: string) {
  const cut = CUT_TEXT.exec(text);
  return cut
    ? { head: text.slice(0, cut.index), length: cut.index + Number(cut[1]) }
    : { head: text, length: text.length };
}

/**
 * Whether a call that history saved can be the call that has `input`. The
 * host cuts long texts, lists and field sets in a replay, so the saved
 * input can be only the head of the full one. A difference in what was kept,
 * or in a cut text's length, makes it another input.
 */
export function sameSavedInput(saved: unknown, input: unknown): boolean {
  if (sameJsonValue(saved, input)) return true;
  // One replay cuts every list and field set to the same length.
  let bound: number | undefined;
  const cutTo = (length: number, full: number) => {
    if (length === full) return bound === undefined || length <= bound;
    if (length > full || !CUT_LENGTHS.includes(length)) return false;
    if (bound !== undefined && bound !== length) return false;
    bound = length;
    return true;
  };
  const pairs: Array<[unknown, unknown]> = [[saved, input]];
  for (let pair = pairs.pop(); pair; pair = pairs.pop()) {
    const [x, y] = pair;
    if (x === y) continue;
    if (typeof x === "string" && typeof y === "string") {
      const kept = cutText(x);
      const full = cutText(y);
      if (kept.length !== full.length || !full.head.startsWith(kept.head)) return false;
      continue;
    }
    if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) return false;
    if (Array.isArray(x) !== Array.isArray(y)) return false;
    const left = x as Record<string, unknown>;
    const right = y as Record<string, unknown>;
    const keys = Object.keys(left).filter((key) => left[key] !== undefined);
    const all = Object.keys(right).filter((key) => right[key] !== undefined);
    if (!cutTo(keys.length, all.length)) return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key)) return false;
      pairs.push([left[key], right[key]]);
    }
  }
  return true;
}
