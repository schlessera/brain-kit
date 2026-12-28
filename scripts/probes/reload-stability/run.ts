import { strict as assert } from "node:assert";
import { chromium, type Page } from "playwright";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch.ts";
import { REFERENCE_INSTANT } from "../../../packages/ui-kit/fixtures/time.ts";
import { fixture } from "./fixture.ts";
import { observe, selectors, cls, type Trace } from "./observe.ts";

const cases = [
  ["empty", "dark", "normal"],
  ["chat", "light", "normal"],
  ["chat", "light", "early-theme"],
  ["file", "system", "normal"],
  ["graph", "dark", "normal"],
  ["chat", "dark", "delay-font"],
  ["chat", "light", "fail-font"],
  ["graph", "light", "delay-css"],
  ["empty", "system", "fail-css"],
  ["file", "dark", "delay-data"],
  ["file", "light", "fail-data"],
  ["empty", "dark", "denied"],
] as const;
const sizes = [
  [320, 740],
  [768, 1024],
  [1280, 800],
  [1600, 1000],
];
const interval = 1800;
const [source, image, filter, mode] = process.argv.slice(2);
const b = await launchTestBrowser(chromium, { headless: true });
const f = await fixture();
let pairs = 0;
const identity = {
  source,
  image,
  browser: b.version(),
  bun: Bun.version,
  build: f.hash,
  fonts: f.lock,
  interval,
};
console.log(identity);
await Bun.write("/output/identity.json", JSON.stringify(identity));

async function faces(p: Page) {
  const cdp = await p.context().newCDPSession(p);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    const result: Record<string, unknown> = {};
    for (const name of ["answer", "author", "welcome", "file", "note", "mode", "scene"] as const) {
      const { nodeId } = await cdp.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector: selectors[name],
      });
      if (nodeId) result[name] = (await cdp.send("CSS.getPlatformFontsForNode", { nodeId })).fonts;
    }
    return result;
  } finally {
    await cdp.detach();
  }
}

function spread(trace: Trace) {
  const names = new Set(trace.frames.flatMap((frame) => Object.keys(frame.boxes)));
  return Object.fromEntries(
    [...names].map((name) => {
      const boxes = trace.frames.flatMap((frame) => (frame.boxes[name] ? [frame.boxes[name]] : []));
      const ranges = [0, 1, 2, 3, 4].map((i) => {
        const values = boxes.map((box) => box[i] ?? 0);
        return Math.max(...values) - Math.min(...values);
      });
      return [name, ranges];
    }),
  );
}

async function pair(
  width: number,
  height: number,
  [view, theme, fault]: (typeof cases)[number],
  rep: number,
) {
  const id = [width, view, theme, fault, rep].join("-");
  if (filter && !id.includes(filter)) return;
  pairs++;
  f.control.fault = fault;
  const p = await b.newPage({
    viewport: { width, height },
    colorScheme: "light",
    locale: "en-US",
    timezoneId: "Etc/GMT-2",
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    storageState: {
      cookies: [],
      origins: [
        {
          origin: f.origin,
          localStorage: [
            { name: "odysseus:brain-theme", value: theme },
            ...(view === "chat" ? [{ name: "odysseus:brain-sessionId", value: "raft" }] : []),
          ],
        },
      ],
    },
  });
  try {
    await p.addInitScript((instant) => {
      // Keep navigation and performance clocks real in this disposable document.
      window.Date = new Proxy(Date, {
        construct(target, args) {
          return Reflect.construct(target, args.length ? args : [instant]);
        },
      });
      window.Date.now = () => instant;
    }, REFERENCE_INSTANT.getTime());
    await p.addInitScript(observe, { view, fault, selectors, interval, mutate: mode === "mutate" });
    const url =
      f.origin +
      (fault === "early-theme" ? "/?early" : "/") +
      (view === "graph" ? "#/graph" : view === "file" ? "#/files/notes/raft-reference.md" : "");
    for (const cache of ["cold", "warm"]) {
      const name = id + "-" + cache;
      if (cache === "cold") await p.goto(url, { waitUntil: "commit" });
      else await p.reload({ waitUntil: "commit" });
      await p.waitForFunction(
        (ms) =>
          window.reloadTrace?.frames.some((frame) => frame.boxes.main) ||
          window.reloadTrace?.errors.length ||
          performance.now() >= ms,
        interval,
      );
      if (fault === "delay-font")
        await p.waitForFunction(
          (ms) =>
            document.querySelector("[data-arrival-key] .brain-prose p") || performance.now() >= ms,
          interval,
        );
      const early = await faces(p);
      const capture = async (stage: string) => {
        // Playwright's screenshot waits on document.fonts.ready. A direct
        // compositor capture must be able to show the fallback glyphs.
        const cdp = await p.context().newCDPSession(p);
        try {
          const t = await p.evaluate(() => performance.now());
          const { data } = await cdp.send("Page.captureScreenshot");
          await Bun.write("/output/" + name + "-" + stage + ".png", Buffer.from(data, "base64"));
          return t;
        } finally {
          await cdp.detach();
        }
      };
      const first = await capture("first");
      await p.waitForFunction((ms) => performance.now() >= ms, interval);
      const settled = await capture("settled");
      const late = await faces(p);
      const record = await p.evaluate(() => {
        const navigation = performance.getEntriesByType(
          "navigation",
        )[0] as PerformanceNavigationTiming;
        const resources = (
          performance.getEntriesByType("resource") as PerformanceResourceTiming[]
        ).map((r) => ({
          path: new URL(r.name).pathname,
          start: r.startTime,
          end: r.responseEnd,
          status: r.responseStatus,
          transfer: r.transferSize,
          bytes: r.encodedBodySize,
        }));
        return {
          trace: window.reloadTrace,
          route: location.hash,
          navigation: navigation.type,
          resources,
          body: document.body.innerText,
          paints: performance.getEntriesByType("paint").map((e) => [e.name, e.startTime]),
        };
      });
      const { trace, resources } = record;
      const changes = spread(trace),
        score = cls(trace.shifts);
      const usable = trace.frames.find((frame) => frame.usable)?.t ?? null;
      const hit = trace.frames.at(-1)?.usable;
      const focused = hit
        ? await p
            .locator(selectors[hit as keyof typeof selectors])
            .first()
            .evaluate((el) => {
              (el as HTMLElement).focus({ preventScroll: true });
              return document.activeElement === el;
            })
        : false;
      const result = {
        name,
        view,
        theme,
        fault,
        width,
        height,
        cache,
        first,
        settled,
        early,
        late,
        changes,
        score,
        usable,
        focused,
        ...record,
      };
      await Bun.write("/output/" + name + ".json", JSON.stringify(result));
      console.log(name, score, usable, focused, changes.main);
      assert.equal(record.navigation, cache === "cold" ? "navigate" : "reload");
      assert(
        resources.some(
          (r) =>
            r.path === "/client.js" && r.bytes > 0 && (r.transfer === 0) === (cache === "warm"),
        ),
        "JS cache identity",
      );
      const css = resources.find((r) => r.path === "/app.css");
      assert.equal(css?.status, fault === "fail-css" ? 503 : 200);
      if (view === "file") {
        assert.equal(record.route, "#/files/notes/raft-reference.md");
        const read = resources.find((r) => r.path === "/api/files/content");
        assert.equal(read?.status, fault === "fail-data" ? 503 : 200);
        assert(record.body.includes(fault === "fail-data" ? "Try again" : "Twenty trees"));
      }
      if (view === "chat") assert(record.body.includes("Pack fresh water"));
      if (view === "graph") {
        assert.equal(record.route, "#/graph");
        assert(record.body.includes("Nothing to show"));
      }
      if (mode === "verify") {
        assert(record.body.length > 0 && focused, "no usable control after startup");
        assert.deepEqual(trace.errors, [], "uncaught startup exception");
        assert(trace.frames.at(-1)?.boxes.storage, "missing settled storage indicator");
        assert(
          changes.main?.every((range) => range <= 1),
          "main moved during storage startup",
        );
        if (fault === "delay-data" && width >= 900) {
          assert(
            trace.frames.some((frame) => frame.boxes.file && !frame.boxes.note),
            "missing pending title",
          );
          assert(changes.file?.[1] <= 1, "file title moved vertically");
          assert(changes.closeFile?.[1] <= 1, "Reveal in tree moved vertically");
        }
        const painted = trace.frames.filter((frame) => frame.background);
        assert(painted.length, "missing themed frame");
        // The probe emulates a light OS preference, including for system.
        const color = theme === "dark" ? "rgb(12, 14, 18)" : "rgb(236, 231, 220)";
        for (const frame of painted) {
          assert.equal(frame.background, color, "wrong startup background");
          assert.equal(frame.theme, theme, "wrong stored theme");
        }
        assert(
          usable !== null && usable <= (fault.startsWith("delay-") ? 1600 : 1000),
          "late hit target",
        );
      }
      if (filter === "320-empty-dark-normal") {
        assert(changes.main, "missing main");
        if (mode === "mutate")
          assert(
            trace.shifts.some((s) =>
              s.sources.some(
                (source) => source.node.startsWith("main.") && source.to[0] - source.from[0] === 64,
              ),
            ),
            "missing shift attribution",
          );
        assert.equal(changes.main[0], 0, "main x moved");
      }
      if (cache === "warm" && fault.startsWith("fail-")) {
        f.control.fault = "";
        if (fault === "fail-data") {
          await p.getByRole("button", { name: "Try again", exact: true }).click();
          await p.locator(selectors.note).waitFor();
        } else {
          await p.reload();
          await p.locator(selectors.composer).waitFor();
          await p.evaluate(() => document.fonts.ready.then(() => true));
        }
        await Bun.write(
          "/output/" + name + "-recovered.json",
          JSON.stringify({
            body: await p.locator("body").innerText(),
            faces: await faces(p),
            style: await p.evaluate(
              () => getComputedStyle(document.querySelector("main")!).display,
            ),
          }),
        );
      }
    }
  } finally {
    await p.close();
  }
}

try {
  for (let rep = 1; rep <= (filter ? 1 : 3); rep++)
    for (const [width, height] of sizes)
      for (const scenario of cases) await pair(width, height, scenario, rep);
  assert(pairs > 0, "no matching cases");
} finally {
  await b.close();
  await f.close();
}
