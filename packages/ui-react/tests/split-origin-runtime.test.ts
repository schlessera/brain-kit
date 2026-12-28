import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import type { Browser } from "playwright";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { makeFakeBackend } from "../../ui-server/tests/helpers/fake-backend.js";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";

// Deleting a chat where the page and its host are on different origins: real
// Chrome asks the real host's CORS and origin policy before each request, so
// a header the host does not allow stops it. Keyless, loopback only.
const executablePath = chromePath("split-origin-runtime.test.ts");
const SESSION = "odysseus-aeaea";
const TITLE = "Circe holds the crew";
const PASSWORD = "wine-dark-sea";
let host: RuntimeHost | undefined;
let browser: Browser;
/** Another origin serving the same page files; only `allowed` is in the host's list. */
const serve = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      const file = pathname === "/" ? "index.html" : pathname.slice(1);
      if (!["index.html", "client.js", "kit.css", "app.css"].includes(file))
        return new Response(null, { status: 404 });
      return new Response(Bun.file(join(host!.assets, file)));
    },
  });
const pages: ReturnType<typeof serve>[] = [];
const removals: string[] = [];
const seen: string[] = [];
let loseAnswer = false;
/** The signed-in session, put on each request by the host's front as a reverse proxy would. */
let session = "";

beforeAll(async () => {
  if (!executablePath) return;
  const passwordHash = await Bun.password.hash(PASSWORD);
  const [allowed, other] = [serve(), serve()];
  pages.push(allowed, other);
  host = await startRuntimeHost({
    file: "split-origin-runtime.test.ts",
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-split-origin-",
    client: resolve(import.meta.dir, "fixtures/split-origin-client.ts"),
    page: '<!doctype html><html><head><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
    app: {
      backend: {
        ...makeFakeBackend({
          id: "split-scripted",
          capabilities: { historyRemoval: true },
          sessions: [
            {
              id: SESSION,
              title: TITLE,
              createdAt: 1,
              lastActiveAt: Date.UTC(2026, 6, 12),
              totalCostUsd: 0,
              numTurns: 1,
            },
          ],
        }),
        async removeSessionHistory(request) {
          removals.push(request.operationId);
          return { outcome: "removed" };
        },
      },
      config: ({ brain, db }) =>
        testServerConfig(
          { brain, db },
          {
            ALLOWED_ORIGINS: `http://127.0.0.1:${allowed.port}`,
            AUTH_MODE: "password",
            BRAIN_UI_PASSWORD_HASH: passwordHash,
            COOKIE_SECRET: "split-origin-fixture-secret-0123456789",
          },
        ),
      // Records what reaches the host, and once loses a deletion's answer on the way back.
      fetch: (app) => async (request, server) => {
        if (session) request.headers.set("cookie", session);
        const response = await app.fetch(request, server);
        if (!new URL(request.url).pathname.startsWith("/api/chat-deletions")) return response;
        seen.push(`${request.method} ${response.status}`);
        if (request.method !== "POST" || !loseAnswer) return response;
        loseAnswer = false;
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        return new Response("{}", { status: 502, headers });
      },
    },
  });
  ({ browser } = host);
  const login = await fetch(`${host.origin}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  session = login.headers.get("set-cookie")!.split(";")[0]!;
}, 240_000);
afterAll(async () => {
  await host?.close();
  for (const page of pages) page.stop(true);
});

const at = (index: number) => `http://127.0.0.1:${pages[index]!.port}`;
const open = async (index: number) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${at(index)}/?host=${encodeURIComponent(host!.origin)}`);
  return { context, page };
};

test.skipIf(!executablePath)(
  "an origin the host does not list can neither ask for a deletion nor read one",
  async () => {
    const { context, page } = await open(1);
    try {
      const answers = await page.evaluate(async (host) => {
        const send = (url: string, init: RequestInit) =>
          fetch(url, init).then(
            (r) => `${r.type} ${r.status}`,
            () => "refused",
          );
        const body = JSON.stringify({
          operationId: "delete-aeaea",
          target: { sessionId: "odysseus-aeaea" },
          expected: { backendId: "split-scripted", generation: 1 },
        });
        const headers = { "Content-Type": "application/json", "X-Brain-Principal-Key": "k" };
        return [
          await send(`${host}/api/chat-deletions`, { method: "POST", headers, body }),
          await send(`${host}/api/chat-deletions/delete-aeaea`, { headers }),
          // No preflight stands in front of this one: the host itself must refuse it.
          await send(`${host}/api/chat-deletions`, { method: "POST", mode: "no-cors", body }),
        ];
      }, host!.origin);
      expect(answers).toEqual(["refused", "refused", "opaque 0"]);
      expect(seen.splice(0)).toEqual(["OPTIONS 403", "OPTIONS 403", "POST 403"]);
      expect(removals).toEqual([]);
      expect(
        await page.evaluate(() =>
          (window as unknown as { splitOrigin: { status(): string } }).splitOrigin.status(),
        ),
      ).not.toBe("connected");
    } finally {
      await context.close();
    }
  },
  60_000,
);

test.skipIf(!executablePath)(
  "an allowed origin deletes a chat, and a reload reads the answer it lost",
  async () => {
    const { catalog } = host!.app!.wsHost;
    catalog.persistSessionStub(SESSION, TITLE, null, "split-scripted");
    await catalog.settled!();
    const { context, page } = await open(0);
    const wait = { timeout: watchdogMs(10_000) };
    try {
      await page.waitForFunction("window.splitOrigin?.capable()", undefined, wait);
      const row = page.locator(`[data-session="${SESSION}"]`);
      await row.getByRole("button", { name: `More for ${TITLE}` }).click(wait);
      await page.getByText("Delete chat…", { exact: true }).click(wait);
      loseAnswer = true;
      await page.getByRole("button", { name: "Delete chat", exact: true }).click(wait);
      // The review offers Close once the request ended with no usable answer.
      await page.locator("[data-delete-review]").getByText("Close", { exact: true }).click(wait);
      const answered = () => seen.filter((r) => !r.startsWith("OPTIONS"));
      expect(answered(), "the deletion left the browser and reached the host").toEqual([
        "POST 200",
      ]);
      await page.reload();
      await page
        .getByRole("button", { name: /^Chat deletion: Chat removed from this brain/ })
        .waitFor(wait);
      expect(removals, "asked for once").toHaveLength(1);
      expect(answered(), "the reload read it, and sent nothing again").toEqual([
        "POST 200",
        "GET 200",
      ]);
      expect(
        seen.filter((r) => r.startsWith("OPTIONS")),
        "the browser asked first, across origins",
      ).toContain("OPTIONS 204");
      expect(await row.count()).toBe(0);
    } finally {
      await context.close();
    }
  },
  60_000,
);
