/// <reference types="@vitest/browser-playwright" />
import type { BrowserCommand, BrowserCommandContext } from "vitest/node";
import { upright } from "../../../ui-kit/stories/photos/_harbour.ts";
import { watchdogMs } from "../../../../scripts/test-deadlines.ts";

/**
 * The host's photo route, for the pictures of a sent set (#6586). An `<img>`
 * asks for them itself, outside the root's request seam, so the page serves
 * them here and keeps the numbers asked for. Each picture is as wide as 900
 * plus its number, so a test can tell which file is drawn and not only which
 * address was written. Any other request reaches Vite as before.
 */
const pattern = /\/api\/attachments\/[^/]+\/photos\/\d+$/;

/** Why a photo does not load although the host has it: no answer, or this status. */
type PhotoFault = "offline" | number;

interface PhotoHost {
  asked: number[];
  missing: Set<number>;
  failing: Record<number, PhotoFault>;
  route: Parameters<BrowserCommandContext["page"]["route"]>[1];
}
const hosts = new WeakMap<object, PhotoHost>();

const picture = (number: number): string =>
  decodeURIComponent(upright(number).slice("data:image/svg+xml,".length)).replace(
    'width="900"',
    `width="${900 + number}"`,
  );

/**
 * Serves every photo except the `missing` ones and those that are `failing`, or
 * stops with `null`. A second call changes which these are.
 */
export const photoHost: BrowserCommand<
  [number[] | null, Record<number, PhotoFault>?],
  void
> = async (ctx, missing, failing = {}) => {
  const page = ctx.page;
  const running = hosts.get(page);
  if (missing === null) {
    hosts.delete(page);
    if (running) await page.unroute(pattern, running.route);
    return;
  }
  if (running) {
    running.missing = new Set(missing);
    running.failing = failing;
    return;
  }
  const host: PhotoHost = {
    asked: [],
    missing: new Set(missing),
    failing,
    route: async (route) => {
      const number = Number(new URL(route.request().url()).pathname.split("/").at(-1));
      if (number > 0) host.asked.push(number);
      const fault = host.failing[number];
      if (fault === "offline") return route.abort("connectionfailed");
      if (fault) return route.fulfill({ status: fault, json: { error: "Not Found" } });
      await route.fulfill(
        host.missing.has(number)
          ? { status: 404, json: { error: "PHOTO_NOT_FOUND" } }
          : {
              status: 200,
              contentType: "image/svg+xml",
              // As the host answers, so no picture comes from a cache of the browser.
              headers: { "cache-control": "no-store" },
              body: picture(number),
            },
      );
    },
  };
  hosts.set(page, host);
  await page.route(pattern, host.route);
  // `page.route()` can return before the test document's requests pass through it (#5921).
  const frame = await ctx.frame();
  const end = performance.now() + watchdogMs(10_000);
  const served = () =>
    frame.evaluate(async () => {
      const answer = await fetch("/api/attachments/check/photos/0", { cache: "no-store" });
      return answer.headers.get("content-type") === "image/svg+xml";
    });
  while (!(await served()))
    if (performance.now() > end) throw new Error("The photo host never served this document");
};

/** The numbers asked for so far, in order, once per request. */
export const photoRequests: BrowserCommand<[], number[]> = async (ctx) => [
  ...(hosts.get(ctx.page)?.asked ?? []),
];

declare module "vitest/browser" {
  interface BrowserCommands {
    photoHost(missing: number[] | null, failing?: Record<number, PhotoFault>): Promise<void>;
    photoRequests(): Promise<number[]>;
  }
}
