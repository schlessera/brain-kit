/// <reference types="vite/client" />
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import workerUrl from "@schlessera/brain-ui-react/graph-layout-worker?url";
import { expect, test, type TestContext, vi } from "vitest";
import { commands } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import Graph from "graphology";
import Sigma from "sigma";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { separateNodes } from "../../src/components/graph/lib/separate-nodes.js";
import type { ForceJob } from "../../src/components/graph/lib/force-layout.js";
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

async function mountGraph(ctx: TestContext, configured: boolean) {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;width:900px;height:700px";
  const style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  document.body.append(host);
  const ui = createBrainUiRoot({
    storage: null,
    config: { graphLayoutWorkerUrl: configured ? workerUrl : "" },
  });
  const react = createRoot(host);
  const spy = vi.spyOn(Sigma.prototype, "refresh");
  ctx.onTestFinished(() => {
    flushSync(() => react.unmount());
    ui.dispose();
    host.remove();
    style.remove();
    spy.mockRestore();
  });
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
  // Initialise WebGL before measuring the scene update.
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
      const { scene, show } = await mountGraph(ctx, configured);
      // Long tasks carry frame attribution only. Mark every task in the
      // update, including the worker reply, each continuation and the label
      // refresh after publication. Unrelated work can run while we wait.
      const marks: { phase: string; at: number }[] = [];
      const long: { phase: string; duration: number }[] = [];
      const record = (entries: PerformanceEntry[]) => {
        for (const { startTime, duration } of entries) {
          if (duration <= 50) continue;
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
        return at;
      };
      const postMessage = Worker.prototype.postMessage;
      let reply: Float32Array | undefined;
      const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
        this: Worker,
        ...args
      ) {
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
      const refresh = scene.refresh.bind(scene);
      const refreshSpy = vi.spyOn(scene, "refresh").mockImplementation((options) => {
        mark("refresh");
        return refresh(options);
      });
      ctx.onTestFinished(() => refreshSpy.mockRestore());
      let painted = 0;
      scene.on("beforeRender", () => mark("render"));
      scene.on("afterRender", () => {
        const at = mark("rendered");
        if (!painted && scene.getGraph().order === 500) painted = at;
      });
      await new Promise(requestAnimationFrame);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(PerformanceObserver.supportedEntryTypes).toContain("longtask");
      observer.observe({ type: "longtask" });
      const started = await new Promise<number>((resolve) =>
        setTimeout(() => {
          resolve(mark("setup"));
          show(true);
        }, 0),
      );
      await expect
        .poll(() => scene.getNodeDisplayedLabels().size, { timeout: watchdogMs(15_000) })
        .toBeGreaterThan(0);
      expect(painted).toBeGreaterThan(started);
      await new Promise(requestAnimationFrame);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      record(observer.takeRecords());
      expect(long).toEqual([]);
      expect(post).toHaveBeenCalledTimes(configured ? 1 : 0);
      expect(assign).toHaveBeenCalledTimes(1);
      const assigned = assign.mock.invocationCallOrder[0]!;
      const yields = yieldTask.mock.invocationCallOrder;
      const beforeAssign = yields.filter((order) => order < assigned);
      if (configured) {
        expect(reply).toBeInstanceOf(Float32Array);
        expect(reply).toHaveLength(500 * 10);
        expect(beforeAssign).toHaveLength(1);
        expect(beforeAssign[0]).toBeLessThan(post.mock.invocationCallOrder[0]!);
      } else {
        expect(beforeAssign.length).toBeGreaterThanOrEqual(16);
      }
      expect(yields.length - beforeAssign.length).toBeGreaterThanOrEqual(3);

      // Compare only after measuring. Slicing must preserve every pass and
      // the original order of the links and nodes, including collision ties.
      const display = scene.getGraph();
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
        separateNodes(positions(assign.mock.contexts[0] as Graph), width, height, 0.5, links),
      );
    },
  );
}

test("a superseded force scene cannot publish after its last yield", async (ctx) => {
  const { scene, show } = await mountGraph(ctx, true);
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
  const { scene, show } = await mountGraph(ctx, true);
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

test("resizing during layout uses current radii and separation at publication", async (ctx) => {
  const { host, scene, show } = await mountGraph(ctx, true);
  const job = holdJobs(ctx);
  show(true);
  const { nodes, finish } = await job(0);
  host.style.width = "320px";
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
});
