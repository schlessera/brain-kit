import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import axe from "axe-core";
import { chromium } from "playwright";

const site = resolve(import.meta.dir, "..");
const base = process.env.SITE_BASE || "/brain-kit/";
const root = await mkdtemp(resolve(tmpdir(), "odyssey-signup-"));
const copy = resolve(root, "website");
const output = resolve(copy, "dist");
const action = "https://buttondown.com/api/emails/embed-subscribe/odyssey";
const email = "odysseus@example.org";

// Build the real page with disposable site data. Never modify a reviewed
// destination, or give the production build a test-mode configuration bypass.
async function build(destination: string, warning?: string) {
  await Bun.write(resolve(copy, "data/signup.json"), JSON.stringify({ destination }));
  const child = Bun.spawn(
    ["node_modules/node/bin/node", "node_modules/astro/bin/astro.mjs", "build"],
    {
      cwd: copy,
      env: {
        ...Bun.env,
        ASTRO_TELEMETRY_DISABLED: "1",
        WEBSITE_CONTENT_ROOT: process.env.WEBSITE_CONTENT_ROOT || resolve(site, ".."),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(code, 0, stdout + stderr);
  const html = await Bun.file(resolve(output, "index.html")).text();
  if (warning) {
    assert(!/<form\b|signup-email/.test(html), "Unavailable signup rendered a form");
    assert((stdout + stderr).includes(warning), "Missing destination diagnostic");
  } else {
    assert(html.includes(`action="${action}"`), "Homepage lacks the reviewed signup destination");
    assert(
      html.includes("closing-heading") &&
        html.indexOf("closing-heading") < html.indexOf("signup-email"),
    );
    assert(
      (await Bun.file(resolve(output, "docs/privacy/index.html")).text()).includes(
        'id="release-notes-by-email"',
      ),
    );
  }
  return html;
}

async function exercise(html: string) {
  const requests: { method: string; body: string; path: string }[] = [];
  const responses = [
    { text: "Complete the challenge", status: 200 },
    { text: "Address rejected", status: 422 },
    { text: "Check your inbox to confirm", status: 200 },
  ];
  assert.equal(new Set(responses.map(({ text }) => text.trim()).filter(Boolean)).size, 3);
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const response = responses[requests.length];
      requests.push({
        method: request.method,
        body: await request.text(),
        path: new URL(request.url).pathname,
      });
      return new Response(response?.text, { status: response?.status ?? 500 });
    },
  });
  // Only the fixture copy of the validated action changes origin. Even a
  // browser with script disabled posts directly to a separate loopback server.
  const target = `http://127.0.0.1:${provider.port}${new URL(action).pathname}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === base)
        return new Response(html.replace(action, target), {
          headers: { "content-type": "text/html" },
        });
      if (path.startsWith(base)) {
        const name = path.slice(base.length) + (path.endsWith("/") ? "index.html" : "");
        for (const dir of [output, resolve(site, "dist"), resolve(site, "public")]) {
          const file = resolve(dir, name);
          if (file.startsWith(dir + sep) && (await Bun.file(file).exists()))
            return new Response(Bun.file(file));
        }
      }
      return new Response("Not found", { status: 404 });
    },
  });
  const start = `http://127.0.0.1:${server.port}${base}`;
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  });
  try {
    for (const js of [true, false]) {
      requests.length = 0;
      const context = await browser.newContext({
        javaScriptEnabled: js,
        reducedMotion: "reduce",
        hasTouch: true,
        viewport: { width: 320, height: 900 },
      });
      const egress: string[] = [];
      await context.route("**/*", (route) => {
        const url = route.request().url();
        if (url.startsWith(start) || url === target || /^(blob|data):/.test(url))
          return route.continue();
        egress.push(url);
        return route.abort();
      });
      const page = await context.newPage();
      const failures: string[] = [];
      page.on("pageerror", (e) => failures.push(e.message));
      await page.goto(start);
      const input = page.getByLabel("Email address", { exact: true });
      const submit = page.getByRole("button", {
        name: "Subscribe on Buttondown (opens Buttondown)",
        exact: true,
      });
      const block = page.locator("#signup");
      assert.equal(await input.count(), 1);
      assert.equal(await submit.count(), 1);
      assert.equal(await block.locator("input,textarea,select").count(), 1);
      assert.equal(await input.getAttribute("autocomplete"), "email");
      assert.equal(await input.getAttribute("type"), "email");
      assert.equal(
        await block.locator("a").getAttribute("href"),
        base + "docs/privacy/#release-notes-by-email",
      );
      if (js) {
        await page.addScriptTag({ content: axe.source });
        for (const [width, zoom, theme] of [
          [320, 1, "dark"],
          [640, 2, "light"],
          [1280, 1, "light"],
        ] as const) {
          await page.setViewportSize({ width, height: 900 });
          await page.evaluate(
            ({ zoom, theme }) => {
              document.documentElement.dataset.theme = theme;
              document.body.style.zoom = String(zoom);
            },
            { zoom, theme },
          );
          await page.evaluate(() => document.fonts.ready);
          assert(
            await block.evaluate((section) =>
              [section, ...section.querySelectorAll("input,button,p,a")].every((item) => {
                const rect = item.getBoundingClientRect();
                return (
                  rect.left >= 0 &&
                  rect.right <= innerWidth &&
                  item.scrollWidth <= item.clientWidth + 1 &&
                  (!item.matches("input,button") || rect.height >= 44)
                );
              }),
            ),
            `Signup clipping or small target at ${width}px, ${zoom}x`,
          );
          if (width === 320)
            assert.equal((await submit.boundingBox())!.width, (await input.boundingBox())!.width);
          const issues = await page.evaluate(
            async () => (await (window as any).axe.run("#signup")).violations,
          );
          assert.deepEqual(issues, []);
          if (!process.argv.includes("--no-capture"))
            await block.screenshot({
              path: resolve(site, `.impeccable/review/signup-${width}.png`),
            });
        }
      }
      for (const [value, message] of [
        ["", "Enter your email address."],
        ["odysseus", "Enter an address like odysseus@example.org."],
      ]) {
        await input.fill(value);
        await input.press("Tab");
        assert(await submit.evaluate((button) => button === document.activeElement));
        await submit.press("Enter");
        assert.equal(page.url(), start, "Invalid email navigated");
        assert.equal(requests.length, 0, "Invalid email reached the provider");
        assert(
          await input.evaluate((field) => field === document.activeElement),
          "Invalid email lacks focus",
        );
        if (js) {
          assert.equal(await input.getAttribute("aria-invalid"), "true");
          assert.equal(await input.getAttribute("aria-describedby"), "signup-help signup-error");
          assert.equal(await page.locator("#signup-error").innerText(), message);
          await input.fill(email);
          assert(await page.locator("#signup-error").isHidden());
          assert.equal(await input.getAttribute("aria-invalid"), null);
        }
      }
      for (const [index, response] of responses.entries()) {
        await input.fill(email);
        const [post] = await Promise.all([page.waitForRequest(target), submit.tap()]);
        assert(post.isNavigationRequest(), "Form submitted without navigation");
        await page.waitForURL(target);
        assert.equal(page.url(), target, "POST did not navigate the current tab");
        assert.equal(await page.locator("body").innerText(), response.text);
        assert.equal(requests.length, index + 1);
        assert.deepEqual(requests[index], {
          method: "POST",
          body: "email=odysseus%40example.org",
          path: new URL(action).pathname,
        });
        await page.goBack();
        assert.equal(page.url(), start);
        assert.equal(
          await page.locator("#signup-help").innerText(),
          "Buttondown opens and sends you a confirmation email. You're not subscribed until you click its link. Unsubscribe from any email.",
        );
        assert(!/pending|(?:you are|you're) subscribed/i.test(await block.innerText()));
      }
      assert.deepEqual(egress, []);
      assert.deepEqual(failures, []);
      await context.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
    provider.stop(true);
  }
}

try {
  await mkdir(copy);
  for (const file of [
    "src",
    "astro.config.mjs",
    "external-links.mjs",
    "model.mjs",
    "publication.mjs",
    "retired-docs.json",
    "package.json",
  ])
    await cp(resolve(site, file), resolve(copy, file), { recursive: true });
  for (const path of ["packages", "node_modules", "website/node_modules"])
    await symlink(resolve(site, "..", path), resolve(root, path));
  const html = await build(action);
  await exercise(html);
  await build("", "Signup omitted: missing destination");
  await build(
    "https://example.org/api/emails/embed-subscribe/odyssey",
    "Signup omitted: invalid destination",
  );
  console.log(
    "Signup verified with and without JavaScript, three loopback responses, both destination guards and no external requests.",
  );
} finally {
  await rm(root, { force: true, recursive: true });
}
