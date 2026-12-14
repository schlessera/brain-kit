// Evidence driver for epic #2079 (run through run.sh in the pinned Playwright
// image, --network=none). Keyless: the host's scripted backend streams the
// assistant reply; every action goes through the mounted UI.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, webkit } from "playwright";

const H = new URL(".", import.meta.url).pathname,
  W = resolve(H, "../../.."),
  OUT = process.env.EVIDENCE_OUT;
await mkdir(OUT, { recursive: true });
const log = [];
const note = (line) => (console.log(line), log.push(line));

const child = spawn("bun", [resolve(H, "server.ts"), "/tmp/ev"], { stdio: ["ignore", "pipe", "inherit"] });
const origin = await new Promise((ok, no) => {
  createInterface({ input: child.stdout }).on("line", (l) => {
    try { ok(JSON.parse(l).origin); } catch { console.log(l); }
  });
  child.on("exit", (c) => no(new Error("server exit " + c)));
});

const svgBg = (page, scope) =>
  page.evaluate((scope) => {
    const svg = [...document.querySelectorAll(`${scope} figure > svg.bk-diagram:not([data-theme=print])`)].at(-1);
    return svg ? getComputedStyle(svg).backgroundColor : "missing";
  }, scope);

async function theme(page, label) {
  await page.getByRole("tab", { name: /^Settings/ }).click();
  const radio = page.getByRole("radio", { name: label });
  if (!(await radio.isVisible().catch(() => false)))
    await page.getByText("Appearance & input", { exact: true }).first().click();
  await radio.click();
  await page.getByRole("tab", { name: /^Chat/ }).click();
  await page.locator("figure > svg.bk-diagram:not([data-theme=print])").first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(() => document.documentElement.dataset.theme);
}

async function send(page, prompt) {
  const box = page.getByRole("textbox", { name: /Ask your brain/ });
  await box.fill(prompt);
  await box.press("Enter");
  await page.getByText(prompt).first().waitFor();
}

async function lastAssistant(page) {
  // The message body holding the last "Share message" button.
  const share = page.getByRole("button", { name: "Share message" }).last();
  await share.waitFor();
  return share;
}

async function sharePdf(page, file) {
  const share = await lastAssistant(page);
  let done;
  const recorded = new Promise((ok) => (done = ok));
  // Pass-through: the real host answers; the bytes are recorded on the way.
  await page.route("**/api/render", async (route) => {
    const response = await route.fetch({ timeout: 90000 });
    const body = await response.body();
    done({ response, body, request: JSON.parse(route.request().postData()) });
    await route.fulfill({ response, body });
  });
  await share.click();
  await page.getByRole("menuitem", { name: /PDF/ }).click();
  const { response, body, request } = await recorded;
  await page.unroute("**/api/render");
  await writeFile(resolve(OUT, file), body);
  await writeFile(resolve(OUT, file.replace(/\.pdf$/, ".request.md")), request.content);
  note(`${file}: status=${response.status()} type=${response.headers()["content-type"]} bytes=${body.length} request.format=${request.format} contentType=${request.contentType} mermaid-prerendered-svg=${/<svg/.test(request.content)} diagram-fence-sent=${request.content.includes("```diagram")}`);
  await page.waitForTimeout(500);
  await page.keyboard.press("Escape");
}

for (const [name, type] of [["chromium", chromium], ["webkit", webkit]]) {
  const browser = await type.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, locale: "en-US", timezoneId: "UTC" });
    const page = await context.newPage();
    page.on("pageerror", (e) => note(`${name} pageerror: ${e.message}`));
    await page.goto(origin);
    await page.waitForFunction(() => window.__evidence?.connected(), null, { timeout: 30000 });
    await send(page, "Show the voyage records as a diagram");
    await page.locator("figure > svg.bk-diagram:not([data-theme=print])").first().waitFor({ timeout: 30000 });
    const figure = page.locator("figure:has(> svg.bk-diagram)").first().locator("xpath=..");

    for (const [label, file] of [["Paper", "light"], ["Dark", "dark"], ["Paper", "light-again"], ["Dark", "dark-again"]]) {
      const applied = await theme(page, label);
      note(`${name} toggle ${label}: html[data-theme]=${applied} svg background=${await svgBg(page, "main")}`);
      if (!file.endsWith("again")) {
        await page.screenshot({ path: resolve(OUT, `chat-${name}-${file}.png`) });
        await figure.screenshot({ path: resolve(OUT, `figure-${name}-${file}.png`) });
      }
    }
    // Browser print, starting from the dark theme.
    await page.emulateMedia({ media: "print" });
    const paper = await page.evaluate(() => {
      const svg = document.querySelector(".bk-diagram-print svg") ;
      return { bg: getComputedStyle(svg).backgroundColor, text: getComputedStyle(svg.querySelector("text")).fill };
    });
    note(`${name} print media (from dark): svg background=${paper.bg} text fill=${paper.text}`);
    await page.screenshot({ path: resolve(OUT, `print-${name}-from-dark.png`) });
    if (name === "chromium") {
      await page.pdf({ path: resolve(OUT, "print-chromium-browser.pdf"), format: "A4", printBackground: true });
      note("print-chromium-browser.pdf: written by page.pdf (browser print, background graphics on)");
    }
    await page.emulateMedia({ media: "screen" });
    await sharePdf(page, `share-${name}-diagram.pdf`);
    await send(page, "Sketch the route home with mermaid, then the voyage records");
    await page.locator("svg[id^='mermaid'], [data-content-renderer='mermaid'] svg, .mermaid svg").first().waitFor({ timeout: 30000 }).catch(() => note(`${name}: mermaid svg selector not found`));
    await page.waitForTimeout(1500);
    await page.screenshot({ path: resolve(OUT, `chat-${name}-mermaid-and-diagram-dark.png`), fullPage: false });
    await sharePdf(page, `share-${name}-mermaid-and-diagram.pdf`);
    await context.close();
  } finally {
    await browser.close();
  }
}

// Rasterize every PDF with pdf.js in Chromium (no network: served by route).
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 1300 } });
  const pdfjs = resolve(W, "node_modules/pdfjs-dist/build");
  await page.route("http://pdf.local/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/pdfjs/"))
      return route.fulfill({ body: await readFile(resolve(pdfjs, path.slice(7))), contentType: "text/javascript" });
    if (path.startsWith("/out/"))
      return route.fulfill({ body: await readFile(resolve(OUT, path.slice(5))), contentType: "application/pdf" });
    return route.fulfill({ body: "<!doctype html><body style='margin:0;background:#888'></body>", contentType: "text/html" });
  });
  await page.goto("http://pdf.local/");
  for (const file of ["print-chromium-browser.pdf", "share-chromium-diagram.pdf", "share-webkit-diagram.pdf", "share-chromium-mermaid-and-diagram.pdf", "share-webkit-mermaid-and-diagram.pdf"]) {
    const pages = await page.evaluate(async (file) => {
      const lib = await import("/pdfjs/pdf.min.mjs");
      lib.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
      const doc = await lib.getDocument({ url: "/out/" + file }).promise;
      document.body.innerHTML = "";
      for (let n = 1; n <= doc.numPages; n++) {
        const p = await doc.getPage(n), viewport = p.getViewport({ scale: 1.4 });
        const canvas = document.createElement("canvas");
        canvas.width = viewport.width; canvas.height = viewport.height;
        canvas.id = "page-" + n; canvas.style.display = "block"; canvas.style.margin = "0 0 8px";
        document.body.append(canvas);
        await p.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      }
      return doc.numPages;
    }, file);
    for (let n = 1; n <= pages; n++)
      await page.locator("#page-" + n).screenshot({ path: resolve(OUT, file.replace(/\.pdf$/, `-page${n}.png`)) });
    note(`${file}: ${pages} page(s) rasterized with pdf.js`);
  }
} finally {
  await browser.close();
  child.kill("SIGTERM");
}
await writeFile(resolve(OUT, "capture-log.txt"), log.join("\n") + "\n");
