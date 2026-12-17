import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ContentRendererDeclaration } from "@schlessera/brain-ui-sdk";
import { declaredContentRenderers } from "./content-renderers.js";
import type { ModuleMetadataCache } from "./module-cache.js";

/** A failed lookup answers "cannot report" for this long before the next launch (#5698). */
export const CONTENT_RENDERER_FAILURE_BACKOFF_MS = 30_000;

type Declarations = ContentRendererDeclaration[];

// What `brain module list` reads from the brain root: the configuration, the
// package manifest, the lockfiles, and module state and saved settings in
// `settings/<name>.json` (`readModuleSettings`, `packages/core/src/lib/module-settings.ts`).
const ROOT_INPUTS = [
  "brain.config.ts",
  "brain.config.json",
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
];

function stamp(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "-";
  }
}

/**
 * File metadata of the brain root's module inputs, without reading content or
 * launching anything. It only decides whether a request may join a lookup
 * already in flight; the metadata cache decides what is fresh.
 */
export function moduleInputsStamp(root: string): string {
  const parts = ROOT_INPUTS.map((name) => `${name}=${stamp(join(root, name))}`);
  const settings = join(root, "settings");
  parts.push(`settings/=${stamp(settings)}`);
  let names: string[] = [];
  try {
    names = readdirSync(settings)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    // No settings directory: its stamp above records that.
  }
  for (const name of names) parts.push(`settings/${name}=${stamp(join(settings, name))}`);
  return parts.join("\n");
}

/**
 * `/api/status`'s `contentRenderers` (#5698), read through the module metadata
 * cache (`createModuleMetadataCache`, `packages/ui-server/src/brain/module-cache.ts`),
 * which owns freshness: its fingerprint, maximum age and invalidation. This
 * layer adds what a status read needs on top:
 *
 * - one shared lookup at a time, which concurrent requests join, even before
 *   the metadata cache can coalesce a cold read;
 * - the lookup runs on the app's lifetime, never on a requester's signal: a
 *   requester that aborts detaches and gets nothing, and cancels nothing;
 * - a failed lookup backs off for `failureBackoffMs` instead of launching on
 *   every request, and is reported once until a lookup succeeds again.
 */
export function createContentRendererCache(opts: {
  modules: Pick<ModuleMetadataCache, "list">;
  /**
   * The module inputs' stamp (`moduleInputsStamp`). A request joins the lookup
   * in flight only while it is unchanged: an edit on disk, such as
   * `brain module enable` in a turn or a pull, starts a fresh lookup.
   */
  inputs(): string;
  now?(): number;
  failureBackoffMs?: number;
  /** Called for the first failure after a success or boot, not per request or retry. */
  onFailure?(error: unknown): void;
  /** While aborted, a failed lookup is the app closing and is not reported. */
  closing?: AbortSignal;
}): {
  /** The declarations, or undefined when the lookup failed, is backing off or `signal` aborted. */
  get(signal?: AbortSignal): Promise<Declarations | undefined>;
  /** Forget an in-flight lookup and a failure backoff; the next `get` looks up again. */
  invalidate(): void;
} {
  const now = opts.now ?? Date.now;
  const backoffMs = opts.failureBackoffMs ?? CONTENT_RENDERER_FAILURE_BACKOFF_MS;
  let inflight: { inputs: string; run: Promise<Declarations | undefined> } | undefined;
  let failedAt: number | undefined;
  let failing = false;

  function start(): Promise<Declarations | undefined> {
    // No requester signal: the metadata cache's flight is cancelled only when
    // every waiter aborts, and this one never does. The CLI client still ends
    // admission when the app closes.
    // The projection runs inside the guarded chain: a malformed list is a
    // failed lookup, never an unhandled rejection.
    const run: Promise<Declarations | undefined> = opts.modules
      .list()
      .then((result) => declaredContentRenderers(result.enabled))
      .then(
        (declarations) => {
          if (inflight?.run === run) {
            failedAt = undefined;
            failing = false;
          }
          return declarations;
        },
        (error: unknown) => {
          if (inflight?.run === run) {
            failedAt = now();
            if (!failing && !opts.closing?.aborted) opts.onFailure?.(error);
            failing = true;
          }
          return undefined;
        },
      );
    void run.finally(() => {
      if (inflight?.run === run) inflight = undefined;
    });
    return run;
  }

  return {
    async get(signal) {
      // A request that is already gone starts nothing.
      if (signal?.aborted) return undefined;
      if (!inflight && failedAt !== undefined && now() - failedAt < backoffMs) return undefined;
      const inputs = opts.inputs();
      // A lookup that started before an edit to the inputs read the old ones.
      if (inflight?.inputs !== inputs) inflight = { inputs, run: start() };
      const run = inflight.run;
      if (!signal) return run;
      return new Promise((resolve) => {
        const detach = () => resolve(undefined);
        signal.addEventListener("abort", detach, { once: true });
        void run.then((value) => {
          signal.removeEventListener("abort", detach);
          resolve(value);
        });
      });
    },
    invalidate() {
      inflight = undefined;
      failedAt = undefined;
    },
  };
}

/**
 * The module metadata cache the routes, sync and skills invalidate, with every
 * invalidation also ending the renderer lookup and its failure backoff.
 */
export function linkRendererInvalidation(
  metadata: ModuleMetadataCache,
  renderers: { invalidate(): void } | undefined,
): ModuleMetadataCache {
  return {
    ...metadata,
    invalidate(name) {
      metadata.invalidate(name);
      renderers?.invalidate();
    },
    invalidateAll() {
      metadata.invalidateAll();
      renderers?.invalidate();
    },
  };
}
