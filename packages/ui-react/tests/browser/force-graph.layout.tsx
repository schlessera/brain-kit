/// <reference types="vite/client" />
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import workerUrl from "@schlessera/brain-ui-react/graph-layout-worker?url";
import { expect, test, vi } from "vitest";
import { commands } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import Sigma from "sigma";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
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
for (const configured of [true, false]) {
  test(
    "500-node force layout avoids long tasks " +
      (configured ? "in a module worker" : "in yielding batches"),
    async (ctx) => {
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
      const post = vi.spyOn(Worker.prototype, "postMessage");
      // Long tasks carry frame attribution only. Mark the tasks that actually
      // run scene setup, a batch or final placement, so unrelated work while
      // the worker is running cannot be mistaken for layout.
      const layoutTasks: number[] = [];
      const resume = window.scheduler.yield.bind(window.scheduler);
      const yieldTask = vi.spyOn(window.scheduler, "yield").mockImplementation(async () => {
        await resume();
        layoutTasks.push(performance.now());
      });
      const long: PerformanceEntry[] = [];
      const observer = new PerformanceObserver((list) => long.push(...list.getEntries()));
      ctx.onTestFinished(() => {
        observer.disconnect();
        flushSync(() => react.unmount());
        ui.dispose();
        host.remove();
        style.remove();
        spy.mockRestore();
        post.mockRestore();
        yieldTask.mockRestore();
      });
      const show = (force: boolean) =>
        flushSync(() =>
          react.render(
            <BrainUiProvider root={ui}>
              <GraphCanvas
                data={force ? data : { nodes: [], edges: [], truncated: false }}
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
      let painted = 0;
      scene.on("afterRender", () => {
        if (!painted && scene.getGraph().order === 500) {
          painted = performance.now();
          layoutTasks.push(painted);
        }
      });
      await new Promise(requestAnimationFrame);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(PerformanceObserver.supportedEntryTypes).toContain("longtask");
      observer.observe({ type: "longtask" });
      const started = await new Promise<number>((resolve) =>
        setTimeout(() => {
          layoutTasks.push(performance.now());
          resolve(layoutTasks[0]!);
          show(true);
        }, 0),
      );
      await expect.poll(() => painted, { timeout: watchdogMs(15_000) }).toBeGreaterThan(started);
      await new Promise(requestAnimationFrame);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      long.push(...observer.takeRecords());
      // Include the complete task that published the layout, even when it
      // extends past the first render. Later camera and paint work is separate.
      expect(
        long
          .filter(
            (t) =>
              t.duration > 50 &&
              layoutTasks.some((at) => t.startTime <= at && t.startTime + t.duration + 1 >= at),
          )
          .map((t) => t.duration),
      ).toEqual([]);
      expect(post).toHaveBeenCalledTimes(configured ? 1 : 0);
      if (configured) expect(yieldTask).not.toHaveBeenCalled();
      else expect(yieldTask.mock.calls.length).toBeGreaterThanOrEqual(14);
    },
  );
}
