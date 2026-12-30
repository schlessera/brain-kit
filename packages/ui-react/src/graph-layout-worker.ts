import iterate from "graphology-layout-forceatlas2/iterate.js";
import type { ForceJob } from "./components/graph/lib/force-layout.js";

// Standalone module asset. Keep the renderer and Graphology out of the worker.
// Bun also exposes self on its main thread. A server import must not
// install a listener there or keep the importing process alive.
if (
  typeof document === "undefined" &&
  typeof self !== "undefined" &&
  !(globalThis as typeof globalThis & { Bun?: { isMainThread: boolean } }).Bun?.isMainThread
) {
  self.onmessage = ({ data }: MessageEvent<ForceJob>) => {
    const { settings, iterations, nodes, edges } = data;
    for (let i = 0; i < iterations; i++) iterate(settings, nodes, edges);
    self.postMessage(nodes, { transfer: [nodes.buffer] });
  };
}
