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
