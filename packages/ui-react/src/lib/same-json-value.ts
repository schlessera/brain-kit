/**
 * Whether two JSON values are the same value (#5560): an object's fields in
 * any order, and a field whose value is `undefined` counted as absent, as it
 * is once sent. A part both sides share compares by reference in one step, so
 * an unchanged input costs nothing however large it is. The walk keeps its own
 * stack, so no depth of nesting can exhaust the call stack. The values are
 * JSON the host sent, so they hold no cycles.
 */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  const pairs: Array<[unknown, unknown]> = [[a, b]];
  for (let pair = pairs.pop(); pair; pair = pairs.pop()) {
    const [x, y] = pair;
    if (x === y) continue;
    if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) return false;
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) pairs.push([x[i], y[i]]);
      continue;
    }
    const left = x as Record<string, unknown>,
      right = y as Record<string, unknown>;
    const keys = Object.keys(left).filter((key) => left[key] !== undefined);
    if (keys.length !== Object.keys(right).filter((key) => right[key] !== undefined).length)
      return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key)) return false;
      pairs.push([left[key], right[key]]);
    }
  }
  return true;
}
