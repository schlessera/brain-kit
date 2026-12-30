import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chromium, type Page } from "playwright";
import { launchTestBrowser } from "../tests/helpers/browser-launch";
import { watchdogMs } from "../scripts/test-deadlines";
import { discover, evidence, repo, sha256 } from "../evals/catalog";
import { pageModel } from "../evals/viewer/pages";

async function start() {
  const proc = Bun.spawn([process.execPath, "evals/viewer/serve.ts"], {
    cwd: repo,
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  async function lines(count: number) {
    while (text.split("\n").length <= count) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    return text.split("\n");
  }
  try {
    const [first, description] = await lines(2);
    expect(first).toMatch(/^eval-viewer: listening http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(description).toContain("recorded evidence only");
    const url = first.split(" ").at(-1)!;
    expect((await fetch(url)).status).toBe(200);
    return {
      url,
      async stop(signal: "SIGTERM" | "SIGINT") {
        proc.kill(signal);
        expect(await proc.exited).toBe(0);
        expect((await lines(3))[2]).toBe("eval-viewer: stopped");
        await expect(fetch(url, { keepalive: false })).rejects.toThrow();
      },
    };
  } catch (error) {
    proc.kill();
    await proc.exited;
    throw error;
  }
}
test("independent foreground processes print their actual ports and close on either signal", async () => {
  const a = await start();
  try {
    const b = await start();
    try {
      expect(a.url).not.toBe(b.url);
    } finally {
      await b.stop("SIGTERM");
    }
    expect((await fetch(a.url)).status).toBe(200);
  } finally {
    await a.stop("SIGINT");
  }
});
async function tabTo(page: Page, selector: string) {
  for (let i = 0; i < 100; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate((selector) => document.activeElement?.matches(selector), selector))
      return;
  }
  throw Error("Tab did not reach " + selector);
}
/** Pairs of numbered markers or titles whose rendered boxes intersect. */
const collisions = (page: Page) =>
  page.locator(".plot svg text").evaluateAll((all) => {
    const boxes = all
      .filter((t) => !/^[\d.]+$/.test(t.textContent!)) // Axis numbers sit outside the plot.
      .map((t) => ({ text: t.textContent, box: (t as SVGTextElement).getBBox() }));
    if (!boxes.length) throw Error("No markers");
    return boxes.flatMap(({ text, box: a }, i) =>
      boxes
        .slice(0, i)
        .filter(
          ({ box: b }) =>
            a.x < b.x + b.width - 1 &&
            b.x < a.x + a.width - 1 &&
            // A box includes line spacing. Glyphs touch only when baselines are closer.
            Math.abs(a.y - b.y) < a.height * 0.7,
        )
        .map((other) => other.text + " and " + text),
    );
  });
async function download(page: Page, format: string) {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.locator('[data-format="' + format + '"]').click(),
  ]);
  expect(file.suggestedFilename()).toContain("__xlog." + format);
  return readFileSync(await file.path());
}
test("loopback explorer keeps recorded evidence, keyboard, chart and exports in sync", async () => {
  const { url, stop } = await start();
  try {
    const browser = await launchTestBrowser(chromium, {
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(watchdogMs(10_000));
      const external: string[] = [],
        errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) => {
        const target = route.request().url();
        if (target.startsWith(url)) return route.continue();
        external.push(target);
        return route.abort();
      });
      const catalog = discover();
      const home = await (await fetch(url + "index.json")).json();
      await page.goto(url);
      expect(await page.locator("tbody tr").count()).toBe(catalog.length);
      expect(await page.locator("tbody tr .status").allTextContents()).toEqual(
        home.scenarios.map((s: { status: string }) => s.status),
      );
      await page.screenshot({ path: "tmp/eval-index.png" });
      for (const scenario of catalog) {
        const id = scenario.id;
        const facts = pageModel(scenario);
        await page.goto(url + id + "/");
        const json = await (await fetch(url + id + ".json")).json();
        expect(json).toEqual(facts);
        expect(await page.locator("link[rel=alternate]").getAttribute("href")).toBe(
          "../" + id + ".json",
        );
        expect(await page.locator("footer a").getAttribute("href")).toBe("../" + id + ".json");
        expect(await page.locator("blockquote").textContent()).toBe(json.adoption);
        expect(await page.locator(".decision li").allTextContents()).toEqual(json.safety);
        expect(await page.locator("article code").allTextContents()).toEqual(
          facts.provenance.map((f) => f.show),
        );
        const text = await page.locator("main").textContent();
        for (const s of facts.sets)
          expect(text).toContain(s.requirements ?? "Requirements not recorded");
        for (const g of facts.groups)
          expect(text).toContain(
            g.unknown ? "Unknown identity" : (g.current ?? "No validated completion time."),
          );
        for (const e of facts.exclusions) expect(text).toContain(e.reason);
        // Nobody has measured #922 yet. Every other scenario must have a chart.
        if (id === "922-answer-blocks" && !scenario.sets.flatMap(evidence).length)
          expect(await page.locator("#explore").textContent()).toBe(
            "No quantitative evidence recorded.",
          );
        else expect(await page.locator("#view-0").isChecked()).toBe(true);
        const shipped = await page
          .locator("#safety tbody tr")
          .evaluateAll((rows) =>
            rows
              .filter((r) => r.children[1].textContent === "Shipped path")
              .map((r) => r.children[2].textContent),
          );
        expect(shipped.length).toBe(facts.runs.filter((r) => r.kind === "shipped").length);
        expect(shipped.every((s) => !s?.includes("haiku"))).toBe(true);
      }
      const capture = url + catalog[0].id + "/";
      const summary = url + catalog.find((s) => s.id.startsWith("850-"))!.id + "/";
      await page.goto(capture);
      await page.keyboard.press("Tab");
      expect(await page.locator(".skip:focus").count()).toBe(1);
      await tabTo(page, "header summary");
      await page.keyboard.press("Enter");
      await tabTo(page, "header details a");
      await tabTo(page, ".decision");
      await tabTo(page, "#view-0");
      await page.keyboard.press("ArrowRight");
      expect(await page.locator("#view-1:focus").count()).toBe(1);
      expect(page.url()).toContain("view=individual");
      await tabTo(page, "#y");
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await tabTo(page, "#x");
      await page.keyboard.press("Home");
      await page.keyboard.press("Enter");
      expect(await page.locator("#swap").isDisabled()).toBe(true);
      expect(await page.locator(".plot svg").getAttribute("aria-label")).toContain("Metric strip");
      await tabTo(page, "#reset");
      await page.keyboard.press("Enter");
      expect(await page.locator("#view-0").isChecked()).toBe(true);
      await tabTo(page, "#data-table tr[data-row]");
      const halo = page.locator('[data-point="1"] .halo');
      expect(await halo.getAttribute("opacity")).toBe("1");
      await page.keyboard.press("Tab");
      await page.locator('[data-row="1"]').hover();
      expect(await halo.getAttribute("opacity")).toBe("1");
      await tabTo(page, "#explore summary");
      await page.keyboard.press("Enter");
      await tabTo(page, "[data-format=svg]");
      await tabTo(page, "main nav a");
      expect(await page.locator("#safety").textContent()).toContain("contentLoss 4");
      const pendingOf = (home: string) =>
        pageModel(catalog.find((s) => home.endsWith("/" + s.id + "/"))!).pending!;
      expect((await page.locator("#safety").textContent())!.includes("○ ▲ pending")).toBe(
        pendingOf(capture) > 0,
      );
      await page.goto(summary);
      expect(await page.locator("#safety").textContent()).toContain("○ ▲ pending 1");
      expect(await page.locator(".decision").textContent()).toMatch(
        pendingOf(summary) === 1 ? /1 review pending/ : /\d+ reviews pending/,
      );
      expect(await page.locator("#safety").textContent()).toContain("unsupportedSummaryRows 4");
      for (const generator of ["claude-sonnet-5-5", "claude-haiku-5-5"])
        expect(await page.locator("#safety").textContent()).toContain(
          "candidate · jev-1.13.0 · summaries " + generator,
        );
      const review = page.getByRole("link", { name: "Cross-family review · gpt-6.3-astra" });
      const href = await review.getAttribute("href");
      const bytes = await (await fetch(new URL(href!, summary))).text();
      expect(href).toBe("../raw/" + sha256(bytes) + ".json");
      expect(JSON.parse(bytes).remaining).toHaveLength(1);
      await page.goto(capture + "?x=unknown");
      expect(await page.locator(".notice").textContent()).toContain("Unknown X");
      await page.locator(".plot").screenshot({ path: "tmp/eval-chart.png" });
      const classifier = catalog.find((s) => s.id.startsWith("3434-"))!;
      await page.goto(url + classifier.id + "/");
      for (const axis of ["#x", "#y"])
        expect(await page.locator(axis + ' option[value^="bandLeaked"]').count()).toBe(0);
      expect(await page.locator("#safety").textContent()).toContain("Band leaks 6 of 66");
      const incompatible = pageModel(classifier).definitions.find((d) => d.issue === 4090)!;
      await page.selectOption("#x", incompatible.key);
      expect(await page.locator("#data-table").textContent()).toContain(
        "Not comparable on these axes",
      );
      expect(await page.locator("[data-point]").count()).toBe(0);
      const briefing = catalog.find((s) => s.id.startsWith("1416-"))!;
      const startUrl = url + briefing.id + "/";
      const raw = await (await fetch(url + briefing.id + ".json")).text();
      await page.goto(startUrl);
      const original = await page.locator("#data-table tbody").textContent();
      await page.locator("#xs-0").focus();
      await page.keyboard.press("ArrowRight");
      expect(page.url()).toContain("xs=log");
      expect(await page.locator("#data-table tbody").textContent()).toBe(original);
      const saved = page.url();
      await page.reload();
      expect(page.url()).toBe(saved);
      expect(await page.locator(".plot svg").getAttribute("aria-label")).toContain(
        "lower is better ←",
      );
      await page.click("#swap");
      expect(await page.locator(".plot svg").getAttribute("aria-label")).toContain(
        "lower is better ↓",
      );
      expect(page.url()).toContain("ys=log");
      await page.selectOption("#x", "none");
      expect(await page.locator(".plot svg").getAttribute("aria-label")).toContain(
        "lower is better ←",
      );
      expect(await page.locator("#data-table thead").textContent()).toContain("lower is better ←");
      await page.selectOption("#x", "pass");
      await page.click("#swap");
      await page.locator("#explore summary").click();
      for (const format of ["svg", "csv", "json", "png"]) {
        const a = await download(page, format);
        expect(sha256(a)).toBe(sha256(await download(page, format)));
        if (format === "png") expect(a.readUInt32BE(16)).toBe(1840);
        else expect(a.toString()).toContain("log scale");
      }
      expect(await (await fetch(url + briefing.id + ".json")).text()).toBe(raw);
      await page.route(startUrl + "**", async (route) => {
        const response = await route.fetch();
        const fixture = JSON.parse(raw);
        fixture.runs[1].identity.model = "Odysseus".repeat(24);
        for (const m of fixture.runs[1].metrics) if (m.id === "latency") m.value = 0;
        const html = (await response.text()).replace(
          /(<script type="application\/json" id="page-data">).*?(<\/script>)/s,
          (_, start, end) => start + JSON.stringify(fixture) + end,
        );
        await route.fulfill({ response, body: html });
      });
      await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
      await page.setViewportSize({ width: 320, height: 740 });
      await page.goto(saved);
      expect(await page.locator("#xs-1").isDisabled()).toBe(true);
      expect(await page.locator(".notice").textContent()).toContain("at or below 0");
      expect(await page.locator("#data-table").textContent()).toContain("Odysseus".repeat(24));
      for (const href of [startUrl, capture, summary, url]) {
        await page.goto(href);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
        expect(await page.evaluate(() => getComputedStyle(document.body).colorScheme)).toBe("dark");
        expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
        if (href === url) continue;
        expect(
          await page.locator("#x").evaluate((el) => el.getBoundingClientRect().height),
        ).toBeGreaterThanOrEqual(44);
        await (
          await page.context().newCDPSession(page)
        ).send("Emulation.setEmulatedVisionDeficiency", { type: "achromatopsia" });
        if (href === summary) {
          expect(await page.locator("#data-table").textContent()).toContain(
            "○ provisional · ▲ pending",
          );
          await page.locator("#explore").screenshot({ path: "tmp/eval-phone.png" });
        }
      }
      const facts = startUrl + "?view=individual&y=facts";
      for (const [name, width] of [
        ["phone", 320],
        ["desktop", 1280],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        for (const [id, href] of [
          ["3434", url + classifier.id + "/"],
          ["1416", facts],
        ]) {
          await page.goto(href);
          await page.locator('.plot svg[width="' + (width === 320 ? 288 : 920) + '"]').waitFor();
          expect([id, name, await collisions(page)]).toEqual([id, name, []]);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
          await page.locator(".plot").screenshot({ path: "tmp/eval-" + id + "-" + name + ".png" });
        }
      }
      for (const [id, words] of [
        ["842-", "Author saw fixture goldens"],
        ["1416-", "tool inputs"],
      ]) {
        await page.goto(url + catalog.find((s) => s.id.startsWith(id))!.id + "/");
        await page.setViewportSize({ width: 320, height: 900 });
        expect(await page.getByText(words).first().isVisible()).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
        await page
          .locator("section", { hasText: id === "842-" ? "Limits and pending" : "Provenance" })
          .last()
          .screenshot({ path: "tmp/eval-" + id + "text.png" });
      }
      expect(errors).toEqual([]);
      expect(external).toEqual([]);
      expect(discover()).toEqual(catalog);
    } finally {
      await browser.close();
    }
  } finally {
    await stop("SIGTERM");
  }
}, 90_000);

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { buildPages } from "../evals/viewer/pages";
import { exportPages } from "../evals/viewer/serve";
test("offline export retains selected view, axes and log scale across rotation and theme changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "eval-export-"));
  const browser = await launchTestBrowser(chromium, {
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
  });
  try {
    const home = discover().find((h) => h.id.startsWith("1416-"))!;
    const out = join(root, "copy");
    exportPages(out, await buildPages([home]));
    const page = await browser.newPage({
      viewport: { width: 1024, height: 740 },
      colorScheme: "light",
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await page.context().setOffline(true);
    page.setDefaultTimeout(watchdogMs(10_000));
    await page.goto(pathToFileURL(join(out, home.id, "index.html")).href);
    await page.locator("#view-1").check();
    await page.selectOption("#y", "facts");
    await page.locator("#xs-1").check();
    const table = await page.locator("#data-table").textContent();
    const verify = async () => {
      expect(await page.locator("#view-1").isChecked()).toBe(true);
      expect(await page.locator("#x").inputValue()).toBe("latency");
      expect(await page.locator("#y").inputValue()).toBe("facts");
      expect(await page.locator("#xs-1").isChecked()).toBe(true);
      expect(await page.locator("#data-table").textContent()).toBe(table);
    };
    await verify();
    await page.setViewportSize({ width: 360, height: 740 });
    await page.locator('.plot svg[width="288"]').waitFor();
    await verify();
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.locator('.plot svg rect[fill="#1a1d22"]').waitFor();
    await verify();
    await page.locator("#explore summary").click();
    expect(JSON.parse((await download(page, "json")).toString())).toMatchObject({
      theme: "dark",
      state: { x: "latency", y: "facts", view: "individual", xs: "log" },
    });
  } finally {
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
