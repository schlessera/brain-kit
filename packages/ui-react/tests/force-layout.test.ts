import { expect, test } from "bun:test";
import { layoutForceGraph, type ForceJob } from "../src/components/graph/lib/force-layout.js";
import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
function fixture() {
  const graph = new Graph({ type: "directed", multi: false });
  for (let i = 0; i < 500; i++) {
    const angle = (2 * Math.PI * i) / 500;
    graph.addNode(String(i), { x: Math.cos(angle), y: Math.sin(angle) });
  }
  for (let i = 0; i < 500; i++) graph.addEdge(String(i), String((i + 1) % 500));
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
  try {
    // Each iteration consumes the four milliseconds available to this slice.
    Object.defineProperty(performance, "now", { configurable: true, value: () => (time += 4) });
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
    expect(slices).toBe(150);
    expect(
      new Bun.CryptoHasher("sha256")
        .update(new Float32Array(coordinates(graph).flat()))
        .digest("hex"),
    ).toBe(golden);
  } finally {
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
