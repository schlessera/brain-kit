import type { ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";

type HeavyModule = typeof import("./heavy.js");
type HeavyRenderersStatus = "idle" | "loading" | "loaded" | "error";

interface HeavyRenderersSnapshot {
  status: HeavyRenderersStatus;
  version: number;
}

let heavyModule: HeavyModule | null = null;
let heavyPromise: Promise<HeavyModule> | null = null;
let generation = 0;
let snapshot: HeavyRenderersSnapshot = { status: "idle", version: 0 };
const listeners = new Set<() => void>();

function publish(status: HeavyRenderersStatus): void {
  snapshot = { status, version: snapshot.version + 1 };
  for (const listener of listeners) listener();
}

/**
 * Clear the cached heavy-renderer module and loader snapshot (test seam for
 * cross-file and repeated-run isolation in one Bun process). Increments the
 * generation so any stale in-flight load from an earlier test is ignored.
 */
export function resetHeavyRenderers(): void {
  generation++;
  heavyModule = null;
  heavyPromise = null;
  publish("idle");
}

export function subscribeHeavyRenderers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHeavyRenderersSnapshot(): HeavyRenderersSnapshot {
  return snapshot;
}

export function getLoadedHeavyModule(): HeavyModule | null {
  return heavyModule;
}

/**
 * Load `renderers/heavy.ts` once and register its packs on `registry`.
 * Failures clear the in-flight promise and transition the shared snapshot to
 * `"error"` so pending heavy rows surface an alert with a Retry action instead
 * of hanging indefinitely or failing open on raw tool output.
 */
export function loadHeavyRenderers(
  registry: ToolRendererRegistry,
  loader: () => Promise<HeavyModule> = () => import("./heavy.js"),
): Promise<HeavyModule | null> {
  if (heavyModule) {
    heavyModule.registerHeavyRenderers(registry);
    publish("loaded");
    return Promise.resolve(heavyModule);
  }
  if (!heavyPromise) {
    const gen = generation;
    publish("loading");
    heavyPromise = loader().then(
      (mod) => {
        if (gen !== generation) return mod;
        heavyModule = mod;
        mod.registerHeavyRenderers(registry);
        publish("loaded");
        return mod;
      },
      (error: unknown) => {
        if (gen !== generation) throw error;
        heavyPromise = null;
        console.error("[renderers] Failed to load heavy tool renderers.", error);
        publish("error");
        throw error;
      },
    );
  } else {
    const gen = generation;
    void heavyPromise
      .then((mod) => {
        if (gen !== generation) return;
        mod.registerHeavyRenderers(registry);
      })
      .catch(() => {});
  }
  return heavyPromise.catch(() => null);
}
