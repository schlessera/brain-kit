import { eagerLazyChunk } from "./lib/lazy-chunk.js";

/**
 * The two secondary surfaces, loaded on first use.
 *
 * Chat is what the app opens on; the graph (which drags in sigma and
 * graphology) and the activity record are reached from the rail, often never in
 * a given session. Splitting them keeps their code out of the bundle that has
 * to arrive before anything can be shown.
 *
 * Uses `eagerLazyChunk` so each surface reveals immediately when its chunk
 * resolves without waiting through React's Suspense fallback throttle.
 */
const GraphPageLazy = eagerLazyChunk(() =>
  import("./components/graph/graph-page.js").then((m) => ({ default: m.GraphPage })),
);

const ActivityPageLazy = eagerLazyChunk(() =>
  import("./components/activity/activity-page.js").then((m) => ({
    default: m.ActivityPage,
  })),
);

export function GraphPage() {
  return <GraphPageLazy />;
}

export function ActivityPage() {
  return <ActivityPageLazy />;
}
