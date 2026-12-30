import type Graph from "graphology";
import forceAtlas2, { type ForceAtlas2Settings } from "graphology-layout-forceatlas2";
import defaults from "graphology-layout-forceatlas2/defaults.js";
import { graphToByteArrays, assignLayoutChanges } from "graphology-layout-forceatlas2/helpers.js";
import iterate from "./force-iterate.js";

// Both loops stop at checkpoints inside a pass. Leave room for a
// slower next checkpoint and for input on a busy frame.
export const FORCE_SLICE_MS = 4;
const FRAME_MS = 1000 / 60;

export interface ForceJob {
  nodes: Float32Array<ArrayBuffer>;
  edges: Float32Array<ArrayBuffer>;
  iterations: number;
  settings: Required<ForceAtlas2Settings>;
}

async function workerLayout(
  job: ForceJob,
  url: string,
  signal: AbortSignal,
): Promise<Float32Array | null> {
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const { nodes, edges } = job;
  const length = nodes.length;
  const { promise, resolve } = Promise.withResolvers<Float32Array | null>();
  const stop = () => resolve(null);
  try {
    worker = new Worker(url, { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<unknown>) =>
      resolve(data instanceof Float32Array && data.length === length ? data : null);
    worker.onerror = (event) => {
      event.preventDefault();
      stop();
    };
    worker.onmessageerror = stop;
    signal.addEventListener("abort", stop, { once: true });
    // A valid script at a stale URL might never answer.
    timer = setTimeout(stop, 60_000);
    worker.postMessage(job, [nodes.buffer, edges.buffer]);
    return await promise;
  } catch {
    return null;
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
    worker?.terminate();
  }
}

export function yieldTask() {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return scheduler?.yield?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// A cold batch can take a full frame. Yield continuations can
// otherwise run back to back even then. Give a pending paint a chance before
// posting the next task. Hidden tabs may never receive the frame callback.
async function waitForPaint(signal: AbortSignal) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const frame = requestAnimationFrame(() => resolve());
  const timer = setTimeout(resolve, FRAME_MS);
  const abort = () => resolve();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await promise;
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  }
}

/** The canvas builds a detached graph of unweighted links. Only the iteration
 * loop crosses the worker boundary. A failed transfer must start over from the
 * pristine graph, never from detached buffers or partially advanced speeds. */
export async function layoutForceGraph(
  graph: Graph,
  url: string,
  signal: AbortSignal,
): Promise<"worker" | "fallback" | undefined> {
  if (signal.aborted) return;
  const count = graph.order;
  const makeJob = (): ForceJob => ({
    ...graphToByteArrays(graph, () => 1),
    iterations: count <= 150 ? 300 : count <= 500 ? 150 : 60,
    settings: { ...defaults, ...forceAtlas2.inferSettings(graph), barnesHutOptimize: count > 300 },
  });
  const result = url ? await workerLayout(makeJob(), url, signal) : null;
  if (signal.aborted) return;
  if (result) {
    assignLayoutChanges(graph, result);
    return "worker";
  }
  const { nodes, edges, settings, iterations } = makeJob();
  // Matrix construction and a cold first batch can each fill a frame.
  // Leave the same paint opportunity here as after an over-budget batch.
  if (typeof requestAnimationFrame === "function") {
    await waitForPaint(signal);
    if (signal.aborted) return;
  }
  // A checkpoint can occur after some forces have already been applied.
  // Preserve the tree, cursors and accumulators until that iteration ends.
  // Cancellation discards this job without writing back partial positions.
  let pending: ReturnType<typeof iterate> | undefined;
  for (let i = 0; i < iterations;) {
    await yieldTask();
    if (signal.aborted) return;
    const start = performance.now();
    const until = start + FORCE_SLICE_MS;
    const limit = Math.min(iterations, i + 10);
    do {
      pending ??= iterate(settings, nodes, edges);
      if (pending.next().done) {
        pending = undefined;
        i++;
      }
    } while (i < limit && performance.now() < until);
    if (
      i < iterations &&
      typeof requestAnimationFrame === "function" &&
      performance.now() - start >= FRAME_MS
    ) {
      await waitForPaint(signal);
      if (signal.aborted) return;
    }
  }
  assignLayoutChanges(graph, nodes);
  return "fallback";
}
