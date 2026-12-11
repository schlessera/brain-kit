/**
 * #5861: what sharing a prepared file does with each answer the browser can
 * give, and the progress a fetched file reports. The real-browser seam (a
 * click's activation lapsing during preparation) is file-share-runtime.test.ts;
 * this file enumerates the cases.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createBrainUiRoot } from "../src/root.js";
import {
  fetchAsFile,
  shareFile,
  sharePreparedFile,
  type PrepareProgress,
} from "../src/lib/share.js";

const GLOBALS = ["navigator", "document"] as const;
const URL_METHODS = ["createObjectURL", "revokeObjectURL"] as const;
let savedGlobals: Array<readonly [string, PropertyDescriptor | undefined]> = [];
let savedUrl: Array<readonly [string, PropertyDescriptor | undefined]> = [];

afterEach(() => {
  for (const [target, saved] of [
    [globalThis, savedGlobals],
    [URL, savedUrl],
  ] as const)
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else delete (target as Record<string, unknown>)[key];
    }
  savedGlobals = [];
  savedUrl = [];
});

interface Browser {
  /** Names of the files navigator.share was called with. */
  shared: string[];
  /** Names of the files the download fallback saved. */
  downloaded: string[];
}

/**
 * A browser that can (or cannot) share files, with a user activation that is
 * live, lapsed or not reported at all, and a share sheet that answers `answer`.
 */
function stubBrowser(options: {
  canShare: boolean;
  activation: boolean | undefined;
  answer?: () => Promise<void>;
}): Browser {
  savedGlobals = GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  savedUrl = URL_METHODS.map((key) => [key, Object.getOwnPropertyDescriptor(URL, key)]);
  const browser: Browser = { shared: [], downloaded: [] };
  const navigator: Record<string, unknown> = {
    canShare: () => options.canShare,
    share: async (data: ShareData) => {
      browser.shared.push(data.files![0]!.name);
      await options.answer?.();
    },
  };
  if (options.activation !== undefined) navigator.userActivation = { isActive: options.activation };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: navigator });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => {
        const anchor = {
          href: "",
          download: "",
          click: () => browser.downloaded.push(anchor.download),
          remove: () => {},
        };
        return anchor;
      },
      body: { appendChild: () => {} },
    },
  });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:chart" });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
  return browser;
}

interface ShareCase {
  when: string;
  browser: Parameters<typeof stubBrowser>[0];
  outcome: Awaited<ReturnType<typeof sharePreparedFile>>;
  shared: string[];
  downloaded: string[];
}

interface ProgressCase {
  source: string;
  size?: number;
  headers: Record<string, string>;
  start?: number;
  total?: number;
}

const refuse = (name: string) => () => Promise.reject(new DOMException("refused", name));
const chart = () => new File(["Aegean"], "aegean-chart.pdf", { type: "application/pdf" });

describe("sharing a prepared file", () => {
  test.each<ShareCase>([
    {
      when: "the click's activation has lapsed, it asks for a new click without calling share",
      browser: { canShare: true, activation: false },
      outcome: "activation",
      shared: [],
      downloaded: [],
    },
    {
      when: "the activation is live, it shares",
      browser: { canShare: true, activation: true },
      outcome: "shared",
      shared: ["aegean-chart.pdf"],
      downloaded: [],
    },
    {
      when: "the browser reports no activation and refuses the attempt right after preparing, it asks for a new click",
      browser: { canShare: true, activation: undefined, answer: refuse("NotAllowedError") },
      outcome: "activation",
      shared: ["aegean-chart.pdf"],
      downloaded: [],
    },
    {
      when: "the user dismisses the share sheet, it reports a cancel",
      browser: { canShare: true, activation: true, answer: refuse("AbortError") },
      outcome: "cancelled",
      shared: ["aegean-chart.pdf"],
      downloaded: [],
    },
    {
      when: "the platform cannot share files, it downloads, lapsed activation or not",
      browser: { canShare: false, activation: false },
      outcome: "shared",
      shared: [],
      downloaded: ["aegean-chart.pdf"],
    },
  ])("when $when", async ({ browser: options, outcome, shared, downloaded }) => {
    const browser = stubBrowser(options);
    expect(
      await sharePreparedFile(chart(), { title: "Aegean chart", afterPreparation: true }),
    ).toBe(outcome);
    expect(browser).toEqual({ shared, downloaded });
  });

  // A refusal that a lapsed activation cannot explain would come back on
  // every tap, so it is reported rather than turned into another ready state.
  test.each<{
    when: string;
    browser: Parameters<typeof stubBrowser>[0];
    afterPreparation: boolean;
  }>([
    {
      when: "the activation is live and the browser refuses the file",
      browser: { canShare: true, activation: true, answer: refuse("NotAllowedError") },
      afterPreparation: true,
    },
    {
      when: "the browser reports no activation and refuses the tap on a kept file",
      browser: { canShare: true, activation: undefined, answer: refuse("NotAllowedError") },
      afterPreparation: false,
    },
  ])("when $when, it fails with the refusal", async ({ browser: options, afterPreparation }) => {
    const browser = stubBrowser(options);
    const settled = await sharePreparedFile(chart(), {
      title: "Aegean chart",
      afterPreparation,
    }).then(
      (outcome) => ({ outcome }),
      (error: Error) => ({ error: error.message }),
    );
    expect(settled).toEqual({ error: "The browser refused to share this file" });
    expect(browser).toEqual({ shared: ["aegean-chart.pdf"], downloaded: [] });
  });
});

describe("sharing in one step", () => {
  // The chat surfaces share in one step, through shareFile: a refused share
  // still falls back to a download there, as it did before #5861.
  test("a share the browser refuses falls back to a download", async () => {
    const browser = stubBrowser({
      canShare: true,
      activation: true,
      answer: refuse("NotAllowedError"),
    });
    const settled = await shareFile(chart()).then(
      (shared) => ({ shared }),
      (error: DOMException) => ({ error: error.name }),
    );
    expect(settled).toEqual({ shared: true });
    expect(browser).toEqual({ shared: ["aegean-chart.pdf"], downloaded: ["aegean-chart.pdf"] });
  });
});

describe("fetching a file to share", () => {
  const chunks = ["Ithaca ", "lies ", "west"].map((text) => new TextEncoder().encode(text));
  const respond = (headers: Record<string, string>) =>
    createBrainUiRoot({
      storage: null,
      request: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
          { headers },
        ),
    });

  // The start is reported before the response, so only a known size reaches it.
  test.each<ProgressCase>([
    { source: "the known size", size: 16, headers: {}, start: 16, total: 16 },
    {
      source: "Content-Length",
      size: undefined,
      headers: { "content-length": "16" },
      start: undefined,
      total: 16,
    },
    { source: "nothing", size: undefined, headers: {}, start: undefined, total: undefined },
  ])(
    "reports the start and each chunk against $source",
    async ({ size, headers, start, total }) => {
      const root = respond(headers);
      const progress: PrepareProgress[] = [];
      try {
        const file = await fetchAsFile(
          root,
          "/api/files/content?raw=1",
          "ithaca-route.pdf",
          "application/pdf",
          {
            size,
            onProgress: (next) => progress.push(next),
          },
        );
        expect(await file.text()).toBe("Ithaca lies west");
        expect(file.name).toBe("ithaca-route.pdf");
        expect(file.type).toBe("application/pdf");
        expect(progress).toEqual([
          { loaded: 0, total: start },
          ...[7, 12, 16].map((loaded) => ({ loaded, total })),
        ]);
      } finally {
        root.dispose();
      }
    },
  );
});
