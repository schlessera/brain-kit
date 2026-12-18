import { createElement } from "react";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import { CenteredSpinner } from "./graph-spinner.js";
import type { GraphCanvasProps } from "./graph-canvas.js";

// The one code-split boundary: sigma + graphology load only when a scene renders.
const GraphCanvasInner = eagerLazyChunk(
  () => import("./graph-canvas.js"),
  () => createElement(CenteredSpinner),
);

function GraphCanvasBoundary(props: GraphCanvasProps) {
  return (
    <LazyChunkBoundary
      label="graph-canvas"
      message="Couldn’t load the graph canvas. Retry when back online."
    >
      <GraphCanvasInner {...props} />
    </LazyChunkBoundary>
  );
}

export const GraphCanvas = Object.assign(GraphCanvasBoundary, {
  preload: GraphCanvasInner.preload,
});
