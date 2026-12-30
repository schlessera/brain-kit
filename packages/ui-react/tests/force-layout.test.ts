/// <reference path="../src/components/graph/lib/force-atlas.d.ts" />
import { expect, spyOn, test } from "bun:test";
import { layoutForceGraph, type ForceJob } from "../src/components/graph/lib/force-layout.js";
import * as fallback from "../src/components/graph/lib/force-iterate.js";
import defaults from "graphology-layout-forceatlas2/defaults.js";
import * as helpers from "graphology-layout-forceatlas2/helpers.js";
import upstream from "graphology-layout-forceatlas2/iterate.js";
import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
function fixture(count = 500) {
  const graph = new Graph({ type: "directed", multi: false });
  for (let i = 0; i < count; i++) {
    const angle = (2 * Math.PI * i) / count;
    graph.addNode(String(i), { x: Math.cos(angle), y: Math.sin(angle) });
  }
  for (let i = 0; i < count; i++) graph.addEdge(String(i), String((i + 1) % count));
  return graph;
}
function coordinates(graph: Graph) {
  return graph.mapNodes((_, attrs) => [attrs.x, attrs.y]);
}

// SHA-256 of all 1,000 Float32 coordinates produced by the pre-change assign.
const golden = "48c0a87102af366486415cd11465b8e38b0c4869dc5a9614cb9a0a7b1651debb";
test("500 nodes keep the synchronous ForceAtlas2 coordinates in a worker and across yields", async () => {
  const reference = fixture();
  forceAtlas2.assign(reference, {
    iterations: 150,
    settings: { ...forceAtlas2.inferSettings(reference), barnesHutOptimize: true },
  });
  const expected = coordinates(reference);
  expect(
    new Bun.CryptoHasher("sha256").update(new Float32Array(expected.flat())).digest("hex"),
  ).toBe(golden);
  for (const url of [new URL("../src/graph-layout-worker.ts", import.meta.url).pathname, ""]) {
    const graph = fixture();
    const path = await layoutForceGraph(graph, url, new AbortController().signal);
    expect(path).toBe(url ? "worker" : "fallback");
    expect(coordinates(graph)).toEqual(expected);
  }
});

class HeldWorker {
  static pending: HeldWorker[] = [];
  terminated = false;
  job!: ForceJob;
  onmessage!: (event: { data: Float32Array }) => void;
  onerror!: (event: { preventDefault(): void }) => void;
  postMessage(job: ForceJob, transfer: ArrayBuffer[]) {
    this.job = structuredClone(job, { transfer });
    HeldWorker.pending.push(this);
  }
  terminate() {
    this.terminated = true;
  }
}

async function hold(run: () => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: HeldWorker });
  try {
    await run();
  } finally {
    Object.defineProperty(globalThis, "Worker", original);
    HeldWorker.pending = [];
  }
}

test("a superseded scene cannot apply a late worker result", () =>
  hold(async () => {
    const graph = fixture();
    const stopped = new AbortController();
    const old = layoutForceGraph(graph, "worker", stopped.signal);
    stopped.abort();
    const latest = layoutForceGraph(graph, "worker", new AbortController().signal);
    const [first, second] = HeldWorker.pending;
    second!.job.nodes[0] = 42;
    second!.onmessage({ data: second!.job.nodes });
    expect(await latest).toBe("worker");
    first!.onmessage({ data: first!.job.nodes });
    expect(await old).toBeUndefined();
    expect(graph.getNodeAttribute("0", "x")).toBe(42);
    expect(HeldWorker.pending.map((w) => w.terminated)).toEqual([true, true]);
  }));

test("a worker error after transfer restarts from the original graph", () =>
  hold(async () => {
    const graph = fixture();
    const running = layoutForceGraph(graph, "worker", new AbortController().signal);
    const worker = HeldWorker.pending[0]!;
    worker.job.nodes.fill(0);
    worker.onerror({ preventDefault() {} });
    expect(await running).toBe("fallback");
    expect(
      new Bun.CryptoHasher("sha256")
        .update(new Float32Array(coordinates(graph).flat()))
        .digest("hex"),
    ).toBe(golden);
  }));

test("the fallback yields before starting another iteration when a slice is spent", async () => {
  const clock = Object.getOwnPropertyDescriptor(performance, "now");
  const scheduler = Object.getOwnPropertyDescriptor(globalThis, "scheduler");
  let time = 0;
  let slices = 0;
  const iterate = fallback.default;
  // Charge the full slice at the end of each complete iteration, regardless
  // of how many checkpoints that iteration visits.
  const calls = spyOn(fallback, "default").mockImplementation(function* (...args) {
    const result = yield* iterate(...args);
    time += 4;
    return result;
  });
  try {
    Object.defineProperty(performance, "now", { configurable: true, value: () => time });
    Object.defineProperty(globalThis, "scheduler", {
      configurable: true,
      value: {
        yield: async () => {
          slices++;
        },
      },
    });
    const graph = fixture();
    expect(await layoutForceGraph(graph, "", new AbortController().signal)).toBe("fallback");
    expect(calls).toHaveBeenCalledTimes(150);
    expect(slices).toBe(150);
    expect(
      new Bun.CryptoHasher("sha256")
        .update(new Float32Array(coordinates(graph).flat()))
        .digest("hex"),
    ).toBe(golden);
  } finally {
    calls.mockRestore();
    if (scheduler) Object.defineProperty(globalThis, "scheduler", scheduler);
    else Reflect.deleteProperty(globalThis, "scheduler");
    if (clock) Object.defineProperty(performance, "now", clock);
    else Reflect.deleteProperty(performance, "now");
  }
});

for (const outcome of ["paint", "hidden", "abort before first", "abort after slow"]) {
  test("fallback frames before cold work and after slow batches · " + outcome, async () => {
    const clock = Object.getOwnPropertyDescriptor(performance, "now");
    const globals = ["scheduler", "requestAnimationFrame", "cancelAnimationFrame"].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    const controller = new AbortController();
    const graph = fixture();
    const before = coordinates(graph);
    const order: string[] = [];
    let first = true;
    try {
      // Only the first iteration exceeds a frame. A hidden tab never calls
      // the frame callback, so layout must also advance on the timer.
      Object.defineProperty(globalThis, "scheduler", {
        configurable: true,
        value: {
          yield: async () => {
            order.push("task");
          },
        },
      });
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        configurable: true,
        value: (paint: FrameRequestCallback) => {
          order.push("request");
          if (outcome === "abort before first" || (outcome === "abort after slow" && !first))
            queueMicrotask(() => controller.abort());
          else if (outcome !== "hidden") queueMicrotask(() => paint(20));
          return 23;
        },
      });
      Object.defineProperty(globalThis, "cancelAnimationFrame", {
        configurable: true,
        value: (handle: number) => order.push("cancel " + handle),
      });
      Object.defineProperty(performance, "now", {
        configurable: true,
        value: () => {
          if (!first) return 20;
          first = false;
          return 0;
        },
      });
      const path = await layoutForceGraph(graph, "", controller.signal);
      const frame = ["request", "cancel 23"];
      const expected = outcome === "abort before first" ? frame : [...frame, "task", ...frame];
      if (outcome.startsWith("abort")) {
        expect(order).toEqual(expected);
        expect(path).toBeUndefined();
        expect(coordinates(graph)).toEqual(before);
      } else {
        expect(path).toBe("fallback");
        expect(order).toEqual([...expected, ...Array(15).fill("task")]);
        expect(
          new Bun.CryptoHasher("sha256")
            .update(new Float32Array(coordinates(graph).flat()))
            .digest("hex"),
        ).toBe(golden);
      }
    } finally {
      for (const [key, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      if (clock) Object.defineProperty(performance, "now", clock);
      else Reflect.deleteProperty(performance, "now");
    }
  });
}

test("a superseding scene can interrupt an iteration before it applies any forces", async () => {
  const graph = fixture();
  const controller = new AbortController();
  const clock = Object.getOwnPropertyDescriptor(performance, "now");
  const scheduler = Object.getOwnPropertyDescriptor(globalThis, "scheduler");
  const before = coordinates(graph);
  let nodes: Float32Array;
  const make = helpers.graphToByteArrays;
  const matrices = spyOn(helpers, "graphToByteArrays").mockImplementation((...args) => {
    const job = make(...args);
    nodes = job.nodes;
    return job;
  });
  let time = 0;
  let slices = 0;
  let partial: Float32Array | undefined;
  try {
    Object.defineProperty(performance, "now", { configurable: true, value: () => (time += 4) });
    Object.defineProperty(globalThis, "scheduler", {
      configurable: true,
      value: {
        yield: async () => {
          slices++;
          // Stop once the tree walk has accumulated a force. A whole
          // iteration would already have written the next coordinates.
          if (nodes.some((v, i) => i % 10 === 2 && v !== 0)) {
            partial = nodes.slice();
            controller.abort();
          }
        },
      },
    });
    expect(await layoutForceGraph(graph, "", controller.signal)).toBeUndefined();
    expect(partial).toBeDefined();
    expect(coordinates(graph)).toEqual(before);
    expect(nodes!).toEqual(partial!);
    expect(partial!.filter((_, i) => i % 10 < 2)).toEqual(new Float32Array(before.flat()));
    expect(slices).toBeGreaterThan(2);
  } finally {
    matrices.mockRestore();
    if (scheduler) Object.defineProperty(globalThis, "scheduler", scheduler);
    else Reflect.deleteProperty(globalThis, "scheduler");
    if (clock) Object.defineProperty(performance, "now", clock);
    else Reflect.deleteProperty(performance, "now");
  }
});

test("the private kernel differs from the pinned source only in typing and checkpoints", async () => {
  const pkg = new URL("../", import.meta.url);
  const local = await Bun.file(new URL("package.json", pkg)).json();
  const path = import.meta.resolve("graphology-layout-forceatlas2/iterate.js");
  const installed = await Bun.file(new URL("package.json", path)).json();
  expect(local.dependencies["graphology-layout-forceatlas2"]).toBe("0.10.1");
  expect(installed.version).toBe("0.10.1");
  expect(await Bun.file(new URL("LICENSE", pkg)).text()).toContain(
    await Bun.file(new URL("LICENSE.txt", path)).text(),
  );
  const source = await Bun.file(new URL(path)).text();
  expect(new Bun.CryptoHasher("sha256").update(source).digest("hex")).toBe(
    "a20b1bbc2e5dfb94fc09f8ce75acf600974893a658a5e188bb2e429598cd2276",
  );
  const copy = await Bun.file(new URL("src/components/graph/lib/force-iterate.ts", pkg)).text();
  // Reconstruct the pinned source byte for byte, including the geometry
  // constants. Only the declarations and checkpoint statements may differ.
  const signature = `// prettier-ignore
export default function* iterate(
  options: Required<ForceAtlas2Settings>,
  NodeMatrix: Float32Array,
  EdgeMatrix: Float32Array,
) {
  let visits = 0;`;
  const checkpoints = /^ +if \(\(\+\+visits & 511\) === 0\) yield;\n/gm;
  expect(copy.match(checkpoints)).toHaveLength(13);
  const original = copy
    .replace(/^(?:\/\/[^\n]*\n){3}import type .*?;\n\n/, "/* eslint no-constant-condition: 0 */\n")
    .replace(signature, "module.exports = function iterate(options, NodeMatrix, EdgeMatrix) {")
    .replace("RegionMatrix: number[]", "RegionMatrix")
    .replaceAll("!: number", "")
    .replace(checkpoints, "")
    .replace(/\}\n$/, "};\n");
  expect(original).toBe(source);
});

for (const count of [150, 300, 301, 500, 501]) {
  test("both matrices match upstream after every resumed iteration at " + count + " nodes", () => {
    const graph = fixture(count);
    const settings = {
      ...defaults,
      ...forceAtlas2.inferSettings(graph),
      barnesHutOptimize: count > 300,
    };
    const reference = helpers.graphToByteArrays(graph, () => 1);
    const sliced = helpers.graphToByteArrays(graph, () => 1);
    let checkpoints = 0;
    const turns = count <= 150 ? 300 : count <= 500 ? 150 : 60;
    for (let i = 0; i < turns; i++) {
      upstream(settings, reference.nodes, reference.edges);
      const step = fallback.default(settings, sliced.nodes, sliced.edges);
      while (!step.next().done) checkpoints++;
      for (const matrix of ["nodes", "edges"] as const) {
        expect(
          new Uint8Array(sliced[matrix].buffer),
          matrix + " after iteration " + (i + 1),
        ).toEqual(new Uint8Array(reference[matrix].buffer));
      }
    }
    expect(checkpoints).toBeGreaterThan(turns);
  });
}
