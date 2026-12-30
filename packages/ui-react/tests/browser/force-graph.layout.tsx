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

async function mountGraph(ctx: TestContext) {
  const { host, ui, react } = await setup(ctx, true);
  const spy = vi.spyOn(Sigma.prototype, "refresh");
  ctx.onTestFinished(() => spy.mockRestore());
  const show = (force: boolean) =>
    flushSync(() =>
      react.render(
        <BrainUiProvider root={ui}>
          <GraphCanvas
            data={force ? { ...data } : { nodes: [], edges: [], truncated: false }}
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
  return { host, scene, show };
}

for (const configured of [true, false]) {
  test(
    "500-node force layout avoids long tasks " +
      (configured ? "in a module worker" : "in yielding batches"),
    async (ctx) => {
      const { ui, react } = await setup(ctx, configured);
      // Long tasks carry frame attribution only. Mark every task in the
      // update, including the worker reply, each continuation and the label
      // refresh after publication. Unrelated work can run while we wait.
      const marks: { phase: string; at: number }[] = [];
      const long: { phase: string; duration: number }[] = [];
      const record = (entries: PerformanceEntry[]) => {
        for (const { startTime, duration } of entries) {
          // Chromium truncates a 50.4 ms task to 50. Count it conservatively.
          if (duration < 50) continue;
          const mark = marks.find(({ at }) => startTime <= at && at <= startTime + duration + 1);
          if (mark) long.push({ phase: mark.phase, duration });
        }
      };
      const observer = new PerformanceObserver((list) => record(list.getEntries()));
      const mark = (phase: string) => {
        // Duration has whole-ms precision. Attribute completed tasks before
        // adding a new marker, or the 1 ms rounding allowance can charge a
        // continuation for an unrelated task that ended just before it.
        record(observer.takeRecords());
        const at = performance.now();
        marks.push({ phase, at });
      };
      const postMessage = Worker.prototype.postMessage;
      let reply: Float32Array | undefined;
      const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
        this: Worker,
        ...args
      ) {
        mark("worker start");
        this.addEventListener(
          "message",
          (event) => {
            mark("worker reply");
            reply = event.data;
          },
          { capture: true, once: true },
        );
        return postMessage.apply(this, args);
      });
      // ForceAtlas2's assignLayoutChanges writes both paths' final matrix
      // through this call. Separate iteration yields from later display work.
      const assign = vi.spyOn(Graph.prototype, "updateEachNodeAttributes");
      const resume = window.scheduler.yield.bind(window.scheduler);
      const yieldTask = vi.spyOn(window.scheduler, "yield").mockImplementation(async () => {
        await resume();
        mark("continuation");
      });
      ctx.onTestFinished(() => {
        observer.disconnect();
        post.mockRestore();
        assign.mockRestore();
        yieldTask.mockRestore();
      });
      let observing = false;
      let painted: Graph | undefined;
      let labeling: Graph | undefined;
      const createContext = Sigma.prototype.createWebGLContext;
      const contexts = vi.spyOn(Sigma.prototype, "createWebGLContext").mockImplementation(function (
        this: Sigma,
        id,
        options,
      ) {
        mark("WebGL " + id);
        return createContext.call(this, id, options);
      });
      ctx.onTestFinished(() => contexts.mockRestore());
      const refresh = Sigma.prototype.refresh;
      const refreshSpy = vi.spyOn(Sigma.prototype, "refresh").mockImplementation(function (
        this: Sigma,
        options,
      ) {
        mark(observing ? "refresh" : "first refresh");
        // On update the old label set may already match some new nodes.
        // Wait for this scene's own synchronous label pass after setGraph.
        if (options?.skipIndexation && options.schedule === false) labeling = this.getGraph();
        if (!observing) {
          observing = true;
          this.on("beforeRender", () => mark("render"));
          // beforeRender marks the entire synchronous draw. A second marker
          // at its end can land on the next task's rounded start timestamp.
          this.on("afterRender", () => {
            if (
              labeling === this.getGraph() &&
              this.getGraph().order === 500 &&
              this.getNodeDisplayedLabels().size
            )
              painted = this.getGraph();
          });
        }
        return refresh.call(this, options);
      });
      ctx.onTestFinished(() => refreshSpy.mockRestore());
      await new Promise(requestAnimationFrame);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(PerformanceObserver.supportedEntryTypes).toContain("longtask");
      for (const phase of ["opening", "update"]) {
        const previous = painted;
        marks.length = 0;
        post.mockClear();
        assign.mockClear();
        yieldTask.mockClear();
        reply = undefined;
        observer.observe({ type: "longtask" });
        await new Promise<void>((resolve) =>
          setTimeout(() => {
            mark(phase);
            if (phase === "opening") {
              react.render(
                <BrainUiProvider root={ui}>
                  <Profiler id="page" onRender={() => mark("page commit")}>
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
          .poll(() => !!painted && painted !== previous, { timeout: watchdogMs(15_000) })
          .toBe(true);
        await new Promise(requestAnimationFrame);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        record(observer.takeRecords());
        observer.disconnect();
        expect(long, phase).toEqual([]);
        expect(contexts.mock.calls.map(([id]) => id)).toEqual(["edges", "nodes", "hoverNodes"]);
        expect(post).toHaveBeenCalledTimes(configured ? 1 : 0);
        expect(assign).toHaveBeenCalledTimes(1);
        const assigned = assign.mock.invocationCallOrder[0]!;
        const yields = yieldTask.mock.invocationCallOrder;
        const initialized = refreshSpy.mock.invocationCallOrder[0]!;
        const beforeAssign = yields.filter((order) => order > initialized && order < assigned);
        if (configured) {
          expect(reply).toBeInstanceOf(Float32Array);
          expect(reply).toHaveLength(500 * 10);
          expect(beforeAssign).toHaveLength(1);
          expect(beforeAssign.at(-1)).toBeLessThan(post.mock.invocationCallOrder[0]!);
        } else {
          expect(beforeAssign.length).toBeGreaterThanOrEqual(16);
        }
        expect(yields.filter((order) => order > assigned).length).toBeGreaterThanOrEqual(3);

        // Compare only after measuring. Slicing must preserve every pass and
        // the original order of the links and nodes, including collision ties.
        const scene = refreshSpy.mock.contexts[0] as Sigma;
        const display = scene.getGraph();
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

test("a superseded force scene cannot publish after its last yield", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  const publish = vi.spyOn(scene, "setGraph");
  const addEdge = vi.spyOn(Graph.prototype, "addEdge");
  const resume = window.scheduler.yield.bind(window.scheduler);
  const ready = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const pause = vi.spyOn(window.scheduler, "yield").mockImplementation(() => {
    // The position graph and the detached display graph are both complete.
    if (addEdge.mock.calls.length !== 2 * data.edges.length) return resume();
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
    await expect.poll(() => jobs.length).toBe(index + 1);
    const { worker, nodes } = jobs[index]!;
    return {
      nodes,
      finish: () => worker.dispatchEvent(new MessageEvent("message", { data: nodes })),
    };
  };
}

test("successive force updates retain the visible graph and its survivor seeds", async (ctx) => {
  const { scene, show } = await mountGraph(ctx);
  show(true);
  await expect.poll(() => scene.getNodeDisplayedLabels().size).toBeGreaterThan(0);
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
  await expect.poll(() => scene.getGraph() !== visible).toBe(true);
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
        const add = vi.spyOn(Graph.prototype, "addEdge");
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
      await expect.poll(() => scene.getGraph().order).toBe(500);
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
  await expect.poll(() => contexts.mock.calls.length).toBe(1);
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

async function interactivePage(ctx: TestContext) {
  const { host, ui, react } = await setup(ctx, true, ring(6));
  const refresh = vi.spyOn(Sigma.prototype, "refresh");
  ctx.onTestFinished(() => refresh.mockRestore());
  react.render(
    <BrainUiProvider root={ui}>
      <GraphPage />
    </BrainUiProvider>,
  );
  await expect
    .poll(() => (refresh.mock.contexts[0] as Sigma | undefined)?.getNodeDisplayedLabels().size)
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

for (const id of [4, 1]) {
  test(
    "a pending scene reconciles mouse hover and selection of " +
      (id === 4 ? "a removed node" : "a survivor"),
    async (ctx) => {
      const { scene, state, replace } = await interactivePage(ctx);
      const job = holdJobs(ctx);
      replace();
      const pending = await job(0);
      const old = scene.getGraph();
      expect(old.order).toBe(6);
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
      pending.finish();
      await expect.poll(() => scene.getGraph().order).toBe(4);
      const expected = id === 4 ? null : id;
      await expect
        .poll(() => [state().hoveredId, state().selectedId])
        .toEqual([expected, expected]);
      await expect.poll(() => scene.getNodeDisplayedLabels().size).toBeGreaterThan(0);
      const graph = scene.getGraph();
      expect(scene.getEdgeDisplayData(graph.edge("0", "1")!)?.hidden).toBe(false);
      expect(scene.getEdgeDisplayData(graph.edge("2", "3")!)?.hidden).toBe(id === 1);
      expect(scene.getNodeDisplayData("1")?.highlighted).toBe(id === 1);
    },
  );
}

test("a failed async build reaches the canvas boundary and Retry publishes a valid replacement", async (ctx) => {
  const { host, scene, replace } = await interactivePage(ctx);
  const publish = vi.spyOn(Sigma.prototype, "setGraph");
  ctx.onTestFinished(() => publish.mockRestore());
  const invalid = ring(4);
  invalid.nodes.push(invalid.nodes[0]!);
  replace(invalid);
  const alert = () => host.querySelector('[data-lazy-chunk-error="graph-canvas"]');
  await expect.poll(alert).not.toBeNull();
  expect(publish).not.toHaveBeenCalled();
  replace();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect
    .poll(() => (publish.mock.contexts.at(-1) as Sigma | undefined)?.getGraph().order)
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
    await expect.poll(() => pause.mock.calls.length).toBe(1);
    if (action === "unmount") flushSync(() => react.render(null));
    else replace(ring(5));
    gate.reject(new Error("Cancelled scene"));
    await new Promise(requestAnimationFrame);
    if (action === "supersession") {
      await expect.poll(() => scene.getGraph().order).toBe(5);
      expect(publish).toHaveBeenCalledTimes(1);
    } else expect(publish).not.toHaveBeenCalled();
    expect(host.querySelector("[data-lazy-chunk-error]")).toBeNull();
  });
}
