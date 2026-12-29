// The package types only its synchronous entry. These are the three internal
// steps it uses in 0.10.1. The fixed-scene golden checks their composition.
declare module "graphology-layout-forceatlas2/defaults.js" {
  const settings: Required<import("graphology-layout-forceatlas2").ForceAtlas2Settings>;
  export default settings;
}
declare module "graphology-layout-forceatlas2/iterate.js" {
  export default function iterate(
    settings: import("graphology-layout-forceatlas2").ForceAtlas2Settings,
    nodes: Float32Array,
    edges: Float32Array,
  ): void;
}
declare module "graphology-layout-forceatlas2/helpers.js" {
  import type Graph from "graphology";
  export function graphToByteArrays(
    graph: Graph,
    weight: () => number,
  ): { nodes: Float32Array<ArrayBuffer>; edges: Float32Array<ArrayBuffer> };
  export function assignLayoutChanges(graph: Graph, nodes: Float32Array): void;
}
