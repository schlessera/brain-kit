import { discoveryLayout, discoveryRootIdentity } from "../../lib/discovery-layout.js";
/**
 * The rendering seam: only this canvas imports Sigma and builds Graphology
 * graphs. The worker runs upstream ForceAtlas2. The fallback can suspend
 * the same arithmetic within a pass. Callers pass renderer-agnostic data.
 *
 * Loaded via React.lazy from graph-page, so sigma lands in its own chunk and
 * the main bundle stays untouched.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import Graph from "graphology";
import Sigma from "sigma";
import {
  EdgeArrowProgram,
  NodeCircleProgram,
  type NodeHoverDrawingFunction,
  type NodeLabelDrawingFunction,
} from "sigma/rendering";
import {
  colorToArray,
  createNormalizationFunction,
  floatColor,
  graphExtent,
  matrixFromCamera,
} from "sigma/utils";
import type { NodeDisplayData } from "sigma/types";
import { FORCE_SLICE_MS, layoutForceGraph, yieldTask } from "./lib/force-layout.js";
import { useBrainConfig } from "../../root-context.js";
import type {
  GraphEdgePayload,
  GraphNodePayload,
  GraphSubgraphResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  graphLabelSize,
  graphLabelBudget,
  labelSet,
  mixColors,
  radialLayout,
  type SizeBy,
} from "../../lib/graph-helpers.js";
import { useGraphTheme, type GraphTheme } from "./use-graph-theme.js";
import { separateNodes, separationPasses } from "./lib/separate-nodes.js";
import { graphNodeSizes } from "./lib/node-size-scale.js";

/** The border is part of each WebGL disc, including the hover layer and picking. */
function outlinedNodeProgram(background: () => string) {
  return class OutlinedNodeProgram extends NodeCircleProgram {
    private cachedBg = "";
    private cachedBgFloat = 0;
    private cachedBgRgba: [number, number, number, number] = [0, 0, 0, 254];

    override getDefinition(): ReturnType<NodeCircleProgram["getDefinition"]> {
      const definition = super.getDefinition();
      return {
        ...definition,
        ATTRIBUTES: [
          ...definition.ATTRIBUTES,
          {
            name: "a_outline",
            size: 4,
            type: WebGLRenderingContext.UNSIGNED_BYTE,
            normalized: true,
          },
        ],
        VERTEX_SHADER_SOURCE: definition.VERTEX_SHADER_SOURCE.replace(
          "varying vec4 v_color;",
          "varying vec4 v_color;\nattribute vec4 a_outline;\nvarying vec4 v_outline;",
        ).replace(
          "v_color.a *= bias;",
          "v_color.a *= bias;\nv_outline = a_outline;\nv_outline.a *= bias;",
        ),
        FRAGMENT_SHADER_SOURCE: `
precision highp float;
varying vec4 v_color;
varying vec4 v_outline;
varying vec2 v_diffVector;
varying float v_radius;
uniform float u_correctionRatio;
void main() {
  float inset = v_radius - length(v_diffVector);
  float aa = u_correctionRatio * 2.0;
  #ifdef PICKING_MODE
  gl_FragColor = inset < 0.0 ? vec4(0.0) : v_color;
  #else
  float border = min(aa * 1.25, v_radius * 0.24);
  vec4 color = mix(v_outline, v_color, smoothstep(border, border + aa * 0.5, inset));
  gl_FragColor = color * smoothstep(0.0, aa, inset);
  #endif
}`,
      };
    }
    override processVisibleItem(
      nodeIndex: number,
      startIndex: number,
      data: NodeDisplayData,
    ): void {
      super.processVisibleItem(nodeIndex, startIndex, data);
      const opacity =
        (data as NodeDisplayData & { expansionOpacity?: number }).expansionOpacity ?? 1;
      const color = background();
      if (color !== this.cachedBg) {
        this.cachedBg = color;
        this.cachedBgFloat = floatColor(color);
        this.cachedBgRgba = colorToArray(color);
      }
      if (opacity >= 1) {
        this.array[startIndex + 5] = this.cachedBgFloat;
      } else {
        const [r, g, b, a] = this.cachedBgRgba;
        this.array[startIndex + 5] = floatColor(`rgba(${r},${g},${b},${(a / 254) * opacity})`);
      }
    }
  };
}

type LabelBox = { left: number; top: number; right: number; bottom: number };

export interface GraphCanvasProps {
  data: GraphSubgraphResponse;
  layout: "fixed" | "radial" | "force";
  selectedId: number | null;
  hoveredId: number | null;
  matchIds: ReadonlySet<number>;
  sizeBy?: SizeBy;
  /** Radial mode: draw this many distance rings (with hop labels) under the graph. */
  rings?: number;
  /** Root/depth/filter identity; data-only updates keep the camera. */
  sceneKey?: string;
  /** Applied deliberate expansion identity; refetch/reset results leave this null. */
  expansionTransition?: number | null;
  /** Mode-specific node color (community, distance, …). */
  nodeColor: (node: GraphNodePayload) => string;
  /** Optional per-edge color override (e.g. backlinks into the local center). */
  edgeColor?: (edge: GraphEdgePayload) => string | undefined;
  onSelect: (id: number | null) => void;
  onHover: (id: number | null) => void;
}

// Sigma silently drops a missing hover on setGraph. Its reducers and the
// page must agree about both IDs, including clicks on the outgoing scene.
function focusForGraph(graph: Graph, ids: Pick<GraphCanvasProps, "selectedId" | "hoveredId">) {
  const present = (id: number | null) => (id !== null && graph.hasNode(String(id)) ? id : null);
  const selectedId = present(ids.selectedId);
  const hoveredId = present(ids.hoveredId);
  const active = hoveredId ?? selectedId;
  const neighborsOfActive = new Set<string>();
  if (active !== null) {
    const key = String(active);
    neighborsOfActive.add(key);
    graph.forEachNeighbor(key, (n) => neighborsOfActive.add(n));
  }
  return { selectedId, hoveredId, neighborsOfActive };
}

const resetCamera = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
type LabelIds = Pick<GraphCanvasProps, "selectedId" | "hoveredId" | "matchIds">;

function sameProjection(
  renderer: Sigma,
  selection: ReturnType<typeof selectLabels>,
  ids: LabelIds,
) {
  const { width, height } = renderer.getDimensions();
  return (
    width === selection.viewport.width &&
    height === selection.viewport.height &&
    renderer.getCamera().hasState(selection.camera) &&
    selection.selectedId === ids.selectedId &&
    selection.hoveredId === ids.hoveredId &&
    // A new scene computes its matches again, often to the same set.
    (selection.matchIds === ids.matchIds ||
      (selection.matchIds.size === ids.matchIds.size &&
        [...ids.matchIds].every((id) => selection.matchIds.has(id))))
  );
}

function selectLabels(
  renderer: Sigma,
  graph: Graph,
  data: GraphSubgraphResponse,
  layout: GraphCanvasProps["layout"],
  { selectedId, hoveredId, matchIds }: LabelIds,
  extent?: ReturnType<typeof graphExtent>,
) {
  const viewport = renderer.getDimensions();
  const camera = renderer.getCamera().getState();
  const labelSize = graphLabelSize(viewport.width, viewport.height);
  const focus = focusForGraph(graph, { selectedId, hoveredId });
  const active = focus.hoveredId ?? focus.selectedId;
  // Sigma's graphToViewport uses the last rendered graph's extent. Use
  // its own normalization and matrix functions for the incoming scene.
  const normalize = extent && createNormalizationFunction(extent);
  const projection =
    layout === "force"
      ? {
          matrix: matrixFromCamera(
            camera,
            viewport,
            extent
              ? {
                  width: extent.x[1] - extent.x[0] || 1,
                  height: extent.y[1] - extent.y[0] || 1,
                }
              : renderer.getGraphDimensions(),
            renderer.getStagePadding(),
          ),
        }
      : { viewportDimensions: viewport };
  const visible = data.nodes.filter((node) => {
    const key = String(node.id);
    if (active !== null && !focus.neighborsOfActive.has(key)) return false;
    if (!graph.hasNode(key)) return false;
    const point = {
      x: graph.getNodeAttribute(key, "x") as number,
      y: graph.getNodeAttribute(key, "y") as number,
    };
    const position = normalize
      ? renderer.framedGraphToViewport(normalize(point), projection)
      : renderer.graphToViewport(point, projection);
    return (
      position.x >= 0 &&
      position.x <= viewport.width &&
      position.y >= 0 &&
      position.y <= viewport.height
    );
  });
  // Focus spends label space exclusively on its neighborhood and tries
  // every visible neighbor. Collision filtering determines what fits.
  const limit = active === null ? graphLabelBudget(viewport, labelSize) : visible.length;
  const forced = labelSet({
    nodes: visible,
    selectedId: focus.selectedId,
    hoveredId: focus.hoveredId,
    matchIds,
    viewport,
    labelSize,
    focusedIds: active === null ? undefined : new Set([...focus.neighborsOfActive].map(Number)),
  });
  return {
    graph,
    viewport,
    camera,
    selectedId,
    hoveredId,
    matchIds,
    focus,
    labelSize,
    limit,
    forced,
  };
}

function displayNodeSize(
  node: GraphNodePayload,
  sizes: ReadonlyMap<number, number>,
  count: number,
  width: number,
  height: number,
): number {
  const scale = Math.min(
    1,
    Math.max(0.35, (Math.min(width, height) - 80) / Math.sqrt(Math.max(1, count) * 600)),
  );
  return (sizes.get(node.id) ?? 4) * scale;
}

function separateGraphNodes(
  graph: Graph,
  width: number,
  height: number,
  attractLinked = true,
): void {
  const positioned = graph.nodes().map((id) => ({
    id,
    x: graph.getNodeAttribute(id, "x") as number,
    y: graph.getNodeAttribute(id, "y") as number,
    size: graph.getNodeAttribute(id, "size") as number,
    community: graph.getNodeAttribute(id, "community") as number | undefined,
  }));
  const links = graph
    .edges()
    .map((edge) => ({ source: graph.source(edge), target: graph.target(edge) }));
  for (const node of separateNodes(positioned, width, height, 0.5, links, attractLinked)) {
    graph.mergeNodeAttributes(node.id, { x: node.x, y: node.y });
  }
}

function separateDisplayedNodes(renderer: Sigma, attractLinked = true): void {
  const { width, height } = renderer.getDimensions();
  separateGraphNodes(renderer.getGraph(), width, height, attractLinked);
}

/**
 * Node label drawer: sigma's default fillText plus a thin round-joined
 * stroke in `outline` underneath, so labels stay legible where they cross
 * nodes, edges, or each other. Geometry matches sigma 3.0.x's
 * drawDiscNodeLabel (x + size + 3, vertically centered on the node).
 */
function makeDrawNodeLabel(
  theme: GraphTheme,
  outline?: string,
  boxes?: LabelBox[],
  limit?: { current: number },
  viewport?: { current: { width: number; height: number } },
): NodeLabelDrawingFunction {
  const measureCache = new Map<string, { text: string; width: number }>();
  return (context, data, settings) => {
    if (!data.label) return;
    if (boxes && boxes.length >= (limit?.current ?? Infinity)) return;
    const size = settings.labelSize;
    const font = `${settings.labelWeight} ${size}px ${settings.labelFont}`;
    context.font = font;
    let text = data.label;
    let width = 0;
    if (boxes) {
      const cacheKey = `${font}\0${text}`;
      let measured = measureCache.get(cacheKey);
      if (!measured) {
        let w = context.measureText(text).width;
        if (w > 180) {
          let lo = 1;
          let hi = text.length;
          while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (context.measureText(text.slice(0, mid)).width <= 180) lo = mid;
            else hi = mid - 1;
          }
          text = `${text.slice(0, lo).trimEnd()}…`;
          w = context.measureText(text).width;
        }
        measured = { text, width: w };
        if (measureCache.size >= 500) measureCache.clear();
        measureCache.set(cacheKey, measured);
      }
      text = measured.text;
      width = measured.width;
    }
    let x = data.x + data.size + 3;
    let y = data.y + size / 3;
    if (boxes) {
      const viewportWidth = viewport?.current.width || context.canvas.clientWidth;
      const viewportHeight = viewport?.current.height || context.canvas.clientHeight;
      const placements = [
        { x, y },
        { x: data.x - data.size - 3 - width, y },
        { x: data.x - width / 2, y: data.y - data.size - 5 },
        { x: data.x - width / 2, y: data.y + data.size + size + 5 },
      ];
      let chosen: { x: number; y: number } | undefined;
      for (let p = 0; p < placements.length; p++) {
        const position = placements[p]!;
        const left = position.x - 3;
        const top = position.y - size - 3;
        const right = position.x + width + 3;
        const bottom = position.y + 4;
        if (left < 4 || right > viewportWidth - 4 || top < 4 || bottom > viewportHeight - 4)
          continue;
        let overlaps = false;
        for (let b = 0; b < boxes.length; b++) {
          const other = boxes[b]!;
          if (
            left < other.right &&
            right > other.left &&
            top < other.bottom &&
            bottom > other.top
          ) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) continue;
        boxes.push({ left, top, right, bottom });
        chosen = position;
        break;
      }
      if (!chosen) return;
      ({ x, y } = chosen);
    }
    context.strokeStyle = outline ?? theme.background;
    context.lineWidth = 3;
    context.lineJoin = "round";
    context.strokeText(text, x, y);
    context.fillStyle = settings.labelColor.color ?? theme.label;
    context.fillText(text, x, y);
  };
}

/**
 * Hover/selected label drawer. Sigma's default draws the plate in hardcoded
 * #FFF — invisible under our near-white label text on a dark theme. Same
 * plate geometry (rounded box grown out of the node circle), but filled with
 * the overlay surface token, edged with the border token, and the label drawn
 * light with its outline in the plate color so it reads as solid text.
 */
function makeDrawNodeHover(theme: GraphTheme): NodeHoverDrawingFunction {
  const drawLabel = makeDrawNodeLabel(theme, theme.surfaceOverlay);
  return (context, data, settings) => {
    const size = settings.labelSize;
    context.font = `${settings.labelWeight} ${size}px ${settings.labelFont}`;
    context.fillStyle = theme.surfaceOverlay;
    context.strokeStyle = theme.edge;
    context.lineWidth = 1;
    context.shadowOffsetX = 0;
    context.shadowOffsetY = 0;
    context.shadowBlur = 8;
    context.shadowColor = "#000";
    const PADDING = 2;
    if (typeof data.label === "string") {
      const textWidth = context.measureText(data.label).width;
      const boxWidth = Math.round(textWidth + 5);
      const boxHeight = Math.round(size + 2 * PADDING);
      const radius = Math.max(data.size, size / 2) + PADDING;
      const angleRadian = Math.asin(boxHeight / 2 / radius);
      const xDelta = Math.sqrt(Math.abs(radius ** 2 - (boxHeight / 2) ** 2));
      context.beginPath();
      context.moveTo(data.x + xDelta, data.y + boxHeight / 2);
      context.lineTo(data.x + radius + boxWidth, data.y + boxHeight / 2);
      context.lineTo(data.x + radius + boxWidth, data.y - boxHeight / 2);
      context.lineTo(data.x + xDelta, data.y - boxHeight / 2);
      context.arc(data.x, data.y, radius, angleRadian, -angleRadian);
      context.closePath();
      context.fill();
      context.shadowBlur = 0;
      context.stroke();
    } else {
      context.beginPath();
      context.arc(data.x, data.y, data.size + PADDING, 0, Math.PI * 2);
      context.closePath();
      context.fill();
      context.shadowBlur = 0;
    }
    drawLabel(context, data, settings);
  };
}

// Sigma otherwise compiles all shaders, resizes all layers and renders an
// empty graph synchronously in its constructor. Force scenes are detached
// during setup, so install the real programs before publishing any nodes.
class EmptyProgram {
  drawLabel = undefined;
  drawHover = undefined;
  reallocate() {}
  process() {}
  render() {}
  kill() {}
}

class SceneRenderer extends Sigma {
  private opening?: AbortSignal;
  private queued = false;

  constructor(...args: ConstructorParameters<typeof Sigma>) {
    super(...args);
    this.on("beforeRender", () => {
      this.queued = false;
    });
  }

  private get waitingForDraw() {
    return this.opening && !this.opening.aborted;
  }

  // Sigma's setGraph calls refresh, which normally rebuilds both attribute
  // caches and immediately processes and draws the entire graph. On opening
  // there is no previous scene to keep interactive. Build the caches now,
  // then let the caller draw them in a separate, cancellable task. Leave
  // replacements synchronous so picking always matches the visible graph.
  async indexOpening(graph: Graph, signal: AbortSignal) {
    this.opening = signal;
    try {
      // A drag or resize may already have scheduled a render. Sigma
      // cancels that frame on a synchronous refresh. Drain it against
      // the empty graph before installing the still-cancellable one.
      if (this.queued) super.refresh({ partialGraph: {}, skipIndexation: true });
      this.setGraph(graph);
      await yieldTask();
    } finally {
      if (this.opening === signal) this.opening = undefined;
    }
  }
  override refresh(options?: Parameters<Sigma["refresh"]>[0]) {
    return super.refresh(this.waitingForDraw ? { ...options, schedule: true } : options);
  }
  override scheduleRender() {
    // The opening already owns a continuation, including on hidden tabs.
    if (this.waitingForDraw) return this;
    this.queued = true;
    return super.scheduleRender();
  }
}

class ForceRenderer extends SceneRenderer {
  private ready = false;

  // Sigma's constructor creates layers in stacking order and ignores the
  // returned context. Reserve each canvas there, but give each GL driver
  // call its own task. No program can use a layer until prepare completes.
  // These hooks run during super(), before subclass field initializers.
  declare private initialContext: WebGLRenderingContext;
  declare private layers: (() => void)[];
  override createWebGLContext(id: string, options?: Parameters<Sigma["createWebGLContext"]>[1]) {
    if (this.ready) return super.createWebGLContext(id, options);
    if (!this.initialContext) {
      this.layers = [];
      this.initialContext = super.createWebGLContext(id, options);
    } else {
      const canvas = this.createCanvas(id);
      this.layers.push(() => super.createWebGLContext(id, { canvas, picking: options?.picking }));
    }
    return this.initialContext;
  }

  override resize(force?: boolean) {
    return this.ready ? super.resize(force) : this;
  }
  override refresh(options?: Parameters<Sigma["refresh"]>[0]) {
    return this.ready ? super.refresh(options) : this;
  }
  override scheduleRender() {
    return this.ready ? super.scheduleRender() : this;
  }

  async prepare(nodeProgram: ReturnType<typeof outlinedNodeProgram>, signal: AbortSignal) {
    for (const create of this.layers) {
      await yieldTask();
      if (signal.aborted) return;
      create();
    }
    this.layers = [];
    await yieldTask();
    if (signal.aborted) return;
    super.resize();
    await yieldTask();
    if (signal.aborted) return;
    // Sigma constructs the regular, picking and hover programs together.
    // Compile the hover shaders in their own task. Sigma owns the program
    // and may kill it before that task, but cannot draw until ready.
    let prepareHover: () => void;
    const scheduleHover = (create: () => void) => {
      if (this.ready) create();
      else prepareHover = create;
    };
    class HoverProgram {
      drawLabel = undefined;
      drawHover = undefined;
      private hover?: InstanceType<typeof nodeProgram>;
      constructor(...args: ConstructorParameters<typeof nodeProgram>) {
        scheduleHover(() => {
          this.hover = new nodeProgram(...args);
        });
      }
      reallocate(capacity: number) {
        this.hover!.reallocate(capacity);
      }
      process(index: number, offset: number, data: NodeDisplayData) {
        this.hover!.process(index, offset, data);
      }
      render(params: Parameters<NodeCircleProgram["render"]>[0]) {
        this.hover!.render(params);
      }
      kill() {
        this.hover?.kill();
      }
    }
    this.setSettings({
      nodeProgramClasses: { circle: nodeProgram },
      nodeHoverProgramClasses: { circle: HoverProgram },
    });
    await yieldTask();
    if (signal.aborted) return;
    prepareHover!();
    await yieldTask();
    if (signal.aborted) return;
    this.setSetting("edgeProgramClasses", { arrow: EdgeArrowProgram });
    await yieldTask();
    if (signal.aborted) return;
    this.ready = true;
    this.refresh();
  }
}

export default function GraphCanvas({
  data,
  layout,
  selectedId,
  hoveredId,
  matchIds,
  sizeBy = "degree",
  rings = 0,
  sceneKey,
  expansionTransition,
  nodeColor,
  edgeColor,
  onSelect,
  onHover,
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const radialRoot = useRef<string | null>(null);
  const ringCanvasRef = useRef<HTMLCanvasElement>(null);
  const sigmaRef = useRef<SceneRenderer | null>(null);
  const needsForceLayout = layout === "force" && data.nodes.length > 2;
  const [ready, setReady] = useState(!needsForceLayout);
  const [mount, setMount] = useState(ready);
  const theme = useGraphTheme();
  const { graphLayoutWorkerUrl = "" } = useBrainConfig();
  const [forceRevision, setForceRevision] = useState(0);
  const pendingForce = useRef(false);
  const sizes = useMemo(() => graphNodeSizes(data.nodes, sizeBy), [data.nodes, sizeBy]);
  const appliedSizes = useRef(sizes);
  const publishedLabels = useRef<
    (ReturnType<typeof selectLabels> & { sizes: typeof sizes }) | null
  >(null);
  // What is drawn now, and the labels last picked for it. Props already
  // describe the incoming scene while a force layout is pending.
  const shownScene = useRef<{
    graph: Graph;
    data: GraphSubgraphResponse;
    layout: GraphCanvasProps["layout"];
  } | null>(null);
  const shownLabels = useRef<ReturnType<typeof selectLabels> | null>(null);
  // The reducers are registered once at mount and read the theme through this
  // ref, so a theme switch recolours the fade and the selection without
  // re-instantiating sigma.
  const themeRef = useRef(theme);
  const appliedThemeRef = useRef(theme);
  const lastBuiltStyleRef = useRef<{
    data: GraphSubgraphResponse;
    layout: GraphCanvasProps["layout"];
    sceneKey: GraphCanvasProps["sceneKey"];
    nodeColor: GraphCanvasProps["nodeColor"];
    edgeColor: GraphCanvasProps["edgeColor"];
    sizes: ReadonlyMap<number, number>;
    theme: GraphTheme;
  } | null>(null);
  const labelBoxes = useRef<LabelBox[]>([]);
  const labelLimit = useRef(20);
  const viewportRef = useRef({ width: 0, height: 0 });
  themeRef.current = theme;
  const ringCount = layout === "radial" ? rings : 0;

  // State the reducers read without re-instantiating sigma.
  const interactionRef = useRef({
    selectedId,
    hoveredId,
    matchIds,
    forced: new Set<number>(),
    neighborsOfActive: new Set<string>(),
  });

  // Latest callbacks for the event handlers registered once at mount.
  const callbacksRef = useRef({ onSelect, onHover, selectedId, hoveredId, matchIds });
  callbacksRef.current = { onSelect, onHover, selectedId, hoveredId, matchIds };

  // First render the page shell, then start WebGL in a separate task.
  useEffect(() => {
    if (mount) return;
    const controller = new AbortController();
    void yieldTask().then(() => {
      if (!controller.signal.aborted) setMount(true);
    });
    return () => controller.abort();
  }, [mount]);

  // Mount sigma once.
  useEffect(() => {
    if (!mount) return;
    const container = containerRef.current;
    if (!container) return;
    const graph = new Graph({ type: "directed", multi: false });
    const nodeProgram = outlinedNodeProgram(() => themeRef.current.background);
    const Renderer = ready ? SceneRenderer : ForceRenderer;
    const renderer = new Renderer(graph, container, {
      allowInvalidContainer: true,
      renderLabels: true,
      labelFont: "Plus Jakarta Sans, system-ui, sans-serif",
      labelSize: graphLabelSize(container.clientWidth, container.clientHeight),
      labelColor: { color: theme.label },
      labelRenderedSizeThreshold: Infinity,
      defaultDrawNodeLabel: makeDrawNodeLabel(
        theme,
        undefined,
        labelBoxes.current,
        labelLimit,
        viewportRef,
      ),
      defaultDrawNodeHover: makeDrawNodeHover(theme),
      nodeProgramClasses: { circle: ready ? nodeProgram : EmptyProgram },
      edgeProgramClasses: ready
        ? { arrow: EdgeArrowProgram }
        : { arrow: EmptyProgram, line: EmptyProgram },
      defaultEdgeType: "arrow",
      minEdgeThickness: 0,
      minCameraRatio: 0.05,
      maxCameraRatio: 6,
      stagePadding: 40,
      zIndex: true,
      nodeReducer: (node, attrs) => {
        // Sigma shallow-copies node attributes before invoking nodeReducer,
        // so mutating `attrs` avoids per-node object allocations on refresh.
        const id = Number(node);
        const s = interactionRef.current;
        const theme = themeRef.current;
        const active = s.hoveredId ?? s.selectedId;
        const out = attrs as typeof attrs & {
          forceLabel?: boolean;
          zIndex?: number;
        };
        out.forceLabel = s.forced.has(id);
        if (s.matchIds.size > 0 && s.matchIds.has(id)) {
          out.color = theme.nodeSelected;
          out.zIndex = 2;
        }
        if (id === active) {
          out.color = theme.nodeSelected;
          out.highlighted = true;
          out.zIndex = 3;
        } else if (active !== null && !s.neighborsOfActive.has(node)) {
          // Fade everything not adjacent to the active node.
          out.color = theme.edge;
          out.label = undefined;
          out.forceLabel = false;
        } else if (active === null && s.matchIds.size > 0 && !s.matchIds.has(id)) {
          // Search highlight: non-matches recede at half the hover fade, so
          // the amber matches pop without the rest of the scene vanishing.
          out.color = mixColors((attrs.color as string) ?? theme.node, theme.edge, 0.5);
        }
        const opacity = (attrs.expansionOpacity as number | undefined) ?? 1;
        if (opacity < 1) {
          const [r, g, b, a] = colorToArray(out.color as string);
          out.color = `rgba(${r},${g},${b},${(a / 254) * opacity})`;
          out.label = undefined;
          out.forceLabel = false;
        }
        return out;
      },
      edgeReducer: (edge, attrs) => {
        const s = interactionRef.current;
        const active = s.hoveredId ?? s.selectedId;
        if (active === null) return attrs;
        const theme = themeRef.current;
        const out = attrs as typeof attrs & { hidden?: boolean };
        const g = sigmaRef.current?.getGraph();
        if (g) {
          const activeKey = String(active);
          const touchesActive = g.source(edge) === activeKey || g.target(edge) === activeKey;
          if (touchesActive) {
            out.color = theme.edgeHighlight;
            out.size = ((attrs.size as number | undefined) ?? 1) * 1.5;
          } else {
            out.hidden = true;
          }
        }
        return out;
      },
    });
    renderer.on("beforeRender", () => {
      labelBoxes.current.length = 0;
      viewportRef.current = renderer.getDimensions();
    });

    // Camera gestures (mouse-drag pan, touch pan/pinch/rotate) sweep nodes
    // under a pointer that isn't "pointing" at them, and sigma re-derives
    // hover on every move — so without a gate, dragging flickers random nodes
    // in and out of the hover fade. Clicks/taps are already drag-suppressed by
    // sigma itself (draggedEventsTolerance / tapMoveTolerance); hover is not.
    // Gate: button held or a touch in progress means the pointer is steering
    // the camera, and mouse isMoving lingers for sigma's dragTimeout after
    // release, absorbing the tail of the gesture.
    const mouseCaptor = renderer.getMouseCaptor();
    const touchCaptor = renderer.getTouchCaptor();
    const isCameraGesture = () =>
      mouseCaptor.isMouseDown ||
      mouseCaptor.isMoving ||
      touchCaptor.isMoving ||
      touchCaptor.touchMode > 0;

    renderer.on("clickNode", ({ node }) => callbacksRef.current.onSelect(Number(node)));
    renderer.on("clickStage", () => callbacksRef.current.onSelect(null));
    renderer.on("enterNode", ({ node }) => {
      if (isCameraGesture()) return;
      callbacksRef.current.onHover(Number(node));
    });
    renderer.on("leaveNode", () => callbacksRef.current.onHover(null));

    // A gesture that starts while a node is already hovered must drop that
    // hover too, or the fade chases a stale node across the whole drag.
    const clearHoverDuringGesture = () => {
      if (isCameraGesture()) callbacksRef.current.onHover(null);
    };
    mouseCaptor.on("mousemovebody", clearHoverDuringGesture);
    touchCaptor.on("touchmovebody", clearHoverDuringGesture);

    const controller = new AbortController();
    if (renderer instanceof ForceRenderer) {
      // The captors must not pick against partially initialized layers.
      mouseCaptor.container.style.pointerEvents = "none";
      void renderer
        .prepare(nodeProgram, controller.signal)
        .then(() => {
          if (controller.signal.aborted) return;
          mouseCaptor.container.style.pointerEvents = "";
          sigmaRef.current = renderer;
          setReady(true);
        })
        .catch((error) => {
          if (!controller.signal.aborted)
            setReady(() => {
              throw error;
            });
        });
    } else sigmaRef.current = renderer;
    appliedThemeRef.current = theme;
    return () => {
      controller.abort();
      renderer.kill();
      sigmaRef.current = null;
      shownScene.current = null;
      lastBuiltStyleRef.current = null;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- mount Sigma once; the theme effect below swaps theme settings in place when theme changes.
  }, [mount]);

  // A theme switch re-applies the colours sigma was configured with — the
  // label ink and the two label drawers — in place. Node and edge colours
  // follow through the restyle effect, whose `nodeColor` and `theme` change
  // with it; the reducers read `themeRef`.
  useEffect(() => {
    const renderer = sigmaRef.current;
    if (!renderer || appliedThemeRef.current === theme) return;
    appliedThemeRef.current = theme;
    renderer.setSettings({
      labelColor: { color: theme.label },
      defaultDrawNodeLabel: makeDrawNodeLabel(
        theme,
        undefined,
        labelBoxes.current,
        labelLimit,
        viewportRef,
      ),
      defaultDrawNodeHover: makeDrawNodeHover(theme),
    });
    renderer.refresh({ skipIndexation: true });
  }, [ready, theme]);

  // (Re)build the graph when the scene changes.
  useEffect(() => {
    const renderer = sigmaRef.current;
    if (!renderer) return;
    const built = lastBuiltStyleRef.current;
    if (
      built &&
      built.data === data &&
      built.layout === layout &&
      built.sceneKey === sceneKey &&
      built.nodeColor === nodeColor &&
      built.edgeColor === edgeColor &&
      built.sizes === sizes &&
      built.theme === theme
    ) {
      return;
    }
    lastBuiltStyleRef.current = null;
    if (!needsForceLayout) return prepareScene(renderer).buildImmediately();

    // React may run this effect in the same task as the page update. Leave
    // that task before reading survivor positions or preparing nodes and edges.
    pendingForce.current = true;
    const controller = new AbortController();
    const { signal } = controller;
    void yieldTask()
      .then(() => {
        if (!signal.aborted) return prepareScene(renderer).buildForceScene(signal);
      })
      .catch((error) => {
        if (signal.aborted) return;
        pendingForce.current = false;
        // Report asynchronous failures through the canvas error boundary,
        // just as for renderer setup and the synchronous layouts.
        setForceRevision(() => {
          throw error;
        });
      });
    return () => {
      controller.abort();
      pendingForce.current = false;
    };
    // Styling props (nodeColor/edgeColor/sizeBy) are deliberately NOT deps:
    // the restyle effect below reapplies them in place, so a display-only
    // change never re-runs layout or resets the camera. The transition belongs
    // to this data update; clearing a notice/loading state does not rebuild it.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- restyle effect applies display-only props in place without re-running layout or resetting the camera.
  }, [ready, data, layout, sceneKey, graphLayoutWorkerUrl]);

  function installLabels(renderer: Sigma, selection: ReturnType<typeof selectLabels>) {
    const { labelSize, limit, forced, focus, matchIds } = selection;
    if (renderer.getSetting("labelSize") !== labelSize) renderer.setSetting("labelSize", labelSize);
    labelLimit.current = limit;
    shownLabels.current = selection;
    Object.assign(interactionRef.current, focus, { matchIds, forced });
  }

  function prepareScene(renderer: SceneRenderer) {
    const current = renderer.getGraph();
    // Inserting every force-layout node and edge into the live graph would
    // schedule a Sigma refresh per item. Publish the detached scene once.
    const graph = needsForceLayout ? new Graph({ type: "directed", multi: false }) : current;
    const identity = JSON.stringify([sceneKey ?? null, discoveryRootIdentity(data.nodes)]);
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const animate =
      layout === "radial" &&
      expansionTransition !== null &&
      expansionTransition !== undefined &&
      radialRoot.current === identity &&
      graph.order > 0 &&
      !motion.matches;

    // Keep positions of survivors so expansion merges don't reshuffle the scene.
    const previous = new Map<string, { x: number; y: number }>();
    current.forEachNode((node, attrs) =>
      previous.set(node, { x: attrs.x as number, y: attrs.y as number }),
    );
    // Keep the published graph intact until its replacement is complete.
    // A superseding update must seed from the same visible survivors.
    if (graph === current) current.clear();

    const radial = layout === "radial" ? radialLayout(data.nodes, 1, data.edges) : null;
    const targets = new Map<string, { x: number; y: number }>();

    const dims = renderer.getDimensions();
    const containerWidth = dims.width || containerRef.current!.clientWidth;
    const containerHeight = dims.height || containerRef.current!.clientHeight;
    const nodeCount = data.nodes.length;

    // Compute initial positions, force layout, and node separation on plain
    // arrays / a detached graph before inserting into Sigma's live graph so
    // Sigma's Graphology listeners do not fire on intermediate coordinates.
    const preparedNodes: Array<{
      id: string;
      x: number;
      y: number;
      size: number;
      color: string;
      label: string;
      community: number | undefined;
    }> = new Array(nodeCount);
    const nodeIndex = new Map<string, number>();

    for (let i = 0; i < nodeCount; i++) {
      const node = data.nodes[i]!;
      let x: number;
      let y: number;
      if (layout === "fixed" && node.x !== undefined && node.y !== undefined) {
        x = node.x;
        y = node.y;
      } else if (radial) {
        const p = radial.get(node.id)!;
        x = p.x;
        y = p.y;
      } else {
        const kept = previous.get(String(node.id));
        if (kept) {
          ({ x, y } = kept);
        } else {
          // Deterministic circle seed; FA2 takes it from here.
          const angle = (2 * Math.PI * i) / nodeCount;
          x = Math.cos(angle);
          y = Math.sin(angle);
        }
      }
      const key = String(node.id);
      nodeIndex.set(key, i);
      preparedNodes[i] = {
        id: key,
        x,
        y,
        size: displayNodeSize(node, sizes, nodeCount, containerWidth, containerHeight),
        color: nodeColor(node),
        label: node.title || node.path,
        community: node.community,
      };
    }

    const defaultEdgeColor = mixColors(theme.edge, theme.background, 0.5);
    const edgeIndex = new Map<string, number>();
    const preparedEdges: Array<{
      source: string;
      target: string;
      color: string;
      size: number;
    }> = [];
    for (const edge of data.edges) {
      const source = String(edge.source);
      const target = String(edge.target);
      if (!nodeIndex.has(source) || !nodeIndex.has(target)) continue;
      const forwardKey = `${source}\0${target}`;
      if (edgeIndex.has(forwardKey)) continue;
      const reverseIdx = source !== target ? edgeIndex.get(`${target}\0${source}`) : undefined;
      const reciprocal = reverseIdx !== undefined;
      edgeIndex.set(forwardKey, preparedEdges.length);
      preparedEdges.push({
        source,
        target,
        color: edgeColor?.(edge) ?? defaultEdgeColor,
        size: reciprocal ? 2 : 1,
      });
      if (reciprocal) {
        preparedEdges[reverseIdx]!.size = 2;
      }
    }

    let frame: number | undefined;
    return { buildImmediately, buildForceScene };

    function buildImmediately() {
      buildGraph(
        layout === "radial"
          ? preparedNodes
          : separateNodes(preparedNodes, containerWidth, containerHeight, 0.5, preparedEdges),
      );
      publish();
      return () => {
        if (frame !== undefined) cancelAnimationFrame(frame);
      };
    }

    async function buildForceScene(signal: AbortSignal) {
      // Give matrix construction its own task after scene preparation.
      // Keep all work detached until the last cancellation check before setGraph.
      await yieldTask();
      if (signal.aborted) return;
      const layoutGraph = new Graph({ type: "directed", multi: false });
      for (let i = 0; i < nodeCount; i++) {
        const n = preparedNodes[i]!;
        layoutGraph.addNode(n.id, { x: n.x, y: n.y });
      }
      for (let i = 0; i < preparedEdges.length; i++) {
        const e = preparedEdges[i]!;
        layoutGraph.addEdge(e.source, e.target);
      }
      await layoutForceGraph(layoutGraph, graphLayoutWorkerUrl, signal);
      if (signal.aborted) return;
      for (const n of preparedNodes) {
        n.x = layoutGraph.getNodeAttribute(n.id, "x") as number;
        n.y = layoutGraph.getNodeAttribute(n.id, "y") as number;
      }

      // The final batch or worker reply, separation, graph construction
      // and Sigma's synchronous indexing/render can together block a frame.
      const container = containerRef.current!;
      if (!previous.size) renderer.getCamera().setState(resetCamera);
      let reindex = false;
      for (;;) {
        // The viewport can change while the worker runs or between any two
        // display passes. Retry only display work from the same FA2 result.
        const width = container.clientWidth;
        const height = container.clientHeight;
        for (let i = 0; i < nodeCount; i++) {
          preparedNodes[i]!.size = displayNodeSize(data.nodes[i]!, sizes, nodeCount, width, height);
        }
        const passes = separationPasses(preparedNodes, width, height, 0.5, preparedEdges);
        let step: ReturnType<typeof passes.next>;
        do {
          await yieldTask();
          if (signal.aborted) return;
          const until = performance.now() + FORCE_SLICE_MS;
          step = passes.next();
          while (!step.done && performance.now() < until) step = passes.next();
        } while (!step.done);

        await yieldTask();
        if (signal.aborted) return;
        buildGraph(step.value);
        await yieldTask();
        if (signal.aborted) return;
        const sameSize = () => width === container.clientWidth && height === container.clientHeight;
        if (!sameSize()) {
          graph.clear();
          continue;
        }
        // A draw before labels are ready can make the browser present
        // an entire extra frame during the label yield. Project against
        // the detached coordinates and keep the old scene interactive.
        renderer.resize();
        const extent = graphExtent(graph);
        const prepare = () =>
          selectLabels(renderer, graph, data, layout, callbacksRef.current, extent);
        let selection = prepare();
        await yieldTask();
        if (signal.aborted) return;
        if (!sameSize()) {
          graph.clear();
          continue;
        }
        if (!sameProjection(renderer, selection, callbacksRef.current)) selection = prepare();
        installLabels(renderer, selection);
        if (!previous.size) {
          // A superseding scene must still see the empty original, never
          // the positions from an opening which did not reach its draw.
          const discard = () => {
            if (sigmaRef.current === renderer) renderer.setGraph(current);
          };
          signal.addEventListener("abort", discard, { once: true });
          try {
            await renderer.indexOpening(graph, signal);
          } finally {
            signal.removeEventListener("abort", discard);
          }
          if (signal.aborted) return;
          if (!sameSize()) {
            discard();
            graph.clear();
            continue;
          }
          if (!sameProjection(renderer, selection, callbacksRef.current)) {
            selection = prepare();
            installLabels(renderer, selection);
            // Input changed while the first index was held. Rebuild
            // those caches so labels, focus, edges and picking agree.
            reindex = true;
          }
        }
        publishedLabels.current = { ...selection, sizes };
        break;
      }
      publish(reindex);
      // Reapply any styling or selection changed while the scene was pending.
      setForceRevision((value) => value + 1);
    }

    function buildGraph(positions: ReadonlyArray<{ x: number; y: number }>) {
      for (let i = 0; i < nodeCount; i++) {
        const n = preparedNodes[i]!;
        const { x, y } = positions[i]!;
        targets.set(n.id, { x, y });
        const survivor = previous.get(n.id);
        graph.addNode(n.id, {
          ...(animate && survivor ? survivor : { x, y }),
          expansionOpacity: animate && !survivor ? 0 : 1,
          size: n.size,
          color: n.color,
          label: n.label,
          community: n.community,
        });
      }
      for (let i = 0; i < preparedEdges.length; i++) {
        const e = preparedEdges[i]!;
        const attrs = { color: e.color, size: e.size };
        // Sigma indexes the entire scene by key on each synchronous draw.
        // Dense keys avoid fresh generated strings in those caches. They
        // are local to the detached display graph, never the solver.
        if (needsForceLayout) graph.addEdgeWithKey(String(i), e.source, e.target, attrs);
        else graph.addEdge(e.source, e.target, attrs);
      }
    }

    function publish(reindex = false) {
      pendingForce.current = false;
      appliedSizes.current = sizes;
      lastBuiltStyleRef.current = { data, layout, sceneKey, nodeColor, edgeColor, sizes, theme };
      shownScene.current = { graph, data, layout };

      if (layout !== "radial" || radialRoot.current !== identity) {
        // Discovery scene changes and initial empty mounts cut cleanly; later
        // non-radial scene resets animate smoothly from the prior view.
        const camera = renderer.getCamera();
        if (layout === "radial" || previous.size === 0) {
          if (!needsForceLayout) camera.setState(resetCamera);
        } else if (layout !== "force" || camera.isAnimated() || !camera.hasState(resetCamera))
          camera.animatedReset({ duration: 250 });
      }
      radialRoot.current = layout === "radial" ? identity : null;
      // Install the scene and its picking data in the same synchronous draw.
      if (graph === current) renderer.refresh();
      else if (!previous.size) {
        // indexOpening already installed the graph and populated the caches.
        // An empty partial refresh processes them without building them twice.
        renderer.refresh(reindex ? undefined : { partialGraph: {} });
      } else {
        renderer.setGraph(graph);
      }
      if (animate) {
        const started = performance.now();
        const tick = (now: number) => {
          const progress = motion.matches ? 1 : Math.min(1, (now - started) / 200);
          const eased = progress === 1 ? 1 : 1 - Math.pow(2, -10 * progress);
          graph.updateEachNodeAttributes((key, attrs) => {
            const target = targets.get(key)!;
            const source = previous.get(key);
            return {
              ...attrs,
              x: source && progress < 1 ? source.x + (target.x - source.x) * eased : target.x,
              y: source && progress < 1 ? source.y + (target.y - source.y) * eased : target.y,
              expansionOpacity: source ? 1 : progress,
            };
          });
          renderer.refresh();
          if (progress < 1) frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
      }
    }
  }

  // Restyle in place when a display-only prop changes (color-by, size-by).
  // Runs after every rebuild too, which is idempotent and keeps one source of
  // truth for what the current colorFn/sizeBy say a node should look like.
  useEffect(() => {
    const renderer = sigmaRef.current;
    if (!renderer) return;
    const built = lastBuiltStyleRef.current;
    if (
      built &&
      built.data === data &&
      built.layout === layout &&
      built.sceneKey === sceneKey &&
      built.nodeColor === nodeColor &&
      built.edgeColor === edgeColor &&
      built.sizes === sizes &&
      built.theme === theme
    ) {
      return;
    }
    lastBuiltStyleRef.current = null;
    // A detached force scene applies the latest styles after publication.
    if (pendingForce.current) return;
    const graph = renderer.getGraph();
    const sizesChanged = appliedSizes.current !== sizes;
    const { width, height } = renderer.getDimensions();
    for (const node of data.nodes) {
      const key = String(node.id);
      if (!graph.hasNode(key)) continue;
      graph.setNodeAttribute(key, "color", nodeColor(node));
      graph.setNodeAttribute(
        key,
        "size",
        displayNodeSize(node, sizes, data.nodes.length, width, height),
      );
    }
    for (const edge of data.edges) {
      const source = String(edge.source);
      const target = String(edge.target);
      if (!graph.hasEdge(source, target)) continue;
      graph.setEdgeAttribute(
        source,
        target,
        "color",
        edgeColor?.(edge) ?? mixColors(theme.edge, theme.background, 0.5),
      );
    }
    // Larger marks need fresh separation and picking coordinates, but no
    // force-layout rerun or camera reset. Color-only changes stay in place.
    if (sizesChanged && layout !== "radial") separateDisplayedNodes(renderer, false);
    appliedSizes.current = sizes;
    renderer.refresh({ skipIndexation: !sizesChanged });
  }, [ready, forceRevision, data, layout, sceneKey, nodeColor, edgeColor, sizes, theme]);

  // Interaction + label policy updates (no graph rebuild).
  useEffect(() => {
    const renderer = sigmaRef.current;
    if (!renderer) return;
    // The graph on screen stays interactive through the force yields, with
    // labels from its own nodes and layout. An opening has no graph to keep:
    // it only tracks the container, and suppresses scheduled renders until
    // its cancellation and geometry checks pass.
    const waiting = pendingForce.current;
    const scene = waiting ? shownScene.current : { graph: renderer.getGraph(), data, layout };
    const ids = { selectedId, hoveredId, matchIds };
    const refresh = (skipIndexation = true) => {
      if (!scene) {
        renderer.scheduleRender();
        return;
      }
      // The replacement was drawn, with its own labels, before this effect
      // was cleaned up.
      if (renderer.getGraph() !== scene.graph) return;
      const selection = selectLabels(renderer, scene.graph, scene.data, scene.layout, ids);
      installLabels(renderer, selection);
      renderer.refresh({ skipIndexation, schedule: true });
    };
    const initialDims = renderer.getDimensions();
    let lastWidth = initialDims.width;
    let lastHeight = initialDims.height;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      const w = box ? Math.round(box.width) : (containerRef.current?.clientWidth ?? 0);
      const h = box ? Math.round(box.height) : (containerRef.current?.clientHeight ?? 0);
      if (w === lastWidth && h === lastHeight) return;
      lastWidth = w;
      lastHeight = h;
      renderer.resize();
      refresh(false);
    });
    observer.observe(containerRef.current!);
    if (!scene) return () => observer.disconnect();

    if (waiting) {
      // Starting a replacement changes nothing on screen, so it draws nothing.
      const labels = shownLabels.current;
      if (labels?.graph !== scene.graph || !sameProjection(renderer, labels, ids)) refresh();
    } else {
      const first = publishedLabels.current;
      publishedLabels.current = null;
      if (
        !first ||
        first.graph !== scene.graph ||
        !sameProjection(renderer, first, ids) ||
        appliedSizes.current !== first.sizes
      )
        refresh();
      // A node missing from the shown graph can still be in the replacement,
      // so only a published scene clears a selection or hover.
      const focus = interactionRef.current;
      if (hoveredId !== focus.hoveredId) callbacksRef.current.onHover(null);
      if (selectedId !== focus.selectedId) callbacksRef.current.onSelect(null);
    }

    // Pick fresh visible candidates as the camera moves, with steady density.
    let pending = 0;
    const onCameraUpdate = () => {
      if (pending) return;
      pending = window.setTimeout(() => {
        pending = 0;
        refresh();
      }, 150);
    };
    renderer.getCamera().on("updated", onCameraUpdate);
    return () => {
      observer.disconnect();
      renderer.getCamera().off("updated", onCameraUpdate);
      if (pending) window.clearTimeout(pending);
    };
  }, [ready, forceRevision, data, layout, needsForceLayout, selectedId, hoveredId, matchIds]);

  // Distance rings under the radial layout — an underlay canvas redrawn in
  // sync with sigma's camera (the sigma canvases are transparent, so it shows
  // through).
  useEffect(() => {
    const renderer = sigmaRef.current;
    const canvas = ringCanvasRef.current;
    if (!renderer || !canvas || ringCount === 0) return;

    const packing = discoveryLayout(data.nodes, data.edges);
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const { clientWidth, clientHeight } = canvas;
      if (canvas.width !== clientWidth * dpr) canvas.width = clientWidth * dpr;
      if (canvas.height !== clientHeight * dpr) canvas.height = clientHeight * dpr;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, clientWidth, clientHeight);

      const center = renderer.graphToViewport({ x: 0, y: 0 });
      const edge = renderer.graphToViewport({ x: 1, y: 0 });
      const unit = Math.hypot(edge.x - center.x, edge.y - center.y);
      if (!Number.isFinite(unit) || unit <= 0) return;

      ctx.strokeStyle = theme.edge;
      ctx.fillStyle = theme.labelMuted;
      ctx.font = "10px Plus Jakarta Sans, system-ui, sans-serif";
      ctx.textAlign = "center";
      for (let d = 1; d <= ringCount; d++) {
        const radius = unit * d;
        if ((packing.lanes.get(d) ?? 1) > 1) {
          ctx.globalAlpha = 1;
          ctx.fillStyle = theme.band;
          ctx.beginPath();
          ctx.arc(center.x, center.y, unit * (d + 0.33), 0, 2 * Math.PI);
          ctx.arc(center.x, center.y, unit * (d - 0.33), 0, 2 * Math.PI, true);
          ctx.fill();
        }
        ctx.globalAlpha = 0.35;
        ctx.beginPath();
        ctx.arc(center.x, center.y, radius, 0, 2 * Math.PI);
        ctx.stroke();
        // Hop label at the top of the ring, skipped once rings get dense.
        if (unit > 28) {
          ctx.globalAlpha = 0.9;
          const label = `${d} · ${packing.counts.get(d) ?? 0}`;
          const y = center.y - radius - ((packing.lanes.get(d) ?? 1) > 1 ? 0.33 * unit : 0) - 4;
          ctx.globalAlpha = 1;
          ctx.fillStyle = theme.background;
          const width = ctx.measureText(label).width;
          ctx.fillRect(center.x - width / 2 - 3, y - 10, width + 6, 13);
          ctx.fillStyle = theme.labelMuted;
          ctx.fillText(label, center.x, y);
        }
      }
      const missing = packing.wedges.find((w) => w.id === null);
      if (missing) {
        ctx.globalAlpha = 0.5;
        ctx.setLineDash([4, 4]);
        const radius = unit * (ringCount + 0.33);
        // Sigma's y axis points up; our clockwise angle starts at the top.
        ctx.beginPath();
        ctx.moveTo(center.x, center.y);
        const north = renderer.graphToViewport({ x: 0, y: 1 });
        const orientation = Math.atan2(north.y - center.y, north.x - center.x);
        ctx.arc(center.x, center.y, radius, orientation + missing.start, orientation + missing.end);
        ctx.closePath();
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.globalAlpha = 1;
    };

    draw();
    renderer.on("afterRender", draw);
    return () => {
      renderer.off("afterRender", draw);
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [ready, ringCount, theme, data]);

  return (
    <div aria-hidden="true" className="absolute inset-0">
      {ringCount > 0 && (
        <canvas
          ref={ringCanvasRef}
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
      )}
      <div ref={containerRef} className="absolute inset-0 touch-none" />
    </div>
  );
}
