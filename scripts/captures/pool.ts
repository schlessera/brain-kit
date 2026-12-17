/** Bounded fail-fast worker pool preserving deterministic result order. */
export async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new Error(`Expected positive integer concurrency, got ${concurrency}`);
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const slots = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: slots }, async () => {
      while (!failure) {
        const index = next++;
        if (index >= items.length) return;
        try {
          results[index] = await worker(items[index]!, index);
        } catch (error) {
          failure ??= { error };
          return;
        }
      }
    }),
  );
  if (failure) throw failure.error;
  return results;
}
