/**
 * Browser commands that record every request the page makes, read from
 * Playwright on the Node side (#43).
 *
 * A request made on the reader's behalf is the thing the link card must never
 * do, and nothing inside the page can observe that completely: Resource
 * Timing misses a request that failed, and a spy on `fetch` misses an `<img>`,
 * a prefetch or a navigation. Playwright's `request` event sees them all,
 * because it sits on the browser's network stack rather than inside the page.
 *
 * Registered on the `visual` project in `vitest.config.ts`; typed for tests by
 * the `BrowserCommands` augmentation in `link-card.visual.tsx`.
 */
/// <reference types="@vitest/browser-playwright" />
import type { BrowserCommand, BrowserCommandContext } from "vitest/node";
import { until } from "../../../../tests/helpers/until";

type Page = BrowserCommandContext["page"];
type Request = Awaited<ReturnType<Page["waitForRequest"]>>;

interface RequestLog {
  urls: string[];
  /** Asked for and not yet answered in full. */
  open: Set<Request>;
  /** When a request last started or ended. */
  changed: number;
}

const logs = new WeakMap<object, RequestLog>();

const QUIET_MS = 500;

/**
 * Waits until no request has started, ended or been open for {@link QUIET_MS}.
 * Playwright's own page-wide `networkidle` cannot say this: a frame that was
 * idle once and then asked for something more is never idle again there, and
 * the wait for it does not end (#6576).
 */
const quiet = (log: RequestLog) =>
  until(
    () => log.open.size === 0 && performance.now() - log.changed >= QUIET_MS,
    () => `a quiet page; still open: ${[...log.open].map((request) => request.url()).join(" ")}`,
    10_000,
  );

/** Starts (or restarts) recording this page's requests. */
export const startRequestLog: BrowserCommand<[]> = async (ctx) => {
  const page = ctx.page;
  const existing = logs.get(page);
  if (existing) {
    existing.urls.length = 0;
    return;
  }
  const log: RequestLog = { urls: [], open: new Set(), changed: performance.now() };
  logs.set(page, log);
  // The whole browser context, not the one page: opening a link in a new tab
  // is a new page, and its request is the navigation this exists to catch.
  const context = page.context();
  context.on("request", (request) => {
    log.urls.push(request.url());
    log.open.add(request);
    log.changed = performance.now();
  });
  const ended = (request: Request) => {
    log.open.delete(request);
    log.changed = performance.now();
  };
  context.on("requestfinished", ended);
  context.on("requestfailed", ended);
  // What the page is already waiting for can still lead to more. `body` waits
  // for the end of one nobody listened to; `finished` does not hear of it.
  for (const request of await page.requests()) {
    log.open.add(request);
    const end = () => ended(request);
    void request
      .response()
      .then((response) => response?.body())
      .then(end, end);
  }
};

/**
 * Every request URL recorded since `startRequestLog`.
 * `settle` first opens a fresh, empty child document, which fetches a fresh
 * same-origin URL, and then waits for {@link quiet}. A request the page had
 * asked for by then was asked for before the child's, so it is in the log;
 * every request still reaches real Vite.
 */
export const requestLog: BrowserCommand<[options?: { settle: boolean }], string[]> = async (
  ctx,
  options,
) => {
  const log = logs.get(ctx.page);
  if (options?.settle) {
    const url = new URL(ctx.page.url());
    url.searchParams.set("request-log-boundary", crypto.randomUUID());
    const probeUrl = url.href;
    const id = `request-log-${crypto.randomUUID()}`;
    try {
      const attached = ctx.page.waitForEvent("frameattached");
      await ctx.page.evaluate(
        ({ id, probeUrl }) => {
          const frame = document.createElement("iframe");
          frame.id = id;
          frame.hidden = true;
          frame.srcdoc = `<!doctype html><title>Request log boundary</title><script>
          fetch(${JSON.stringify(probeUrl)}, { cache: "no-store" })
            .then(response => { if (!response.ok) throw new Error("Boundary fetch failed"); return response.arrayBuffer(); })
            .then(() => document.documentElement.dataset.complete = "true");
        </script>`;
          document.body.append(frame);
        },
        { id, probeUrl },
      );
      const frame = await attached;
      await frame.waitForFunction(() => document.documentElement.dataset.complete === "true");
      if (log) await quiet(log);
    } finally {
      await ctx.page.evaluate((id) => document.getElementById(id)?.remove(), id);
    }
  }
  return [...(log?.urls ?? [])];
};
