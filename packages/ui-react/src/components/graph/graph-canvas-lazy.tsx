import { createElement } from "react";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { CenteredSpinner } from "./graph-spinner.js";

// The one code-split boundary: sigma + graphology load only when a scene renders.
export const GraphCanvas = eagerLazyChunk(
  () => import("./graph-canvas.js"),
  () => createElement(CenteredSpinner),
);
