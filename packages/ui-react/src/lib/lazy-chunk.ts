import {
  createElement,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";

/**
 * A lazy chunk that could not be downloaded. After a deploy, the chunk names
 * the running page knows about no longer exist on the server, so the import
 * rejects (#1377).
 */
export class StaleChunkError extends Error {
  override name = "StaleChunkError";
  constructor(cause: unknown) {
    super("A part of the app could not be downloaded.", { cause });
  }
}

/** One `eagerLazyChunk` surface as the registry sees it. */
export interface RegisteredLazyChunk {
  /** The loader the surface was built with; a test names a chunk by the module it imports. */
  readonly loader: () => Promise<unknown>;
  preload(): Promise<void>;
  isLoaded(): boolean;
}

/**
 * Every `eagerLazyChunk` surface built in this realm, in creation order. It is
 * kept on `globalThis` so a surface built by the published build and one built
 * from source in the same page land in one list. Nothing in the product reads
 * it: browser tests and stories preload from it so that no wait meets a cold
 * chunk (#6552, #6547).
 */
const REGISTRY_KEY = Symbol.for("brain-ui.eager-lazy-chunks");
function registry(): RegisteredLazyChunk[] {
  const realm = globalThis as { [REGISTRY_KEY]?: RegisteredLazyChunk[] };
  return (realm[REGISTRY_KEY] ??= []);
}

/** The surfaces built so far. A module that has not been evaluated yet has not built its surfaces. */
export function registeredLazyChunks(): readonly RegisteredLazyChunk[] {
  return [...registry()];
}

/**
 * Loads every registered surface, and then every surface the loaded modules
 * built in turn, until none is left. A chunk that fails to load is tried once
 * per call and left unloaded (its product path still reports the failure).
 * `skip` leaves a surface cold on purpose.
 */
export async function preloadLazyChunks(
  skip: (chunk: RegisteredLazyChunk) => boolean = () => false,
): Promise<void> {
  const tried = new Set<RegisteredLazyChunk>();
  for (;;) {
    const batch = registry().filter(
      (chunk) => !tried.has(chunk) && !chunk.isLoaded() && !skip(chunk),
    );
    if (batch.length === 0) return;
    for (const chunk of batch) tried.add(chunk);
    await Promise.all(batch.map((chunk) => chunk.preload()));
  }
}

/**
 * Code-split component loader with `StaleChunkError` handling that reveals on
 * the next frame after the chunk resolves rather than waiting through React's
 * Suspense fallback throttle when a panel or view first opens.
 */
export function eagerLazyChunk<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  fallback?: () => ReactNode,
): T & {
  preload(): Promise<void>;
  isLoaded(): boolean;
  subscribe(listener: () => void): () => void;
} {
  let loaded: T | null = null;
  let promise: Promise<T> | null = null;
  const listeners = new Set<() => void>();

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): T | null {
    return loaded;
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function ensure(): Promise<T> {
    if (loaded) return Promise.resolve(loaded);
    if (!promise) {
      promise = load().then(
        (mod) => {
          loaded = mod.default;
          notify();
          return loaded;
        },
        (error: unknown) => {
          promise = null;
          throw new StaleChunkError(error);
        },
      );
    }
    return promise;
  }

  const Wrapper = ((props: Record<string, unknown>) => {
    const resolved = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    const [mountError, setMountError] = useState<StaleChunkError | null>(null);
    useEffect(() => {
      if (resolved) return;
      let live = true;
      ensure().then(
        () => {},
        (error: unknown) => {
          if (live) {
            setMountError(error instanceof StaleChunkError ? error : new StaleChunkError(error));
          }
        },
      );
      return () => {
        live = false;
      };
    }, [resolved]);
    if (mountError) throw mountError;
    if (resolved) return createElement(resolved, props);
    return fallback ? fallback() : null;
  }) as unknown as T & {
    preload(): Promise<void>;
    isLoaded(): boolean;
    subscribe(listener: () => void): () => void;
  };

  Wrapper.preload = (): Promise<void> =>
    ensure().then(
      () => {},
      () => {},
    );
  Wrapper.isLoaded = () => loaded !== null;
  Wrapper.subscribe = subscribe;
  registry().push({ loader: load, preload: Wrapper.preload, isLoaded: Wrapper.isLoaded });
  return Wrapper;
}

// What browsers and bundlers say when a dynamic import fails, for failures
// that did not go through `eagerLazyChunk` (Chrome, Firefox, Safari, Vite's CSS
// preload and webpack-style chunk names).
const CHUNK_MESSAGE =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading (CSS )?chunk [\w-]+ failed/i;

export function isStaleChunk(error: unknown): boolean {
  if (error instanceof StaleChunkError) return true;
  return error instanceof Error && CHUNK_MESSAGE.test(error.message);
}

/** The `sessionStorage` key holding when the last stale-chunk reload started. */
export const RELOAD_MARKER_KEY = "brain-ui:stale-chunk-reload";
/** An automatic reload within this long of the last one would be a loop. */
export const RELOAD_LOOP_MS = 120_000;

/**
 * The marker's timestamp, `null` when there is none, or `"unreadable"` when
 * storage throws. Unreadable storage counts as a fresh marker: fail safe.
 */
export function readReloadMarker(
  storage: Pick<Storage, "getItem"> | null | undefined,
): number | null | "unreadable" {
  try {
    if (!storage) return "unreadable";
    const value = storage.getItem(RELOAD_MARKER_KEY);
    if (value === null) return null;
    const at = Number(value);
    return Number.isFinite(at) ? at : null;
  } catch {
    return "unreadable";
  }
}

/** Record that a reload is about to start. Never throws. */
export function markReload(
  storage: Pick<Storage, "setItem"> | null | undefined,
  now = Date.now(),
): void {
  try {
    storage?.setItem(RELOAD_MARKER_KEY, String(now));
  } catch {
    /* the marker is best effort */
  }
}

export type StaleChunkDecision = "auto" | "manual" | "held" | "looped" | "offline";

/**
 * What a stale-chunk fallback does. Offline wins (a reload cannot fetch
 * anything), then a fresh marker (the last reload did not help), then
 * unsaved work (a reload would lose it), then unreadable storage (a loop
 * could not be detected, so a tap decides); otherwise it reloads by itself.
 */
export function staleChunkReloadDecision({
  online,
  held,
  marker,
  now,
}: {
  online: boolean;
  held: boolean;
  marker: number | null | "unreadable";
  now: number;
}): StaleChunkDecision {
  if (!online) return "offline";
  if (marker !== null && marker !== "unreadable" && now - marker < RELOAD_LOOP_MS) return "looped";
  if (held) return "held";
  if (marker === "unreadable") return "manual";
  return "auto";
}
