/** Only extras are bounded here. The ordered summary list is always complete.
 * Bound attempts too, so oversized records cannot trigger an unbounded walk. */
export function readBatch<T>(ids: string[], read: (id: string) => T | undefined) {
  const values: T[] = [];
  const omitted: string[] = [];
  let remaining = 256 * 1024 - 2; // JSON array brackets
  for (const [index, id] of ids.entries()) {
    const value = index < 10 ? read(id) : undefined;
    if (value !== undefined) {
      const bytes = Buffer.byteLength(JSON.stringify(value)) + (values.length ? 1 : 0);
      if (bytes <= remaining) {
        remaining -= bytes;
        values.push(value);
        continue;
      }
    }
    omitted.push(id);
  }
  return { values, omitted };
}
