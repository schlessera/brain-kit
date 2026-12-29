import {
  registerStreamingMarkdownDom,
  unregisterStreamingMarkdownDom,
} from "./streaming-markdown-dom.js";

registerStreamingMarkdownDom();

import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { MarkdownContent } from "../../src/components/chat/markdown-content.js";
import { MermaidBlock } from "../../src/components/chat/mermaid-block.js";
import * as mermaid from "../../src/lib/mermaid.js";

const root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
const original = Object.getOwnPropertyDescriptor(globalThis, "scheduler");
const spy = spyOn(mermaid, "renderMermaidSvg").mockImplementation(
  async (source, theme) => `<svg><title>${theme} ${source.replaceAll(">", "&gt;")}</title></svg>`,
);
const paper = () =>
  spy.mock.calls.filter(([, theme]) => theme === "print").map(([source]) => source.trim());
const wait = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
const first = "graph LR; Troy-->Ogygia";
const last = "graph LR; Troy-->Ogygia-->Ithaca";
const file = (source: string) => (
  <BrainUiProvider root={root}>
    <MermaidBlock source={source} />
  </BrainUiProvider>
);
const answer = (source: string, streaming: boolean) => (
  <BrainUiProvider root={root}>
    <MarkdownContent content={"```mermaid\n" + source + "\n```"} streaming={streaming} />
  </BrainUiProvider>
);
function scheduler(value: unknown) {
  Object.defineProperty(globalThis, "scheduler", { configurable: true, value });
}
afterEach(async () => {
  await act(async () => cleanup());
  spy.mockClear();
  if (original) Object.defineProperty(globalThis, "scheduler", original);
  else Reflect.deleteProperty(globalThis, "scheduler");
});
afterAll(async () => {
  spy.mockRestore();
  root.dispose();
  await unregisterStreamingMarkdownDom();
});

test("a one-second pause in a streamed fence schedules no paper work, then the final source prints once", async () => {
  const priorities: string[] = [];
  scheduler({
    postTask: async (task: () => void, options: SchedulerPostTaskOptions) => {
      priorities.push(options.priority!);
      task();
    },
  });
  const view = render(answer(first, true));
  await waitFor(() => expect(spy.mock.calls.some(([s]) => s.trim() === first)).toBe(true), {
    timeout: watchdogMs(5000),
  });
  view.rerender(answer(last, true));
  await wait(1000);
  expect(paper()).toEqual([]);
  expect(priorities).toEqual([]);
  view.rerender(answer(last, false));
  await waitFor(() => expect(paper()).toEqual([last]), { timeout: watchdogMs(5000) });
  expect(priorities).toEqual(["background"]);
});

test("without postTask a file prints on the timer and never shows the previous source on paper", async () => {
  scheduler(undefined);
  const view = render(file(first));
  const printed = () => view.container.querySelector("[data-mermaid-print]");
  await waitFor(() => expect(printed()?.textContent).toContain(first), {
    timeout: watchdogMs(5000),
  });
  view.rerender(file(last));
  expect(printed()).toBeNull();
  await waitFor(() => expect(printed()?.textContent).toContain(last), {
    timeout: watchdogMs(5000),
  });
  expect(paper()).toEqual([first, last]);
});

test("a superseded source and an unmounted block cancel queued paper work", () => {
  const signals: AbortSignal[] = [];
  scheduler({
    postTask: async (_task: () => void, options: SchedulerPostTaskOptions) => {
      signals.push(options.signal!);
    },
  });
  const view = render(file(first));
  view.rerender(file(last));
  expect(signals.map((s) => s.aborted)).toEqual([true, false]);
  view.unmount();
  expect(signals.map((s) => s.aborted)).toEqual([true, true]);
});

const share = (source: string, streaming: boolean) => (
  <BrainUiProvider root={root}>
    <MarkdownContent
      content={"<share>\n```mermaid\n" + source + "\n```\n</share>"}
      streaming={streaming}
    />
  </BrainUiProvider>
);

test("a streaming share block with the print theme waits for completion", async () => {
  scheduler(undefined);
  const view = render(share(first, true));
  await waitFor(
    () => expect(view.container.querySelector('[data-renderer-mode="share"]')).toBeTruthy(),
    { timeout: watchdogMs(5000) },
  );
  await wait(1000);
  expect(paper()).toEqual([]);
  view.rerender(share(last, false));
  await waitFor(
    () =>
      expect(
        view.container.querySelector('[data-renderer-mode="share"] svg title')?.textContent,
      ).toContain(last),
    { timeout: watchdogMs(5000) },
  );
  expect(paper()).toEqual([last]);
});

test("a failed share replacement keeps only the current source on white", async () => {
  scheduler(undefined);
  const view = render(share(first, false));
  const block = () => view.container.querySelector('[data-renderer-mode="share"]')!;
  await waitFor(() => expect(block()?.querySelector("svg title")?.textContent).toContain(first), {
    timeout: watchdogMs(5000),
  });
  spy.mockResolvedValueOnce(null);
  view.rerender(share(last, false));
  await waitFor(() => expect(paper()).toEqual([first, last]), { timeout: watchdogMs(5000) });
  expect(block().querySelector("svg title")).toBeNull();
  expect(block().querySelector("pre[data-theme=print]")?.textContent?.trim()).toBe(last);
});
