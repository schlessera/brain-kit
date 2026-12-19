import {
  preloadLazyChunks,
  registeredLazyChunks,
  type RegisteredLazyChunk,
} from "../../src/lib/lazy-chunk.js";

/**
 * Deferred chunks in browser tests (#6552).
 *
 * Since #6391 many ui-react surfaces load through `eagerLazyChunk` on first
 * use, and the browser runner serves each chunk on demand, which can take
 * seconds under shard load. A poll with Vitest's 1 s default that waits on
 * such a surface fails when the chunk is cold (#6522, #6534, #6544).
 *
 * The shared setup (`packages/ui-react/tests/browser/deferred-chunk-setup.ts`)
 * therefore loads every registered surface before the first test of each
 * file, so no test meets a cold chunk. A test that proves the product's
 * cold-load path keeps its chunk out of that preload with `keepChunkCold`, and
 * waits on the chunk's own promise (`ready()`), never on a longer timer.
 *
 * A module the product loads through a plain dynamic import, outside
 * `eagerLazyChunk`, is not preloaded (#6554): the share actions' renderers and
 * the composer's ASR clients. A wait on what such a module does first awaits
 * the product's own loader for it (`loadRichText`, `loadShareDocument` in
 * `src/components/chat/message-share.ts`, `defaultLoadAsrClients` in
 * `src/voice/use-dictation-core.ts`), so it too waits on drawing alone.
 */

const coldModules = new Set<string>();

// Keep every module fetch of the file in the resource timeline, so the preload
// can tell whether a held module was loaded anyway (see `preloadDeferredChunks`).
performance.setResourceTimingBufferSize(100_000);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const moduleFile = (module: string) => new RegExp(`[/"'\`]${escape(module)}\\.[cm]?[jt]sx?\\b`);

/** True when the surface's loader imports `module` (a file name without its extension). */
function imports(chunk: RegisteredLazyChunk, module: string): boolean {
  return moduleFile(module).test(String(chunk.loader));
}

function isCold(chunk: RegisteredLazyChunk): boolean {
  for (const module of coldModules) if (imports(chunk, module)) return true;
  return false;
}

/**
 * Loads every registered surface that no `keepChunkCold` holds back. The
 * shared setup calls it once per file. A held module that was fetched anyway
 * (a preloaded chunk or the test file imports it statically) would never reach
 * the test's import gate, so that is refused here rather than left to hang.
 */
export async function preloadDeferredChunks(): Promise<void> {
  await preloadLazyChunks(isCold);
  const fetched = performance.getEntriesByType("resource").map((entry) => entry.name);
  const leaked = [...coldModules].filter((module) =>
    fetched.some((url) => moduleFile(module).test(new URL(url).pathname)),
  );
  if (leaked.length)
    throw new Error(
      `Held deferred module(s) ${leaked.join(", ")} loaded before any test: a module the ` +
        "file or the preload loads imports them statically. Keep that module cold too.",
    );
}

export interface ColdChunk {
  /** Resolves once the held surface's chunk has loaded, then loads the surfaces its module built. */
  ready(): Promise<void>;
}

/**
 * Keeps the surfaces whose loader imports `module` out of this file's preload,
 * so a test can hold that chunk and prove the product's cold-load path.
 * Call it at the top level of the test file: the preload runs before the
 * first test. `surface` lists the selectors that find the held surface; the
 * lint gate `scripts/checks/check-deferred-chunk-polls.ts` refuses a
 * default-timeout wait on them that does not follow `await ready()` in the
 * same test.
 */
export function keepChunkCold(module: string, _opts: { surface: readonly string[] }): ColdChunk {
  coldModules.add(module);
  return {
    async ready() {
      const held = registeredLazyChunks().filter((chunk) => imports(chunk, module));
      if (held.length === 0) throw new Error(`No registered deferred surface imports ${module}`);
      await Promise.all(held.map((chunk) => chunk.preload()));
      if (held.some((chunk) => !chunk.isLoaded()))
        throw new Error(`The deferred chunk for ${module} did not load`);
      await preloadLazyChunks(isCold);
    },
  };
}
