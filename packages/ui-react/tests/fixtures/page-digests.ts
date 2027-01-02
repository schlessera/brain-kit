/**
 * The page proves the rows it holds (#6277) with an asynchronous digest, so a
 * test that reconnects must say whether that proof is there: no fixed wait
 * does. This follows the page's real `crypto.subtle.digest` calls, and can
 * decide when their results arrive. It never changes a result.
 */
import { spyOn } from "bun:test";
import { createHash } from "node:crypto";

export function followDigests() {
  const { subtle } = crypto;
  const own = Object.getOwnPropertyDescriptor(subtle, "digest");
  const real = subtle.digest.bind(subtle) as (name: string, data: Uint8Array) => Promise<unknown>;
  const seen: Promise<unknown>[] = [];
  let pending = 0;
  let immediate = false;
  let gate: PromiseWithResolvers<void> | undefined;
  const spy = spyOn(subtle, "digest").mockImplementation(((name: string, data: Uint8Array) => {
    if (immediate) {
      const bytes = createHash(name.replace("-", "")).update(data).digest();
      return Promise.resolve(new Uint8Array(bytes).buffer);
    }
    const held = gate?.promise;
    pending++;
    const result = (async () => {
      try {
        const hash = await real(name, data);
        await held;
        return hash;
      } finally {
        pending--;
      }
    })();
    seen.push(result);
    return result;
  }) as unknown as typeof subtle.digest);

  function release(): void {
    gate?.resolve();
    gate = undefined;
  }
  /** Every result has arrived and been read, and so has each one asked for in turn. */
  async function settled(): Promise<void> {
    for (let count = -1; count !== seen.length;) {
      count = seen.length;
      await Promise.allSettled(seen);
      // A task of its own: whatever the results set going has run before it.
      await new Promise<void>((done) => setImmediate(done));
    }
  }
  return {
    spy,
    pending: () => pending,
    /** Results asked for from now on wait for `release`. */
    hold(): void {
      gate ??= Promise.withResolvers<void>();
    },
    release,
    /** From now on a result is there as soon as it is asked for. */
    atOnce(): void {
      immediate = true;
    },
    settled,
    async restore(): Promise<void> {
      release();
      try {
        await settled();
      } finally {
        spy.mockRestore();
        if (own) Object.defineProperty(subtle, "digest", own);
        else delete (subtle as { digest?: unknown }).digest;
      }
    },
  };
}
export type PageDigests = ReturnType<typeof followDigests>;
