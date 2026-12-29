import iterate from "graphology-layout-forceatlas2/iterate.js";
import type { ForceJob } from "./components/graph/lib/force-layout.js";

// Standalone module asset. Keep the renderer and Graphology out of the worker.
if (typeof document === "undefined" && typeof self !== "undefined") {
  self.onmessage = ({ data }: MessageEvent<ForceJob>) => {
    const { settings, iterations, nodes, edges } = data;
    for (let i = 0; i < iterations; i++) iterate(settings, nodes, edges);
    self.postMessage(nodes, { transfer: [nodes.buffer] });
  };
}
