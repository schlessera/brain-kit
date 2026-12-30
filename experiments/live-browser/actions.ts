/**
 * Which page effects can be held until a person approves them (#3123)?
 * Every request that is not GET or HEAD is paused in every target.
 */
import type { CDPSession } from "puppeteer-core";
import { launchBrowser } from "./browser.js";
import { startFixture } from "./fixture.js";

const CASES: Record<string, string> = {
  "form post": `<form method=post action="/effect?via=form"><input name=ship value=Argo><button id=go>File</button></form>`,
  "script post": `<button id=go onclick="fetch('/effect?via=x',{method:'POST',body:'ship=Argo'})">Send</button>`,
  "script delete": `<button id=go onclick="fetch('/effect?via=x',{method:'DELETE'})">Remove</button>`,
  beacon: `<button id=go onclick="navigator.sendBeacon('/effect?via=x','ship=Argo')">Send</button>`,
  "worker post": `<button id=go onclick="new Worker('/post-worker.js')">Send</button>`,
  "service worker post": `<script>navigator.serviceWorker.register('/service-worker.js')</script><button id=go onclick="navigator.serviceWorker.ready.then(r=>r.active.postMessage('go'))">Send</button>`,
  "post two seconds later": `<button id=go onclick="setTimeout(()=>fetch('/effect?via=x',{method:'POST'}),2000)">Send</button>`,
  "post without any click": `<button id=go>Nothing</button><script>setTimeout(()=>fetch('/effect?via=x',{method:'POST',body:'page view'}),50)</script>`,
  "link with an effect": `<a id=go href="/effect?via=x">Cancel voyage</a>`,
  "get form": `<form action="/effect"><input name=mail value=a><button id=go>Subscribe</button></form>`,
  "websocket message": `<script>globalThis.w=new WebSocket(location.origin.replace('http','ws')+'/socket')</script><button id=go onclick="w.send('order')">Send</button>`,
  "consent without a request": `<button id=go onclick="document.cookie='choice=all';document.title='accepted'">Accept all</button>`,
  download: `<a id=go href="/file" download>Chart</a>`,
};
const effects: string[] = [];
const socketServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/socket")
      return server.upgrade(request) ? undefined : new Response("", { status: 400 });
    if (url.pathname === "/effect") {
      effects.push(`${request.method} ${await request.text()}`.trim());
      return new Response("done");
    }
    if (url.pathname === "/file") {
      effects.push("GET file");
      return new Response("chart", {
        headers: { "content-disposition": "attachment; filename=chart.txt" },
      });
    }
    if (url.pathname === "/post-worker.js")
      return new Response("fetch('/effect?via=x',{method:'POST'})", {
        headers: { "content-type": "text/javascript" },
      });
    if (url.pathname === "/service-worker.js")
      return new Response("onmessage=()=>fetch('/effect?via=x',{method:'POST'})", {
        headers: { "content-type": "text/javascript" },
      });
    return new Response(
      `<!doctype html><link rel=icon href=data:,>${CASES[url.searchParams.get("case")!] ?? ""}`,
      { headers: { "content-type": "text/html" } },
    );
  },
  websocket: { message: (_socket, data) => void effects.push(`socket ${data}`) },
});
const fixture = startFixture();
const owned = await launchBrowser();
interface Held {
  method: string;
  url: string;
  body?: string;
  settle(allow: boolean): Promise<unknown>;
}
let held: Held[] = [];
const guard = async (session: CDPSession) => {
  session.on("Fetch.requestPaused", (event) => {
    const { method, url, postData } = event.request;
    if (method === "GET" || method === "HEAD")
      return void session
        .send("Fetch.continueRequest", { requestId: event.requestId })
        .catch(() => {});
    held.push({
      method,
      url,
      ...(postData ? { body: postData } : {}),
      settle: (allow) =>
        allow
          ? session.send("Fetch.continueRequest", { requestId: event.requestId })
          : session.send("Fetch.failRequest", {
              requestId: event.requestId,
              errorReason: "BlockedByClient",
            }),
    });
  });
  session.on("sessionattached", (child) => void guard(child));
  await session.send("Fetch.enable").catch(() => {});
  await session
    .send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
    .catch(() => {});
  await session.send("Runtime.runIfWaitingForDebugger").catch(() => {});
};
const root = await owned.browser.target().createCDPSession();
root.on("sessionattached", (child) => void guard(child));
await root.send("Target.setAutoAttach", {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
});
await root.send("Browser.setDownloadBehavior", { behavior: "deny" });

const only = process.argv[2];
for (const name of Object.keys(CASES).filter((n) => !only || n === only)) {
  const outcome: Record<string, unknown> = {};
  for (const allow of [true, false]) {
    effects.length = 0;
    held = [];
    const context = await owned.browser.createBrowserContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${socketServer.port}/?case=${encodeURIComponent(name)}`);
    await Bun.sleep(name.includes("service") ? 500 : 150);
    const before = held.length;
    await page.click("#go").catch(() => {});
    await Bun.sleep(name.includes("later") ? 2300 : 350);
    const early = [...effects];
    if (allow)
      Object.assign(outcome, {
        heldBeforeClick: before,
        held: held.length,
        seenByHold: held[0] && { method: held[0].method, body: held[0].body ?? null },
        reachedUnapproved: early,
      });
    // One request can be paused again in another target after its release.
    let settled = 0;
    const until = performance.now() + (name.includes("service") ? 1500 : 150);
    do {
      const next = held.slice(settled);
      settled = held.length;
      await Promise.all(
        next.map((request) =>
          request.settle(allow).catch((error) => {
            outcome.settleError = String(error);
          }),
        ),
      );
      await Bun.sleep(25);
    } while (performance.now() < until);
    if (allow) outcome.pauses = settled;
    outcome[allow ? "afterApproval" : "afterDecline"] = effects.slice(early.length);
    await context.close();
  }
  console.log(JSON.stringify({ case: name, ...outcome }));
}
await owned.dispose();
await fixture.stop();
process.exit(0);
