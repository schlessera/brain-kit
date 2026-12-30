/// <reference types="vite/client" />
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import workerUrl from "@schlessera/brain-ui-react/graph-layout-worker?url";
import { expect, test, type TestContext, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { Profiler } from "react";
import { GraphPage } from "../../src/components/graph/graph-page.js";
import type { ForceJob } from "../../src/components/graph/lib/force-layout.js";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import Graph from "graphology";
import Sigma from "sigma";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { separateNodes } from "../../src/components/graph/lib/separate-nodes.js";
import GraphCanvas from "../../src/components/graph/graph-canvas.js";

const data = {
  nodes: Array.from({ length: 500 }, (_, id) => ({
    id,
    title: "Ithaca " + id,
    path: "notes/ithaca-" + id + ".md",
    type: "note",
    inDegree: 1,
    outDegree: 1,
  })),
  edges: Array.from({ length: 500 }, (_, source) => ({ source, target: (source + 1) % 500 })),
  truncated: false,
};

const meta = {
  available: true,
  schemaVersion: 8,
  computedAt: "2026-07-12T00:00:00Z",
  stale: false,
  nodeCount: 500,
  edgeCount: 500,
  communities: [],
  defaultRoot: { path: "notes/ithaca-0.md", virtual: false },
};
async function setup(ctx: TestContext, configured: boolean, fixture = data) {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;width:900px;height:700px";
  const style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  document.body.append(host);
  const ui = createBrainUiRoot({
    storage: null,
    request: async (url) => Response.json(url.endsWith("/meta") ? meta : fixture),
    config: { graphLayoutWorkerUrl: configured ? workerUrl : "" },
  });
  const react = createRoot(host);
  ctx.onTestFinished(() => {
    flushSync(() => react.unmount());
    ui.dispose();
    host.remove();
    style.remove();
  });
  return { host, ui, react };
}

async function mountGraph(ctx: TestContext, configured = true) {
  const { host, ui, react } = await setup(ctx, configured);
  const spy = vi.spyOn(Sigma.prototype, "refresh");
  ctx.onTestFinished(() => spy.mockRestore());
  const show = (force: boolean, nodes = data.nodes) =>
    flushSync(() =>
      react.render(
        <BrainUiProvider root={ui}>
          <GraphCanvas
            data={force ? { ...data, nodes } : { nodes: [], edges: [], truncated: false }}
            layout="force"
            selectedId={null}
            hoveredId={null}
            matchIds={new Set()}
            nodeColor={() => "#257a70"}
            onHover={() => {}}
            onSelect={() => {}}
          />
        </BrainUiProvider>,
      ),
    );
  // Controlled races use the canvas directly. Timing starts at GraphPage below.
  show(false);
  const scene = spy.mock.contexts[0] as Sigma;
  spy.mockRestore();
  return { host, scene, show, unmount: () => flushSync(() => react.render(null)) };
}

for (const configured of [true, false]) {
  test(
    "500-node force layout avoids long tasks " +
      (configured ? "in a module worker" : "in yielding batches"),
    async (ctx) => {
      const { ui, react } = await setup(ctx, configured);
      // Gate the whole interval, including unmarked tasks between yields.
      // Long tasks carry frame attribution only. Markers near rounded task
      // boundaries are diagnostic and cannot establish the cause of a stall.
      type Mark = { phase: string; at: number; elapsed?: number; reactMs?: number };
      const marks: Mark[] = [];
      let preparation: Mark | undefined;
      let drawEnd: number | undefined;
      const tasks: {
        startTime: number;
        duration: number;
        interval: "startup" | "layout" | "after draw";
        phases: Mark[];
      }[] = [];
      const record = (entries: PerformanceEntry[]) => {
        for (const { startTime, duration } of entries) {
          // Chromium truncates a 50.4 ms task to 50. Count it conservatively.
          if (duration < 50) continue;
          const phases = marks.filter(
            ({ at }) => startTime <= at && at <= startTime + duration + 1,
          );
          // mark() drains completed tasks before setting preparation. This
          // includes the entire task containing the first read in the gate,
          // even work before that read. A task starting at or after the
          // synchronous label refresh's return has no overlap with the draw.
          const interval = !preparation
            ? "startup"
            : drawEnd !== undefined && startTime >= drawEnd
              ? "after draw"
              : "layout";
          tasks.push({ startTime, duration, interval, phases });
        }
      };
      const observer = new PerformanceObserver((list) => record(list.getEntries()));
      const mark = (phase: string) => {
        // Keep a later marker out of an already completed task's rounding allowance.
        record(observer.takeRecords());
        const sample: Mark = { phase, at: performance.now() };
        marks.push(sample);
        return sample;
      };
      const finish = (sample: Mark) => {
        const end = performance.now();
        sample.elapsed = end - sample.at;
        return end;
      };
      const measure = <T,>(phase: string, run: () => T) => {
        const sample = mark(phase);
        const value = run();
        finish(sample);
        return value;
      };
      let published: Graph | undefined;
      let labels: Mark | undefined;
      let drawing: Mark | undefined;
      let applying = false;
      // The scene reads the previous graph before gathering survivor
      // seeds. The whole task after the preparation yield is in scope.
      // Use the original method for the test's own reads below.
      const getGraph = Sigma.prototype.getGraph;
      const reads = vi.spyOn(Sigma.prototype, "getGraph").mockImplementation(function (
        this: Sigma,
      ) {
        if (!preparation) preparation = mark("prepare scene");
        return getGraph.call(this);
      });
      // The incoming scene uses Sigma's stage padding to project labels
      // before setGraph. End selection at its yield, retaining the entire
      // wait and all intervening tasks in the layout interval.
      let positioned = false;
      const padding = Sigma.prototype.getStagePadding;
      const projection = vi.spyOn(Sigma.prototype, "getStagePadding").mockImplementation(function (
        this: Sigma,
      ) {
        if (positioned && !labels) labels = mark("select labels");
        return padding.call(this);
      });
      const setGraph = Sigma.prototype.setGraph;
      const publish = vi.spyOn(Sigma.prototype, "setGraph").mockImplementation(function (
        this: Sigma,
        graph,
      ) {
        published = graph;
        return measure("publish", () => setGraph.call(this, graph));
      });
      const postMessage = Worker.prototype.postMessage;
      let reply: Float32Array | undefined;
      const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
        this: Worker,
        ...args
      ) {
        mark("worker start");
        // A second listener may run after the async layout has resumed
        // via a microtask. Time the delivery before the real handler.
        const receive = this.onmessage!;
        this.onmessage = (event) => {
          mark("worker reply");
          reply = event.data;
          receive.call(this, event);
        };
        return postMessage.apply(this, args);
      });
      // ForceAtlas2's assignLayoutChanges writes both paths' final matrix
      // through this call. Separate iteration yields from later display work.
      const update = Graph.prototype.updateEachNodeAttributes;
      const assign = vi
        .spyOn(Graph.prototype, "updateEachNodeAttributes")
        .mockImplementation(function (this: Graph, ...args) {
          applying = true;
          positioned = true;
          return measure("apply positions", () => update.apply(this, args));
        });
      const resume = window.scheduler.yield.bind(window.scheduler);
      const yieldTask = vi.spyOn(window.scheduler, "yield").mockImplementation(async () => {
        // Observe both sides. A delay before the first yield belongs to
        // the calling task even if React deferred the passive effect.
        if (labels && labels.elapsed === undefined) finish(labels);
        mark("yield");
        const first = preparation?.elapsed === undefined ? preparation : undefined;
        if (first) finish(first);
        const separation = applying;
        applying = false;
        await resume();
        mark(first ? "build matrices" : separation ? "separation" : "continuation");
      });
      ctx.onTestFinished(() => {
        observer.disconnect();
        post.mockRestore();
        assign.mockRestore();
        reads.mockRestore();
        projection.mockRestore();
        publish.mockRestore();
        yieldTask.mockRestore();
      });
      let observing = false;
      let drawnGraph: Graph | undefined;
      const createContext = Sigma.prototype.createWebGLContext;
      const contexts = vi.spyOn(Sigma.prototype, "createWebGLContext").mockImplementation(function (
        this: Sigma,
        id,
        options,
      ) {
        return measure("WebGL " + id, () => createContext.call(this, id, options));
      });
      const canvas = HTMLCanvasElement.prototype;
      const getContext = canvas.getContext;
      const nativeContext = vi.spyOn(canvas, "getContext").mockImplementation(function (
        this: HTMLCanvasElement,
        ...args
      ) {
        return measure("getContext " + args[0], () => getContext.apply(this, args));
      });
      const gl = WebGL2RenderingContext.prototype;
      const shader = gl.getShaderParameter;
      const shaderCheck = vi.spyOn(gl, "getShaderParameter").mockImplementation(function (
        this: WebGL2RenderingContext,
        ...args
      ) {
        const layer = this.canvas instanceof HTMLCanvasElement ? this.canvas.className : "";
        return measure("shader " + layer, () => shader.apply(this, args));
      });
      ctx.onTestFinished(() => {
        contexts.mockRestore();
        nativeContext.mockRestore();
        shaderCheck.mockRestore();
      });
      const refresh = Sigma.prototype.refresh;
      const refreshSpy = vi.spyOn(Sigma.prototype, "refresh").mockImplementation(function (
        this: Sigma,
        options,
      ) {
        const sample = mark(observing ? "refresh" : "first refresh");
        // The opening indexes without drawing, then refreshes synchronously.
        // A replacement draws synchronously inside setGraph itself.
        const labelPass = published && getGraph.call(this) === published && !options?.schedule;
        const before = drawing;
        const draw = labelPass ? mark("draw labels") : undefined;
        if (!observing) {
          observing = true;
          this.on("beforeRender", () => {
            drawing = mark("render");
          });
          this.on("afterRender", () => {
            if (drawing) finish(drawing);
          });
        }
        const result = refresh.call(this, options);
        finish(sample);
        if (draw) {
          const end = finish(draw);
          const graph = getGraph.call(this);
          if (
            graph === published &&
            graph.order === 500 &&
            drawing !== before &&
            drawing?.elapsed !== undefined &&
            this.getNodeDisplayedLabels().size
          ) {
            drawnGraph = graph;
            drawEnd = end;
          }
        }
        return result;
      });
      ctx.onTestFinished(() => refreshSpy.mockRestore());
      await new Promise(requestAnimationFrame);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(PerformanceObserver.supportedEntryTypes).toContain("longtask");
      for (const phase of ["opening", "update"]) {
        const previous = drawnGraph;
        await new Promise<void>((resolve) =>
          setTimeout(() => {
            // The previous scene's passive effects can still read its graph
            // before this task. Reset the marks alongside observer startup.
            marks.length = tasks.length = 0;
            preparation = labels = undefined;
            published = undefined;
            positioned = false;
            drawEnd = undefined;
            publish.mockClear();
            post.mockClear();
            assign.mockClear();
            yieldTask.mockClear();
            reply = undefined;
            observer.observe({ type: "longtask" });
            mark(phase);
            if (phase === "opening") {
              react.render(
                <BrainUiProvider root={ui}>
                  <Profiler
                    id="page"
                    onRender={(_id, _phase, actualDuration) => {
                      mark("page commit").reactMs = actualDuration;
                    }}
                  >
                    <GraphPage />
                  </Profiler>
                </BrainUiProvider>,
              );
            } else {
              flushSync(() => ui.stores.graph.setState({ subgraph: { ...data } }));
            }
            resolve();
          }, 0),
        );
        await expect
          .poll(() => !!drawnGraph && drawnGraph !== previous, { timeout: watchdogMs(15_000) })
          .toBe(true);
        await new Promise(requestAnimationFrame);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        record(observer.takeRecords());
        observer.disconnect();
        // Retain every observation, including tasks without graph work,
        // and the measured nested operations for same-run diagnosis.
        console.info("force layout", JSON.stringify({ configured, phase, tasks, marks, drawEnd }));
        expect
          .soft(
            tasks.filter((task) => task.interval === "layout"),
            phase,
          )
          .toEqual([]);
        expect(drawEnd).toBeDefined();
        // A startup render or a previous scene cannot stand in for this
        // scene's own synchronous draw, including all of label selection.
        let next = 0;
        const requireStep = (name: string, kind: "instant" | "measured") => {
          const index = marks.findIndex((m, i) => i >= next && m.phase === name);
          expect(index, name).toBeGreaterThanOrEqual(next);
          if (kind === "measured") expect(marks[index]!.elapsed, name).toBeDefined();
          next = index + 1;
        };
        const start = marks.findIndex((m) => m.phase === "prepare scene");
        expect(marks[start - 1]?.phase).toBe("continuation");
        requireStep("prepare scene", "measured");
        requireStep("build matrices", "instant");
        if (configured) {
          requireStep("worker start", "instant");
          requireStep("worker reply", "instant");
        }
        requireStep("apply positions", "measured");
        requireStep("separation", "instant");
        requireStep("select labels", "measured");
        requireStep("yield", "instant");
        requireStep("continuation", "instant");
        requireStep("publish", "measured");
        const publication = next;
        if (phase === "opening") {
          requireStep("yield", "instant");
          requireStep("continuation", "instant");
        }
        requireStep("draw labels", "measured");
        requireStep("render", "measured");
        expect(marks.filter((m) => m.phase === "draw labels")).toHaveLength(1);
        expect(marks.slice(publication).filter((m) => m.phase === "render")).toHaveLength(1);
        expect(marks.filter((m) => m.phase === "worker reply")).toHaveLength(configured ? 1 : 0);
        expect(marks.filter((m) => m.phase === "yield")).toHaveLength(yieldTask.mock.calls.length);
        expect(
          marks.filter((m) => ["continuation", "build matrices", "separation"].includes(m.phase)),
        ).toHaveLength(yieldTask.mock.calls.length);
        expect(contexts.mock.calls.map(([id]) => id)).toEqual(["edges", "nodes", "hoverNodes"]);
        if (phase === "opening") {
          const nodes = marks.findLastIndex((m) => m.phase === "shader sigma-nodes");
          const hover = marks.findIndex((m) => m.phase === "shader sigma-hoverNodes");
          expect(nodes).toBeGreaterThan(-1);
          expect(hover).toBeGreaterThan(nodes);
          expect(marks.slice(nodes + 1, hover).map((m) => m.phase)).toContain("continuation");
        }
        expect(publish).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledTimes(configured ? 1 : 0);
        expect(assign).toHaveBeenCalledTimes(1);
        const assigned = assign.mock.invocationCallOrder[0]!;
        const yields = yieldTask.mock.invocationCallOrder;
        const initialized = refreshSpy.mock.invocationCallOrder[0]!;
        const beforeAssign = yields.filter((order) => order > initialized && order < assigned);
        if (configured) {
          expect(reply).toBeInstanceOf(Float32Array);
          expect(reply).toHaveLength(500 * 10);
          expect(beforeAssign).toHaveLength(2);
          expect(beforeAssign.at(-1)).toBeLessThan(post.mock.invocationCallOrder[0]!);
        } else {
          expect(beforeAssign.length).toBeGreaterThanOrEqual(17);
        }
        expect(yields.filter((order) => order > assigned).length).toBeGreaterThanOrEqual(3);

        // Compare only after measuring. Slicing must preserve every pass and
        // the original order of the links and nodes, including collision ties.
        const scene = refreshSpy.mock.contexts[0] as Sigma;
        const display = getGraph.call(scene);
        expect(display).toBe(drawnGraph);
        // The detached force graph gives Sigma dense edge keys. Check both
        // the cache keys and the original directed endpoints on each swap.
        expect(display.mapEdges((key, _, source, target) => [key, source, target])).toEqual(
          data.edges.map(({ source, target }, i) => [String(i), String(source), String(target)]),
        );
        const matrix = assign.mock.contexts[0] as Graph;
        if (configured) {
          const rows: Float32Array = reply!;
          expect(matrix.mapNodes((_, { x, y }) => [x, y])).toEqual(
            data.nodes.map(({ id }) => [rows[id * 10], rows[id * 10 + 1]]),
          );
        }
        const positions = (graph: Graph) =>
          graph.mapNodes((id, { x, y }) => ({
            id,
            x,
            y,
            size: display.getNodeAttribute(id, "size"),
          }));
        const { width, height } = scene.getDimensions();
        const links = data.edges.map(({ source, target }) => ({
          source: String(source),
          target: String(target),
        }));
        expect(positions(display)).toEqual(
          separateNodes(positions(matrix), width, height, 0.5, links),
        );
      }
    },
  );
}

test("force preparation yields before reading survivors and cancels at that boundary", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  const resume = window.scheduler.yield.bind(window.scheduler);
  const gate = Promise.withResolvers<void>();
  const pause = vi.spyOn(window.scheduler, "yield").mockImplementationOnce(() => gate.promise);
  const reads = vi.spyOn(scene, "getGraph");
  ctx.onTestFinished(() => {
    gate.resolve();
    reads.mockRestore();
    pause.mockRestore();
  });
  show(true);
  expect(pause).toHaveBeenCalledTimes(1);
  expect.soft(reads).not.toHaveBeenCalled();
  show(false);
  reads.mockClear();
  gate.resolve();
  await resume();
  expect(reads).not.toHaveBeenCalled();
  expect(pause).toHaveBeenCalledTimes(1);
});

test("a superseded force scene cannot publish after its last yield", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  const publish = vi.spyOn(scene, "setGraph");
  const addEdge = vi.spyOn(Graph.prototype, "addEdgeWithKey");
  const resume = window.scheduler.yield.bind(window.scheduler);
  const ready = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const pause = vi.spyOn(window.scheduler, "yield").mockImplementation(() => {
    // Only the detached display graph receives explicit keys. Its last
    // link is inserted after the position graph and separation are complete.
    if (addEdge.mock.calls.length !== data.edges.length) return resume();
    ready.resolve();
    return gate.promise;
  });
  ctx.onTestFinished(() => {
    gate.resolve();
    pause.mockRestore();
    addEdge.mockRestore();
    publish.mockRestore();
  });
  show(true);
  await ready.promise;
  show(false);
  gate.resolve();
  await resume();
  expect(publish).not.toHaveBeenCalled();
  expect(scene.getGraph().order).toBe(0);
});

// This watchdog only bounds asynchronous worker and WebGL setup in
// race tests. The 50 ms product limit above uses observed task durations.
const sceneWait = { timeout: watchdogMs(10_000) };

// Hold a real Worker at its message boundary. The timing tests above require
// real replies. Here a manual reply controls exactly where the scene changes.
function holdJobs(ctx: TestContext) {
  const jobs: { worker: Worker; nodes: Float32Array }[] = [];
  const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    job: ForceJob,
  ) {
    jobs.push({ worker: this, nodes: job.nodes });
  });
  ctx.onTestFinished(() => post.mockRestore());
  return async (index: number) => {
    await expect.poll(() => jobs.length, sceneWait).toBe(index + 1);
    const { worker, nodes } = jobs[index]!;
    return {
      nodes,
      finish: () => worker.dispatchEvent(new MessageEvent("message", { data: nodes })),
    };
  };
}

test("one camera matrix projects all 500 force label candidates without changing positions", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  const project = vi.spyOn(scene, "framedGraphToViewport");
  ctx.onTestFinished(() => project.mockRestore());
  show(true);
  await expect.poll(() => scene.getNodeDisplayedLabels().size, sceneWait).toBeGreaterThan(0);
  const candidates = project.mock.calls.flatMap(([, override], i) =>
    override ? [{ matrix: override.matrix, position: project.mock.results[i]!.value }] : [],
  );
  expect(candidates.length).toBeGreaterThanOrEqual(500);
  // Sigma also projects its internal label grid during processing.
  // Compare the detached pass, which must precede that processing.
  const batch = candidates.slice(0, 500);
  expect(batch[0]!.matrix).toBeInstanceOf(Float32Array);
  expect(new Set(batch.map((c) => c.matrix)).size).toBe(1);
  project.mockRestore();
  const viewportDimensions = scene.getDimensions();
  expect(batch.map((c) => c.position)).toEqual(
    data.nodes.map(({ id }) => {
      const { x, y } = scene.getGraph().getNodeAttributes(String(id));
      return scene.graphToViewport({ x, y }, { viewportDimensions });
    }),
  );
});

test("the first label draw reuses the published index", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  const refresh = vi.spyOn(scene, "refresh");
  const processed: Graph[] = [];
  const capture = () => {
    processed.push(scene.getGraph());
  };
  scene.on("afterProcess", capture);
  ctx.onTestFinished(() => {
    refresh.mockRestore();
    scene.off("afterProcess", capture);
  });
  for (const phase of ["opening", "update"]) {
    const previous = scene.getGraph();
    refresh.mockClear();
    show(true, phase === "opening" ? data.nodes : [...data.nodes].reverse());
    await expect
      .poll(() => processed.length && processed.at(-1) !== previous, sceneWait)
      .toBe(true);
    await new Promise(requestAnimationFrame);
    const graph = scene.getGraph();
    expect(processed.filter((g) => g === graph)).toHaveLength(1);
    expect(scene.getNodeDisplayData("0")?.forceLabel).toBe(phase === "opening");
    expect(scene.getNodeDisplayData("499")?.forceLabel).toBe(phase === "update");
    // Only setGraph should populate the full cache. Opening processes
    // that cache in its second task with an empty partial refresh.
    expect(refresh.mock.calls.filter(([options]) => !options?.partialGraph)).toHaveLength(1);
    if (phase === "opening") expect(refresh.mock.calls.at(-1)?.[0]?.partialGraph).toEqual({});
  }
});

test("successive force updates retain the visible graph and its survivor seeds", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  show(true);
  await expect.poll(() => scene.getNodeDisplayedLabels().size, sceneWait).toBeGreaterThan(0);
  const visible = scene.getGraph();
  const seeds = visible.mapNodes((_, { x, y }) => [Math.fround(x), Math.fround(y)]);
  const job = holdJobs(ctx);
  show(true);
  const stale = await job(0);
  show(true);
  const latest = await job(1);
  stale.finish();
  expect.soft(scene.getGraph()).toBe(visible);
  expect.soft(visible.order).toBe(500);
  expect(
    seeds.findIndex(([x, y], i) => latest.nodes[10 * i] !== x || latest.nodes[10 * i + 1] !== y),
  ).toBe(-1);
  latest.finish();
  await expect.poll(() => scene.getGraph() !== visible, sceneWait).toBe(true);
  expect(scene.getGraph().order).toBe(500);
});

for (const at of ["worker", "last yield"])
  test(
    "a resize at the " + at + " uses current radii and separation at publication",
    async (ctx) => {
      const { host, scene, show } = await mountGraph(ctx);
      const job = holdJobs(ctx);
      show(true);
      const { nodes, finish } = await job(0);
      if (at === "worker") {
        host.style.width = "320px";
      } else {
        const resume = window.scheduler.yield.bind(window.scheduler);
        const add = vi.spyOn(Graph.prototype, "addEdgeWithKey");
        const resize = vi.spyOn(window.scheduler, "yield").mockImplementation(() => {
          if (add.mock.calls.length === 500) host.style.width = "320px";
          return resume();
        });
        ctx.onTestFinished(() => {
          resize.mockRestore();
          add.mockRestore();
        });
      }
      finish();
      await expect.poll(() => scene.getGraph().order, sceneWait).toBe(500);
      const graph = scene.getGraph();
      expect(scene.getDimensions()).toEqual({ width: 320, height: 700 });
      const size = 4 * ((320 - 80) / Math.sqrt(500 * 600));
      expect(graph.getNodeAttribute("0", "size")).toBe(size);
      const points = data.nodes.map(({ id }) => ({
        id: String(id),
        x: nodes[10 * id]!,
        y: nodes[10 * id + 1]!,
        size,
      }));
      const links = data.edges.map(({ source, target }) => ({
        source: String(source),
        target: String(target),
      }));
      expect(graph.mapNodes((id, { x, y, size }) => ({ id, x, y, size }))).toEqual(
        separateNodes(points, 320, 700, 0.5, links),
      );
    },
  );

test("unmount cancels WebGL setup before the next layer or any worker", async (ctx) => {
  const { ui, react } = await setup(ctx, true);
  const post = vi.spyOn(Worker.prototype, "postMessage");
  const contexts = vi.spyOn(Sigma.prototype, "createWebGLContext");
  const kill = vi.spyOn(Sigma.prototype, "kill");
  const resume = window.scheduler.yield.bind(window.scheduler);
  const gate = Promise.withResolvers<void>();
  const pause = vi
    .spyOn(window.scheduler, "yield")
    .mockImplementation(() => (contexts.mock.calls.length ? gate.promise : resume()));
  ctx.onTestFinished(() => {
    gate.resolve();
    pause.mockRestore();
    kill.mockRestore();
    contexts.mockRestore();
    post.mockRestore();
  });
  react.render(
    <BrainUiProvider root={ui}>
      <GraphPage />
    </BrainUiProvider>,
  );
  await expect.poll(() => contexts.mock.calls.length, sceneWait).toBe(1);
  flushSync(() => react.render(null));
  gate.resolve();
  await resume();
  expect(kill).toHaveBeenCalledTimes(1);
  expect(contexts).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
});

function ring(count: number) {
  return {
    ...data,
    nodes: data.nodes.slice(0, count),
    edges: data.edges
      .slice(0, count)
      .map(({ source }) => ({ source, target: (source + 1) % count })),
  };
}

async function interactivePage(ctx: TestContext, configured = true) {
  const { host, ui, react } = await setup(ctx, configured, ring(6));
  const refresh = vi.spyOn(Sigma.prototype, "refresh");
  ctx.onTestFinished(() => refresh.mockRestore());
  react.render(
    <BrainUiProvider root={ui}>
      <GraphPage />
    </BrainUiProvider>,
  );
  await expect
    .poll(
      () => (refresh.mock.contexts[0] as Sigma | undefined)?.getNodeDisplayedLabels().size,
      sceneWait,
    )
    .toBeGreaterThan(0);
  const scene = refresh.mock.contexts[0] as Sigma;
  refresh.mockRestore();
  return {
    host,
    react,
    scene,
    state: ui.stores.graph.getState,
    replace: (subgraph = ring(4)) => flushSync(() => ui.stores.graph.setState({ subgraph })),
  };
}

for (const [id, at] of [
  [4, "worker"],
  [1, "worker"],
  [1, "projection"],
] as const) {
  test(
    "a pending scene reconciles mouse hover and selection of " +
      (id === 4 ? "a removed node" : "a survivor") +
      " during " +
      at,
    async (ctx) => {
      const { scene, state, replace } = await interactivePage(ctx);
      const job = holdJobs(ctx);
      replace();
      const pending = await job(0);
      const old = scene.getGraph();
      expect(old.order).toBe(6);
      const gate = Promise.withResolvers<void>();
      const first: boolean[] = [];
      const capture = () => {
        if (scene.getGraph() !== old) first.push(!!scene.getNodeDisplayData("1")?.highlighted);
      };
      scene.on("afterRender", capture);
      ctx.onTestFinished(() => {
        gate.resolve();
        scene.off("afterRender", capture);
      });
      if (at === "projection") {
        const resume = window.scheduler.yield.bind(window.scheduler);
        const project = vi.spyOn(scene, "framedGraphToViewport");
        let held = false;
        const pause = vi.spyOn(window.scheduler, "yield").mockImplementation(() => {
          if (held || project.mock.calls.length < 4) return resume();
          held = true;
          return gate.promise;
        });
        ctx.onTestFinished(() => {
          pause.mockRestore();
          project.mockRestore();
        });
        pending.finish();
        await expect.poll(() => held, sceneWait).toBe(true);
        expect(scene.getGraph()).toBe(old);
      }
      const canvas = scene.getMouseCaptor().container;
      const rect = canvas.getBoundingClientRect();
      const attrs = old.getNodeAttributes(String(id));
      const point = scene.graphToViewport({ x: attrs.x, y: attrs.y });
      for (const type of ["mousemove", "click"]) {
        canvas.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            clientX: rect.left + point.x,
            clientY: rect.top + point.y,
          }),
        );
      }
      await expect.poll(() => [state().hoveredId, state().selectedId]).toEqual([id, id]);
      if (at === "worker") pending.finish();
      else gate.resolve();
      await expect.poll(() => scene.getGraph().order, sceneWait).toBe(4);
      expect(first[0]).toBe(id === 1);
      const expected = id === 4 ? null : id;
      await expect
        .poll(() => [state().hoveredId, state().selectedId])
        .toEqual([expected, expected]);
      await expect.poll(() => scene.getNodeDisplayedLabels().size, sceneWait).toBeGreaterThan(0);
      const graph = scene.getGraph();
      expect(scene.getEdgeDisplayData(graph.edge("0", "1")!)?.hidden).toBe(false);
      expect(scene.getEdgeDisplayData(graph.edge("2", "3")!)?.hidden).toBe(id === 1);
      expect(scene.getNodeDisplayData("1")?.highlighted).toBe(id === 1);
    },
  );
}

/** Hold a replacement at its first yield, before it reads or draws anything. */
function holdBuild(ctx: TestContext) {
  const gate = Promise.withResolvers<void>();
  const pause = vi.spyOn(window.scheduler, "yield").mockImplementationOnce(() => gate.promise);
  ctx.onTestFinished(() => {
    gate.resolve();
    pause.mockRestore();
  });
  return {
    waiting: () => expect.poll(() => pause.mock.calls.length, sceneWait).toBe(1),
    release: gate.resolve,
  };
}

/** What the drawn scene shows: the emphasized nodes, the hidden edges and the labels. */
function shown(scene: Sigma) {
  const graph = scene.getGraph();
  return {
    highlighted: graph.filterNodes((key) => scene.getNodeDisplayData(key)?.highlighted),
    edges: graph
      .filterEdges((key) => !scene.getEdgeDisplayData(key)?.hidden)
      .map((key) => graph.extremities(key).toSorted().join("-"))
      .toSorted(),
    labels: [...scene.getNodeDisplayedLabels()].toSorted(),
  };
}
const around = (id: number, count = 6) => {
  const [before, after] = [(id + count - 1) % count, (id + 1) % count];
  return {
    highlighted: [String(id)],
    edges: [
      [before, id],
      [id, after],
    ]
      .map((pair) => pair.map(String).toSorted().join("-"))
      .toSorted(),
    labels: [before, id, after].map(String).toSorted(),
  };
};

for (const configured of [true, false]) {
  const path = configured ? "worker" : "fallback";

  test(
    "the shown graph keeps its selection, hover and labels while a replacement waits in the " +
      path,
    async (ctx) => {
      const { scene, state, replace } = await interactivePage(ctx, configured);
      const old = scene.getGraph();
      flushSync(() => state().select(1));
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(1));
      const build = holdBuild(ctx);
      replace();
      await build.waiting();
      flushSync(() => state().select(2));
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(2));
      const canvas = scene.getMouseCaptor().container;
      const rect = canvas.getBoundingClientRect();
      const { x, y } = old.getNodeAttributes("5");
      const point = scene.graphToViewport({ x, y });
      canvas.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: rect.left + point.x,
          clientY: rect.top + point.y,
        }),
      );
      await expect.poll(() => state().hoveredId, sceneWait).toBe(5);
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(5));
      flushSync(() => state().hover(null));
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(2));
      expect(scene.getGraph()).toBe(old);
      build.release();
      await expect.poll(() => scene.getGraph().order, sceneWait).toBe(4);
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(2, 4));
      expect(state().selectedId).toBe(2);
    },
  );

  test(
    "the shown graph picks labels for a camera move and a resize while a replacement waits in the " +
      path,
    async (ctx) => {
      const { host, scene, replace } = await interactivePage(ctx, configured);
      const old = scene.getGraph();
      const forced = () => old.filterNodes((key) => scene.getNodeDisplayData(key)?.forceLabel);
      await expect.poll(forced, sceneWait).toHaveLength(6);
      const build = holdBuild(ctx);
      replace();
      await build.waiting();
      scene.getCamera().setState({ x: 3 });
      await expect.poll(forced, sceneWait).toEqual([]);
      scene.getCamera().setState({ x: 0.5 });
      await expect.poll(forced, sceneWait).toHaveLength(6);
      const size = scene.getSetting("labelSize");
      host.style.width = "320px";
      await expect.poll(() => scene.getSetting("labelSize"), sceneWait).not.toBe(size);
      expect(scene.getGraph()).toBe(old);
      build.release();
      await expect.poll(() => scene.getGraph().order, sceneWait).toBe(4);
    },
  );

  test(
    "a selection only the waiting replacement has survives until it is drawn in the " + path,
    async (ctx) => {
      const { scene, state, replace } = await interactivePage(ctx, configured);
      flushSync(() => state().select(1));
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(1));
      const build = holdBuild(ctx);
      replace(ring(8));
      await build.waiting();
      flushSync(() => state().select(7));
      // The shown graph has no such node, so it stops emphasizing the last one.
      await expect.poll(() => shown(scene).highlighted, sceneWait).toEqual([]);
      expect(state().selectedId).toBe(7);
      build.release();
      await expect.poll(() => scene.getGraph().order, sceneWait).toBe(8);
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(7, 8));
    },
  );

  test(
    "a superseded replacement leaves the shown graph interactive in the " + path,
    async (ctx) => {
      const { scene, state, replace } = await interactivePage(ctx, configured);
      const old = scene.getGraph();
      const first = holdBuild(ctx);
      replace();
      await first.waiting();
      const resume = Promise.withResolvers<void>();
      const pause = vi.mocked(window.scheduler.yield).mockImplementationOnce(() => resume.promise);
      ctx.onTestFinished(() => resume.resolve());
      replace(ring(5));
      await expect.poll(() => pause.mock.calls.length, sceneWait).toBe(2);
      first.release();
      flushSync(() => state().select(3));
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(3));
      expect(scene.getGraph()).toBe(old);
      resume.resolve();
      await expect.poll(() => scene.getGraph().order, sceneWait).toBe(5);
      await expect.poll(() => shown(scene), sceneWait).toEqual(around(3, 5));
    },
  );
}

test("a label timer of the shown graph cannot relabel the replacement drawn before it fires", async (ctx) => {
  const { scene, state, replace } = await interactivePage(ctx);
  const old = scene.getGraph();
  const build = holdBuild(ctx);
  replace(ring(8));
  await build.waiting();
  flushSync(() => state().select(7));
  // The camera waits 150 ms for more movement before it picks labels again.
  let pick: (() => void) | undefined;
  const real = window.setTimeout.bind(window);
  const timer = vi.spyOn(window, "setTimeout").mockImplementation(((
    run: () => void,
    delay?: number,
  ) => {
    if (delay !== 150) return real(run, delay);
    pick = run;
    return real(() => {}, delay);
  }) as typeof window.setTimeout);
  // Back where it started, the replacement needs no second draw that would
  // hide the mistake.
  const camera = scene.getCamera();
  const { x } = camera.getState();
  camera.setState({ x: x + 0.01 });
  camera.setState({ x });
  expect(pick).toBeDefined();
  let fired = false;
  // Fires after the replacement is drawn and before React runs its effects.
  const fire = () => {
    if (fired || scene.getGraph() === old) return;
    fired = true;
    pick!();
  };
  scene.on("afterRender", fire);
  ctx.onTestFinished(() => {
    timer.mockRestore();
    scene.off("afterRender", fire);
  });
  build.release();
  await expect.poll(() => fired, sceneWait).toBe(true);
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  // The old graph has no such node, so labels picked from it would clear this.
  expect(state().selectedId).toBe(7);
  expect(shown(scene)).toEqual(around(7, 8));
});

test("a replacement does not redraw the shown graph when nothing about it changed", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  show(true);
  await expect.poll(() => scene.getNodeDisplayedLabels().size, sceneWait).toBeGreaterThan(0);
  const old = scene.getGraph();
  const job = holdJobs(ctx);
  // Let any draw the opening asked for finish first.
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  let draws = 0;
  const count = () => {
    if (scene.getGraph() === old) draws++;
  };
  scene.on("afterRender", count);
  ctx.onTestFinished(() => {
    scene.off("afterRender", count);
  });
  show(true, [...data.nodes].reverse());
  const pending = await job(0);
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  expect(draws).toBe(0);
  pending.finish();
  await expect.poll(() => scene.getGraph() !== old, sceneWait).toBe(true);
  expect(draws).toBe(0);
});

test("a failed async build reaches the canvas boundary and Retry publishes a valid replacement", async (ctx) => {
  const { host, scene, replace } = await interactivePage(ctx);
  const publish = vi.spyOn(Sigma.prototype, "setGraph");
  ctx.onTestFinished(() => publish.mockRestore());
  const invalid = ring(4);
  invalid.nodes.push(invalid.nodes[0]!);
  replace(invalid);
  const alert = () => host.querySelector('[data-lazy-chunk-error="graph-canvas"]');
  await expect.poll(alert, sceneWait).not.toBeNull();
  expect(publish).not.toHaveBeenCalled();
  replace();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect
    .poll(() => (publish.mock.contexts.at(-1) as Sigma | undefined)?.getGraph().order, sceneWait)
    .toBe(4);
  expect(publish.mock.contexts.at(-1)).not.toBe(scene);
  expect(alert()).toBeNull();
});

for (const action of ["supersession", "unmount"]) {
  test("a force continuation rejecting after " + action + " is cancelled", async (ctx) => {
    const { host, scene, react, replace } = await interactivePage(ctx);
    const gate = Promise.withResolvers<void>();
    const pause = vi.spyOn(window.scheduler, "yield").mockImplementationOnce(() => gate.promise);
    const publish = vi.spyOn(scene, "setGraph");
    ctx.onTestFinished(() => {
      gate.resolve();
      pause.mockRestore();
      publish.mockRestore();
    });
    replace();
    await expect.poll(() => pause.mock.calls.length, sceneWait).toBe(1);
    if (action === "unmount") flushSync(() => react.render(null));
    else replace(ring(5));
    gate.reject(new Error("Cancelled scene"));
    await new Promise(requestAnimationFrame);
    if (action === "supersession") {
      await expect.poll(() => scene.getGraph().order, sceneWait).toBe(5);
      expect(publish).toHaveBeenCalledTimes(1);
    } else expect(publish).not.toHaveBeenCalled();
    expect(host.querySelector("[data-lazy-chunk-error]")).toBeNull();
  });
}

test("opening can be cancelled between Sigma indexing and the first draw", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  const original = scene.getGraph();
  const gate = Promise.withResolvers<void>();
  const resume = window.scheduler.yield.bind(window.scheduler);
  const seen: number[] = [];
  const draw = () => seen.push(scene.getGraph().order);
  scene.on("beforeRender", draw);
  let holding = false;
  const pause = vi.spyOn(window.scheduler, "yield").mockImplementation(() => {
    if (scene.getGraph() === original) return resume();
    holding = true;
    return gate.promise;
  });
  ctx.onTestFinished(() => {
    gate.resolve();
    pause.mockRestore();
    scene.off("beforeRender", draw);
  });
  show(true);
  await expect.poll(() => holding || seen.includes(500), sceneWait).toBe(true);
  expect(seen).not.toContain(500);
  expect(holding).toBe(true);
  expect(scene.getNodeDisplayData("499")?.label).toBe("Ithaca 499");
  // A theme refresh or a camera redraw can arrive while the task is held.
  scene.refresh({ skipIndexation: true });
  scene.scheduleRender();
  await new Promise(requestAnimationFrame);
  expect(seen).not.toContain(500);
  show(false);
  gate.resolve();
  await resume();
  expect(seen).not.toContain(500);
  expect(scene.getGraph()).toBe(original);
  expect(scene.getNodeDisplayData("499")).toBeUndefined();
});

for (const configured of [true, false]) {
  for (const action of ["supersession", "resize"]) {
    test(`a queued drag cannot draw before ${action} in the ${configured ? "worker" : "fallback"} opening`, async (ctx) => {
      const { host, scene, show } = await mountGraph(ctx, configured);
      const original = scene.getGraph();
      const gate = Promise.withResolvers<void>();
      const resume = window.scheduler.yield.bind(window.scheduler);
      const add = vi.spyOn(Graph.prototype, "addEdgeWithKey");
      const assign = vi.spyOn(Graph.prototype, "updateEachNodeAttributes");
      const scheduled = vi.spyOn(scene, "scheduleRender");
      const project = vi.spyOn(scene, "framedGraphToViewport");
      const draws: { graph: Graph; width: number; size: number }[] = [];
      const draw = () => {
        const graph = scene.getGraph();
        if (graph.order)
          draws.push({
            graph,
            width: scene.getDimensions().width,
            size: graph.getNodeAttribute("0", "size"),
          });
      };
      scene.on("afterRender", draw);
      let dragged = false;
      let held = false;
      const pause = vi.spyOn(window.scheduler, "yield").mockImplementation(() => {
        if (scene.getGraph() !== original) {
          held = true;
          return gate.promise;
        }
        if (
          dragged ||
          add.mock.calls.length !== data.edges.length ||
          project.mock.calls.length < data.nodes.length
        )
          return resume();
        // Queue the real camera render just before setGraph. Keep this
        // continuation on the same task so the browser cannot draw first.
        const canvas = scene.getMouseCaptor().container;
        const x = scene.getCamera().x;
        scheduled.mockClear();
        canvas.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, clientX: 32, clientY: 100, button: 0 }),
        );
        canvas.dispatchEvent(
          new MouseEvent("mousemove", { bubbles: true, clientX: 82, clientY: 100, buttons: 1 }),
        );
        dragged = scene.getCamera().x !== x && scheduled.mock.calls.length > 0;
        return Promise.resolve();
      });
      ctx.onTestFinished(() => {
        gate.resolve();
        pause.mockRestore();
        scheduled.mockRestore();
        project.mockRestore();
        assign.mockRestore();
        add.mockRestore();
        scene.off("afterRender", draw);
      });
      show(true);
      await expect.poll(() => held, sceneWait).toBe(true);
      expect(dragged).toBe(true);
      const pending = scene.getGraph();
      expect(pending.order).toBe(500);
      await new Promise(requestAnimationFrame);
      expect(draws).toHaveLength(0);
      if (action === "supersession") {
        show(true, [...data.nodes].reverse());
        expect(scene.getGraph()).toBe(original);
      }
      host.style.width = "320px";
      gate.resolve();
      await expect.poll(() => scene.getNodeDisplayedLabels().size, sceneWait).toBeGreaterThan(0);
      const graph = scene.getGraph();
      const size = 4 * ((320 - 80) / Math.sqrt(500 * 600));
      expect(draws.length).toBeGreaterThan(0);
      for (const frame of draws) {
        expect(frame.graph).toBe(graph);
        expect(frame.width).toBe(320);
        expect(frame.size).toBe(size);
      }
      expect(assign).toHaveBeenCalledTimes(action === "supersession" ? 2 : 1);
      const matrix = assign.mock.contexts.at(-1) as Graph;
      const links = data.edges.map(({ source, target }) => ({
        source: String(source),
        target: String(target),
      }));
      const points = matrix.mapNodes((id, { x, y }) => ({ id, x, y, size }));
      expect(graph.mapNodes((id, { x, y, size }) => ({ id, x, y, size }))).toEqual(
        separateNodes(points, 320, 700, 0.5, links),
      );
    });
  }
}

for (const action of [
  "replacement",
  "unmount",
  "camera movement",
  "camera movement after indexing",
  "resize",
]) {
  test("a pending first label draw respects " + action, async (ctx) => {
    const { scene, show, host, unmount } = await mountGraph(ctx);
    const gate = Promise.withResolvers<void>();
    const resume = window.scheduler.yield.bind(window.scheduler);
    const project = vi.spyOn(scene, "framedGraphToViewport");
    const draws: Graph[] = [];
    const capture = () => {
      if (scene.getGraph().order) draws.push(scene.getGraph());
    };
    scene.on("afterRender", capture);
    let held = false;
    const pause = vi.spyOn(window.scheduler, "yield").mockImplementation(() => {
      if (held || project.mock.calls.length < data.nodes.length) return resume();
      if (action === "camera movement after indexing" && !scene.getGraph().order) return resume();
      held = true;
      return gate.promise;
    });
    ctx.onTestFinished(() => {
      gate.resolve();
      pause.mockRestore();
      project.mockRestore();
      scene.off("afterRender", capture);
    });
    show(true);
    await expect.poll(() => held || draws.length > 0, sceneWait).toBe(true);
    expect(draws).toHaveLength(0);
    expect(held).toBe(true);
    if (action === "replacement") show(false);
    if (action === "unmount") unmount();
    if (action.startsWith("camera movement")) {
      if (action === "camera movement after indexing")
        expect(scene.getNodeDisplayData("0")?.forceLabel).toBe(true);
      project.mockClear();
      scene.getCamera().setState({ x: 2 });
      await new Promise(requestAnimationFrame);
      expect(draws).toHaveLength(0);
    }
    if (action === "resize") {
      host.style.width = "320px";
      await expect.poll(() => scene.getDimensions().width, sceneWait).toBe(320);
    }
    gate.resolve();
    await resume();
    if (action === "resize") {
      await expect.poll(() => draws.length, sceneWait).toBe(1);
      expect(scene.getSetting("labelSize")).toBe(11);
      expect(
        scene.getGraph().filterNodes((key) => scene.getNodeDisplayData(key)?.forceLabel),
      ).toHaveLength(24);
    } else if (action.startsWith("camera movement")) {
      await expect.poll(() => draws.length, sceneWait).toBe(1);
      expect(project.mock.calls.length).toBeGreaterThanOrEqual(500);
      expect(
        scene.getGraph().filterNodes((key) => scene.getNodeDisplayData(key)?.forceLabel),
      ).toHaveLength(0);
    } else {
      expect(draws).toHaveLength(0);
      if (action === "replacement") expect(scene.getGraph().order).toBe(0);
      else expect(host.querySelector("canvas")).toBeNull();
    }
  });
}

for (const configured of [true, false]) {
  test(
    "the first force frame includes the final labels in the " +
      (configured ? "worker" : "fallback"),
    async (ctx) => {
      const { scene, show } = await mountGraph(ctx, configured);
      const frames: { graph: Graph; labels: string[] }[] = [];
      const capture = () => {
        const graph = scene.getGraph();
        if (graph.order) frames.push({ graph, labels: [...scene.getNodeDisplayedLabels()] });
      };
      scene.on("afterRender", capture);
      ctx.onTestFinished(() => {
        scene.off("afterRender", capture);
      });
      for (const phase of ["opening", "update"]) {
        frames.length = 0;
        const previous = scene.getGraph();
        // Reverse the tied ranks to displace every previously forced label.
        show(true, phase === "opening" ? data.nodes : [...data.nodes].reverse());
        const key = phase === "opening" ? "0" : "499";
        await expect
          .poll(
            () => scene.getGraph() !== previous && scene.getNodeDisplayData(key)?.forceLabel,
            sceneWait,
          )
          .toBe(true);
        await new Promise(requestAnimationFrame);
        const graph = scene.getGraph();
        const labels = [...scene.getNodeDisplayedLabels()];
        expect(labels.length).toBeGreaterThan(0);
        expect
          .soft(
            frames.filter((frame) => frame.graph === graph).map((frame) => frame.labels),
            phase,
          )
          .toEqual([labels]);
        const nodes = graph.mapNodes((id) => scene.getNodeDisplayData(id));
        const edges = graph.mapEdges((id) => scene.getEdgeDisplayData(id));
        expect(nodes.filter((n) => n?.forceLabel).length).toBeLessThan(graph.order);
        expect(edges.filter((e) => e && !e.hidden)).toHaveLength(data.edges.length);
        const camera = scene.getCamera().getState();
        scene.refresh();
        expect([...scene.getNodeDisplayedLabels()]).toEqual(labels);
        expect(graph.mapNodes((id) => scene.getNodeDisplayData(id))).toEqual(nodes);
        expect(graph.mapEdges((id) => scene.getEdgeDisplayData(id))).toEqual(edges);
        expect(scene.getCamera().getState()).toEqual(camera);
      }
    },
  );
}
