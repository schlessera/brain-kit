/**
 * Measures the live and still views with a second Chromium as the viewer.
 * The viewer emulates a phone viewport on this computer. It is not a phone.
 */
import { loadavg } from "node:os";
import type { Page } from "puppeteer-core";
import { launchBrowser } from "./browser.js";
import { startFixture } from "./fixture.js";
import { LINKS, shapeLink, type LinkShape } from "./link.js";
import { serveSession } from "./serve.js";
import { LiveSession, type VIEWPORTS } from "./session.js";
import { FULL, THUMBNAIL, type ViewSettings } from "./stream.js";
import { corePercent, treeUsage } from "./usage.js";
import type { ViewerHandle } from "./viewer.js";

const SECONDS = 4;
const stills: ViewSettings = { ...FULL, mode: "stills", maxFps: 4, window: 1 };
const script = await Bun.file("viewer.js").text();
const fixture = startFixture();
const viewerBrowser = await launchBrowser();
const call = <T>(page: Page, body: (viewer: ViewerHandle) => T | Promise<T>) =>
  page.evaluate(`(${body.toString()})(globalThis.viewer)`) as Promise<T>;

async function connect(session: LiveSession, link: LinkShape) {
  const served = await serveSession(session, script);
  const relay = shapeLink(served.port, link);
  const page = await viewerBrowser.browser.newPage();
  await page.setViewport({
    width: 412,
    height: 800,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  await page.goto(`http://127.0.0.1:${relay.port}/#${served.token}`);
  await page.waitForFunction("globalThis.viewer?.notes().length > 0");
  await call(page, (viewer) => viewer.sync());
  return {
    page,
    close: async () => {
      await page.close();
      relay.stop();
      await served.stop();
    },
  };
}

async function run(
  link: LinkShape,
  scene: string,
  name: string,
  settings: ViewSettings,
  viewport: keyof typeof VIEWPORTS = "desktop",
) {
  const session = await LiveSession.open(`${fixture.origin}/stream?scene=${scene}`, viewport);
  const { page, close } = await connect(session, link);
  try {
    await page.evaluate(
      (s) => (globalThis as unknown as { viewer: ViewerHandle }).viewer.view(s),
      settings,
    );
    await Bun.sleep(1200);
    await call(page, (viewer) => viewer.reset());
    const before = treeUsage(session.owned.pid);
    const host = process.cpuUsage();
    const started = performance.now();
    await Bun.sleep(SECONDS * 1000);
    const seconds = (performance.now() - started) / 1000;
    const after = treeUsage(session.owned.pid);
    const used = process.cpuUsage(host);
    const summary = await page.evaluate(
      (s) => (globalThis as unknown as { viewer: ViewerHandle }).viewer.summary(s),
      seconds,
    );
    const result: Record<string, unknown> = {
      link: link.name,
      scene,
      viewport,
      view: name,
      ...summary,
      chromiumCorePercent: corePercent(before.ticks, after.ticks, seconds),
      relayCorePercent: (used.user + used.system) / seconds / 10_000,
      chromiumPssMb: after.pssMb,
      chromiumProcesses: after.processes,
    };
    if (scene === "burst") {
      // Does the viewer end on the page's true last state?
      const last = await session.page.evaluate("burst()");
      await Bun.sleep(1500 + link.roundTripMs);
      result.finalStateShown = (await call(page, (viewer) => viewer.stamp())) === last;
    }
    if (scene === "tap") {
      await call(page, (viewer) => viewer.take());
      await page.waitForFunction('globalThis.viewer.state().owner === "human"');
      const delays: number[] = [];
      for (let i = 0; i < 12; i++) {
        await page.evaluate("globalThis.pending = globalThis.viewer.watchTap(); 0");
        await page.touchscreen.tap(200, 150);
        delays.push((await page.evaluate("globalThis.pending")) as number);
        await Bun.sleep(90 + i * 13);
      }
      delays.sort((a, b) => a - b);
      Object.assign(result, { tapP50: delays[6], tapMax: delays[11] });
    }
    return result;
  } finally {
    await close();
    await session.dispose();
  }
}

const full = (pacing: "relay" | "viewer", window: number): ViewSettings => ({
  ...FULL,
  pacing,
  window,
});
type Step = Parameters<typeof run>;
const groups: Record<string, Step[]> = {};
for (const [index, link] of LINKS.entries()) {
  const plan: Step[] = (groups[index] = []);
  plan.push([link, "scroll", "full, viewer-paced", full("viewer", 2)]);
  for (const window of [1, 2, 4])
    plan.push([link, "scroll", `full, newest frame, window ${window}`, full("relay", window)]);
  plan.push(
    [link, "scroll", "thumbnail 2 fps", THUMBNAIL],
    [link, "scroll", "stills 4 fps cap", stills],
  );
  if (index > 0)
    plan.push([
      link,
      "scroll",
      "reduced 640 wide, quality 50, window 2",
      { ...FULL, width: 640, height: 400, quality: 50 },
    ]);
  plan.push(
    [link, "tap", "full, newest frame, window 2", FULL],
    [link, "tap", "stills 4 fps cap", stills],
  );
}
const [fast] = LINKS as [LinkShape];
groups.pages = [
  [fast, "static", "full, newest frame, window 2", FULL],
  [fast, "static", "stills 4 fps cap", stills],
  [fast, "burst", "full, newest frame, window 2", FULL],
  [fast, "burst", "thumbnail 2 fps", THUMBNAIL],
  [fast, "burst", "stills 4 fps cap", stills],
  [fast, "burst", "thumbnail 2 fps, timed", { ...THUMBNAIL, pacing: "timed" }],
  [fast, "scroll", "thumbnail 2 fps, timed", { ...THUMBNAIL, pacing: "timed" }],
  [fast, "scroll", "full, newest frame, window 2", { ...FULL, width: 412, height: 800 }, "mobile"],
  [fast, "scroll", "thumbnail 2 fps", { ...THUMBNAIL, width: 160, height: 311 }, "mobile"],
  [fast, "tap", "full, newest frame, window 2", { ...FULL, width: 412, height: 800 }, "mobile"],
];
const chosen = groups[process.argv[2] ?? "0"];
if (!chosen) throw new Error(`Choose one of ${Object.keys(groups).join(", ")}`);
console.log(
  JSON.stringify({
    chromium: await viewerBrowser.browser.version(),
    bun: Bun.version,
    load: loadavg(),
    seconds: SECONDS,
  }),
);
for (const step of chosen) {
  const result = await run(...step).catch((error) => ({
    link: step[0].name,
    scene: step[1],
    view: step[2],
    error: String(error),
  }));
  console.log(
    JSON.stringify(result, (_key, value) =>
      typeof value === "number" ? Math.round(value * 10) / 10 : value,
    ),
  );
}
console.log(JSON.stringify({ load: loadavg() }));
await viewerBrowser.dispose();
await fixture.stop();
process.exit(0);
