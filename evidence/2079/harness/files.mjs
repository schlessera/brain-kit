// File-viewer check: does a module file type open in preview like a .mmd file?
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright";
const H = new URL(".", import.meta.url).pathname, OUT = process.env.EVIDENCE_OUT, log = [];
const child = spawn("bun", [resolve(H, "server.ts"), "/tmp/ev"], { stdio: ["ignore", "pipe", "inherit"] });
const origin = await new Promise((ok) => createInterface({ input: child.stdout }).on("line", (l) => { try { ok(JSON.parse(l).origin); } catch {} }));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  await page.goto(origin);
  await page.waitForFunction(() => window.__evidence?.connected(), null, { timeout: 30000 });
  await page.getByRole("tab", { name: /^Files/ }).click();
  for (const name of ["route.mmd", "voyages.diagram.yaml"]) {
    const entry = page.getByText(name, { exact: true }).first();
    if (!(await entry.isVisible().catch(() => false))) await page.getByText("notes", { exact: true }).first().click();
    await entry.click();
    await page.waitForTimeout(2500);
    const state = await page.evaluate(() => ({
      svg: !!document.querySelector("main svg.bk-diagram:not([data-theme=print]), main [data-content-renderer] svg, main svg[id^=mermaid]"),
      raw: !!document.querySelector("main pre"),
    }));
    const line = `${name}: rendered-figure=${state.svg} raw-pre=${state.raw}`;
    console.log(line); log.push(line);
    
    await page.screenshot({ path: resolve(OUT, `file-viewer-chromium-${name.replace(/\./g, "-")}.png`) });
    const shares = await page.locator("main").getByRole("button", { name: /share/i }).allTextContents();
    log.push(`${name}: share buttons=${JSON.stringify(shares)}`);
  }
  await page.getByRole("tab", { name: "Preview" }).click();
  await page.waitForTimeout(2000);
  const previewed = await page.evaluate(() => !!document.querySelector("main figure > svg.bk-diagram:not([data-theme=print])"));
  log.push(`voyages.diagram.yaml after clicking Preview: rendered-figure=${previewed}`);
  await page.screenshot({ path: resolve(OUT, "file-viewer-chromium-voyages-diagram-yaml-preview-clicked.png") });
} finally { await browser.close(); child.kill("SIGTERM"); }
await writeFile(resolve(OUT, "file-viewer-log.txt"), log.join("\n") + "\n");
