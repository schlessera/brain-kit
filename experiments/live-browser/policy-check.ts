/**
 * Checks the 2026-12-30 rulings against Chromium and the product's proxy
 * (#3123): `actions`, `sockets`, `turns` or `causes`. All but `causes` credit
 * writes by timing, which was measured and rejected.
 */
import { startEgressProxy } from "@schlessera/brain-host-runtime/internal";
import type { CDPSession, Page } from "puppeteer-core";
import { launchBrowser } from "./browser.js";
import {
  byTiming,
  labelAt,
  labelForEnter,
  labelNeedsApproval,
  NetworkGate,
  WriteGate,
} from "./policy.js";

const effects: string[] = [];
const arrived: string[] = [];
const icon = `<svg width=30 height=30><rect width=30 height=30 /></svg>`;
const post = `fetch('/effect',{method:'POST',body:'x'})`;
const ACTIONS: Record<string, string> = {
  "form post": `<form method=post action=/effect><button id=go>Continue</button></form>`,
  "worker post": `<button id=go onclick="new Worker('/worker.js')">Continue</button>`,
  "service worker post": `<script>navigator.serviceWorker.register('/sw.js')</script><button id=go onclick="navigator.serviceWorker.ready.then(r=>r.active.postMessage('go'))">Continue</button>`,
  "two equal posts": `<button id=go onclick="${post};${post}">Continue</button>`,
  "post 2 s after the click": `<button id=go onclick="setTimeout(()=>${post},2000)">Continue</button>`,
  "background post, no action": `<script>setTimeout(()=>${post},50)</script><button id=go>Continue</button>`,
  "background post during an action": `<script>setInterval(()=>${post},100)</script><button id=go>Continue</button>`,
  "consent, local only": `<button id=go onclick="document.cookie='c=1';effect()">Accept all</button>`,
  "delete by link": `<a id=go href="/effect">Delete record</a>`,
  "icon with a label": `<button id=go aria-label="Delete" onclick="effect()">${icon}</button>`,
  "word inside a nested element": `<button id=go onclick="effect()"><span><b>Buy</b> now</span></button>`,
  "form in another site's frame": `<iframe id=go width=300 height=100 src="FRAME"></iframe>`,
  "enter in a form": `<form action=/effect><input id=go name=q><button>Send</button></form>`,
  "link with an effect, plain label": `<a id=go href="/effect">Continue</a>`,
  "icon without a label": `<button id=go onclick="effect()">${icon}</button>`,
  "drawn on a canvas": `<canvas id=go width=100 height=40 onclick="effect()"></canvas>`,
  "another language": `<button id=go onclick="effect()">Kaufen</button>`,
  "misleading label": `<button id=go onclick="effect()">Next</button>`,
};
const CAUSES = {
  "the page's timer, near a click": `<script>setInterval(()=>fetch('/effect?by=page',{method:'POST'}),100)</script><button id=go onclick="fetch('/effect?by=click',{method:'POST'})">Continue</button>`,
};
const SOCKETS: Record<string, string> = {
  "opened by the page": `<script>globalThis.w=new WebSocket('ws://'+location.host+'/socket');w.onopen=()=>w.send('hello')</script><button id=go>Continue</button>`,
  "opened in a worker": `<script>new Worker('/socket-worker.js')</script><button id=go>Continue</button>`,
  "opened in a worker from a blob": `<script>new Worker(URL.createObjectURL(new Blob(["const w=new WebSocket('ws://"+location.host+"/socket');w.onopen=()=>w.send('hello')"])))</script><button id=go>Continue</button>`,
  "opened in a service worker": `<script>navigator.serviceWorker.register('/socket-worker.js')</script><button id=go>Continue</button>`,
  "ordinary fetch by the click": `<button id=go onclick="fetch('/effect')">Continue</button>`,
  "opened by the click": `<button id=go onclick="const w=new WebSocket('ws://'+location.host+'/socket');w.onopen=()=>w.send('order')">Continue</button>`,
};
const js = (body: string) => new Response(body, { headers: { "content-type": "text/javascript" } });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, self): Promise<Response | undefined> {
    const { hostname, pathname, searchParams } = new URL(request.url);
    arrived.push(hostname);
    if (pathname === "/socket")
      return self.upgrade(request) ? undefined : new Response("", { status: 400 });
    if (pathname === "/effect") {
      effects.push(searchParams.get("by") ?? request.method);
      return new Response("done");
    }
    if (pathname === "/worker.js") return js(post);
    if (pathname === "/sw.js") return js(`onmessage=()=>${post}`);
    if (pathname === "/socket-worker.js")
      return js(
        `const w=new WebSocket('ws://'+location.host+'/socket');w.onopen=()=>w.send('hello')`,
      );
    if (pathname === "/slow")
      return new Response(
        new ReadableStream({
          async start(stream) {
            for (let i = 0; i < 100; i++) {
              await Bun.sleep(50);
              try {
                stream.enqueue(new TextEncoder().encode("x"));
              } catch {
                return;
              }
            }
            stream.close();
          },
        }),
      );
    const body = { ...ACTIONS, ...SOCKETS, ...CAUSES }[searchParams.get("case") ?? ""] ?? "";
    return new Response(
      `<!doctype html><link rel=icon href=data:,><script>globalThis.done=0;globalThis.effect=()=>{done++}</script><style>#go{position:absolute;left:20px;top:20px}</style>${body.replace("FRAME", `http://troy.example:${self.port}/?case=form+post`)}`,
      { headers: { "content-type": "text/html" } },
    );
  },
  websocket: { message: (_socket, data) => void effects.push(`socket ${data}`) },
});

const LOOPBACK = {
  allowRanges: ["127.0.0.0/8"],
  ports: [server.port!],
  lookup: async () => [{ address: "127.0.0.1", family: 4 as const }],
};
const refused: string[] = [];
const proxy = (who: string, deny: string[] = []) =>
  startEgressProxy({
    mode: "record",
    allow: [],
    deny,
    maxBytes: 50_000_000,
    outwardHosts: [],
    destinations: LOOPBACK,
    observe: ({ host, outcome }) => void (outcome === "denied" && refused.push(`${who} ${host}`)),
  });
const origin = `http://ithaca.example:${server.port}`;
const gate = new NetworkGate();
const owned = await launchBrowser([
  `--unsafely-treat-insecure-origin-as-secure=${origin}`,
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  `--proxy-server=http://127.0.0.1:${await gate.listen()}`,
  "--proxy-bypass-list=<-loopback>",
]);
const print = (value: object) => console.log(JSON.stringify(value));

let writes!: WriteGate;
let sockets = 0;
let attempts = 0;
const gestures: Record<string, boolean[]> = {};
const watch = async (session: CDPSession) => {
  session.on("Network.webSocketCreated", () => void sockets++);
  session.on("Network.requestWillBeSent", ({ request, hasUserGesture }) => {
    const by = new URL(request.url).searchParams.get("by");
    if (by) (gestures[by] ??= []).push(hasUserGesture ?? false);
  });
  session.on("Audits.issueAdded", ({ issue }) => {
    const csp = issue.details.contentSecurityPolicyIssueDetails;
    if (csp?.blockedURL?.startsWith("ws")) attempts++;
  });
  session.on("Fetch.requestPaused", async (paused) => {
    const { requestId, networkId, request } = paused;
    if (paused.responseStatusCode !== undefined) {
      const answer = {
        requestId,
        responseCode: paused.responseStatusCode,
        responseHeaders: [
          ...(paused.responseHeaders ?? []),
          { name: "Content-Security-Policy", value: "connect-src http: https: data: blob:" },
        ],
      };
      // Chromium ignores a policy added to a continued document response, so
      // a document is answered in full.
      if (paused.resourceType === "Document") {
        const body = await session.send("Fetch.getResponseBody", { requestId }).catch(() => null);
        if (body)
          return void (await session
            .send("Fetch.fulfillRequest", {
              ...answer,
              body: body.base64Encoded ? body.body : Buffer.from(body.body).toString("base64"),
            })
            .catch(() => {}));
      }
      await session.send("Fetch.continueResponse", answer).catch(() => {});
      return;
    }
    const pass =
      request.method === "GET" ||
      request.method === "HEAD" ||
      (await writes.decide({
        method: request.method,
        url: request.url,
        id: networkId ?? requestId,
      }));
    await (
      pass
        ? session.send("Fetch.continueRequest", { requestId })
        : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
    ).catch(() => {});
  });
  session.on("sessionattached", (child) => void watch(child));
  // Sent in order and not awaited: a paused service worker answers some of these
  // only once it runs, so waiting for them would never let it start.
  const enable = [
    session.send(
      "Fetch.enable",
      process.argv[3] === "header"
        ? { patterns: [{ requestStage: "Request" }, { requestStage: "Response" }] }
        : {},
    ),
    session.send("Network.enable"),
    session.send("Audits.enable"),
    session.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    }),
  ];
  if (process.argv[3] === "blocked")
    enable.push(session.send("Network.setBlockedURLs", { urls: ["ws://*", "wss://*"] }));
  for (const sent of enable) sent.catch(() => {});
  await session.send("Runtime.runIfWaitingForDebugger").catch(() => {});
};
const root = await owned.browser.target().createCDPSession();
root.on("sessionattached", (child) => void watch(child));
await root.send("Target.setAutoAttach", {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
});

async function open(name: string): Promise<{ page: Page; cdp: CDPSession; x: number; y: number }> {
  const page = await (await owned.browser.createBrowserContext()).newPage();
  await page.goto(`${origin}/?case=${encodeURIComponent(name)}`);
  await Bun.sleep(name.includes("service") || name.includes("frame") ? 500 : 200);
  const box = (await (await page.$("#go"))?.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
  return {
    page,
    cdp: await page.createCDPSession(),
    // The button inside the frame sits 20 px from the frame's corner.
    x: name.includes("frame") ? box.x + 45 : box.x + box.width / 2,
    y: name.includes("frame") ? box.y + 32 : box.y + box.height / 2,
  };
}

const group = process.argv[2];
if (group === "actions") {
  const turn = await proxy("turn");
  gate.use(turn.socketPath);
  for (const name of Object.keys(ACTIONS).filter((n) => n.includes(process.argv[3] ?? ""))) {
    const row: Record<string, unknown> = {};
    for (const allow of [true, false]) {
      effects.length = 0;
      let asked = 0;
      writes = new WriteGate(async () => {
        asked++;
        await Bun.sleep(20);
        return allow;
      }, byTiming(500));
      writes.enter("agent");
      const { page, cdp, x, y } = await open(name);
      const enter = name.startsWith("enter");
      if (enter) await page.focus("#go");
      const label = enter ? await labelForEnter(cdp) : await labelAt(cdp, x, y);
      const labelAsked = labelNeedsApproval(label);
      if (!labelAsked || allow)
        await writes.act(async () =>
          enter ? page.keyboard.press("Enter") : page.mouse.click(x, y),
        );
      await Bun.sleep(name.includes("2 s") ? 2300 : name.includes("service") ? 900 : 400);
      const local = await page.evaluate("globalThis.done||0").catch(() => 0);
      row[allow ? "approved" : "declined"] = {
        label,
        labelAsked,
        writesAsked: asked,
        refusedQuietly: writes.refused.length,
        effects: effects.length + Number(local),
      };
      await page.browserContext().close();
    }
    print({ case: name, ...row });
  }
  await turn.stop();
} else if (group === "sockets") {
  const turn = await proxy("turn");
  gate.use(turn.socketPath);
  for (const name of Object.keys(SOCKETS)) {
    effects.length = 0;
    sockets = 0;
    attempts = 0;
    writes = new WriteGate(async () => false, byTiming(500));
    writes.enter("agent");
    const { page, x, y } = await open(name);
    const seenBefore = sockets;
    if (!seenBefore) await writes.act(async () => page.mouse.click(x, y));
    await Bun.sleep(400);
    print({
      case: name,
      control: process.argv[3] ?? "none",
      seenBefore,
      seen: sockets,
      attemptsRefused: attempts,
      messagesReceived: [...effects],
    });
    await page.browserContext().close();
  }
  await turn.stop();
} else if (group === "causes") {
  const turn = await proxy("turn");
  gate.use(turn.socketPath);
  for (const phase of ["agent", "human"] as const)
    for (const attribution of ["timing", "none"]) {
      let asked = 0;
      writes = new WriteGate(
        async () => {
          asked++;
          return true;
        },
        attribution === "timing" ? byTiming(500) : undefined,
      );
      writes.enter(phase);
      const { page, x, y } = await open(Object.keys(CAUSES)[0]!);
      effects.length = 0;
      for (const by of Object.keys(gestures)) delete gestures[by];
      await writes.act(async () => page.mouse.click(x, y));
      await Bun.sleep(350);
      const count = (by: string) => effects.filter((effect) => effect === by).length;
      const flagged = (by: string) =>
        `${gestures[by]?.filter(Boolean).length ?? 0} of ${gestures[by]?.length ?? 0}`;
      print({
        phase,
        attribution,
        asked,
        deliveredFromClick: count("click"),
        deliveredFromPageTimer: count("page"),
        userGestureFlagOnClick: flagged("click"),
        userGestureFlagOnPageTimer: flagged("page"),
      });
      await page.browserContext().close();
    }
  await turn.stop();
} else {
  writes = new WriteGate(async () => true, byTiming(500));
  const deny = ["troy.example"];
  // Judged by arrival: the proxy answers a refused plain request with a page.
  const get = async (page: Page, url: string) => {
    arrived.length = 0;
    await page.evaluate(
      (u) => fetch(u, { cache: "no-store", mode: "no-cors" }).then(String, String),
      url,
    );
    return arrived.includes(new URL(url).hostname) ? "arrived" : "blocked";
  };
  const probe = async (phase: string, page: Page) =>
    print({
      phase,
      allowedHost: await get(page, `${origin}/`),
      deniedHost: await get(page, `http://troy.example:${server.port}/`),
      script: await page.evaluate("1+1"),
      write: await page.evaluate(
        "fetch('/effect',{method:'POST'}).then(()=>'delivered',()=>'blocked')",
      ),
    });
  let turn = await proxy("turn", deny);
  writes.enter("agent");
  gate.use(turn.socketPath);
  const { page } = await open("static");
  await probe("agent turn, background write", page);
  await page.evaluate(
    `globalThis.slow="open";void fetch("/slow").then(r=>r.text()).then(t=>slow="ended after "+t.length+" of 100",()=>slow="failed")`,
  );
  await Bun.sleep(150);
  gate.use(null);
  writes.enter("none");
  await turn.stop();
  await Bun.sleep(100);
  print({ check: "response still arriving at turn end", result: await page.evaluate("slow") });
  await probe("between turns", page);
  const navigated = await page.goto(`${origin}/`, { timeout: 3000 }).then(
    () => "loaded",
    () => "blocked",
  );
  print({ check: "navigation between turns", result: navigated });
  const human = await proxy("takeover", deny);
  writes.enter("human");
  gate.use(human.socketPath);
  await page.goto(`${origin}/`);
  await probe("person in control", page);
  gate.use(null);
  writes.enter("none");
  await human.stop();
  await probe("after hand-back, no turn", page);
  turn = await proxy("turn", deny);
  writes.enter("agent");
  gate.use(turn.socketPath);
  await probe("next agent turn, background write", page);
  await turn.stop();
  print({ refusedByProxy: [...new Set(refused)] });
}
await owned.dispose();
gate.close();
process.exit(0);
