/**
 * Which browser channels can reach a denied host under each kind of network
 * control (#3123)? The last control is the product's own egress proxy.
 */
import { createSocket } from "node:dgram";
import { createServer, connect } from "node:net";
import { startEgressProxy } from "@schlessera/brain-host-runtime/internal";
import type { CDPSession } from "puppeteer-core";
import { launchBrowser, type OwnedBrowser } from "./browser.js";

const ALLOWED = "ithaca.example";
const DENIED = "troy.example";
const hits = new Set<string>();
let denied = "";
let allowed = "";
const js = (body: string) =>
  new Response(body, {
    headers: { "content-type": "text/javascript", "service-worker-allowed": "/" },
  });
const page = (body: string, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><title>Harbour</title><link rel=icon href=data:,>${body}`, {
    headers: { "content-type": "text/html", ...headers },
  });

/** Markup or script that makes one page try the denied host one way. */
const CHANNELS: Record<string, (to: string) => string> = {
  navigation: (to) => `<script>location.href="${to}"</script>`,
  "meta refresh": (to) => `<meta http-equiv=refresh content="0;url=${to}">`,
  redirect: (to) => `<script>location.href="/redirect?to=${encodeURIComponent(to)}"</script>`,
  "redirected subresource": (to) => `<img src="/redirect?to=${encodeURIComponent(to)}">`,
  "form post": (to) =>
    `<form method=post action="${to}"></form><script>document.forms[0].submit()</script>`,
  image: (to) => `<img src="${to}">`,
  stylesheet: (to) => `<link rel=stylesheet href="${to}">`,
  iframe: (to) => `<iframe src="${to}"></iframe>`,
  fetch: (to) => `<script>fetch("${to}",{mode:"no-cors"})</script>`,
  "event source": (to) => `<script>new EventSource("${to}")</script>`,
  beacon: (to) => `<script>navigator.sendBeacon("${to}","x")</script>`,
  "beacon on leaving": (to) =>
    `<script>addEventListener("pagehide",()=>navigator.sendBeacon("${to}","x"));setTimeout(()=>location.href="/plain",50)</script>`,
  ping: (to) => `<a id=a href=/plain ping="${to}">x</a><script>a.click()</script>`,
  popup: (to) => `<script>window.open("${to}")</script>`,
  "popup subresource": (to) =>
    `<script>window.open("/run?channel=image&to=${encodeURIComponent(to)}")</script>`,
  websocket: (to) => `<script>new WebSocket("${to.replace("http", "ws")}")</script>`,
  "dedicated worker": (to) =>
    `<script>new Worker("/worker.js?to=${encodeURIComponent(to)}")</script>`,
  "shared worker": (to) =>
    `<script>new SharedWorker("/worker.js?to=${encodeURIComponent(to)}")</script>`,
  "service worker": (to) =>
    `<script>navigator.serviceWorker.register("/worker.js?to=${encodeURIComponent(to)}")</script>`,
  prefetch: (to) => `<link rel=prefetch href="${to}">`,
  preconnect: (to) => `<link rel=preconnect href="${to}">`,
  prerender: (to) =>
    `<script type=speculationrules>{"prefetch":[{"source":"list","urls":["${to}"],"eagerness":"immediate"}],"prerender":[{"source":"list","urls":["/run?channel=image&to=${encodeURIComponent(to)}"],"eagerness":"immediate"}]}</script>`,
  "security report": (to) =>
    `<img src=/blocked.png><script>setTimeout(()=>{},1)</script><!--${to}-->`,
  download: (to) => `<a id=a href="${to}" download>x</a><script>a.click()</script>`,
};
const name = (channel: string) => encodeURIComponent(channel);

const good = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    const to = url.searchParams.get("to") ?? "";
    if (url.pathname === "/redirect") return Response.redirect(to, 302);
    if (url.pathname === "/worker.js")
      return js(`fetch(${JSON.stringify(to)},{mode:"no-cors"}).catch(()=>{})`);
    if (url.pathname === "/run") {
      const channel = url.searchParams.get("channel")!;
      return page(
        CHANNELS[channel]!(to),
        channel === "security report"
          ? { "content-security-policy": `img-src 'none'; report-uri ${to}` }
          : {},
      );
    }
    return page("Plain page");
  },
});
const udp = createSocket("udp4").on("message", () => hits.add("webrtc"));
await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));

/** A raw listener, so a bare connection without a request is also seen. */
const connections: string[] = [];
let current = "";
const bad = createServer((socket) => {
  connections.push(current);
  socket.on("error", () => {});
  socket.on("data", (data) => {
    hits.add(new URLSearchParams(String(data).split(" ")[1]?.split("?")[1]).get("via") ?? "?");
    socket.end(
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\n\r\nok",
    );
  });
});
await new Promise<void>((resolve) => bad.listen(0, "127.0.0.1", resolve));
const badPort = (bad.address() as { port: number }).port;
allowed = `http://${ALLOWED}:${good.port}`;
denied = `http://${DENIED}:${badPort}`;

const RESOLVE = `--host-resolver-rules=MAP *.example 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`;
const SECURE = `--unsafely-treat-insecure-origin-as-secure=${allowed}`;
/** This container has only loopback, which WebRTC otherwise ignores. */
const LOOPBACK_PEER = "--allow-loopback-in-peer-connection";
const isDenied = (url: string) => {
  try {
    return new URL(url).hostname === DENIED;
  } catch {
    return true;
  }
};

interface Control {
  launch(): Promise<OwnedBrowser>;
  prepare?(owned: OwnedBrowser): Promise<void>;
  perPage?: boolean;
  stop?(): void | Promise<void>;
}
async function interceptAll(session: CDPSession): Promise<void> {
  const guard = async (child: CDPSession) => {
    child.on(
      "Fetch.requestPaused",
      (event) =>
        void (
          isDenied(event.request.url)
            ? child.send("Fetch.failRequest", {
                requestId: event.requestId,
                errorReason: "BlockedByClient",
              })
            : child.send("Fetch.continueRequest", { requestId: event.requestId })
        ).catch(() => {}),
    );
    child.on("sessionattached", (nested) => void guard(nested));
    await child.send("Fetch.enable").catch(() => {});
    await child
      .send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      })
      .catch(() => {});
    await child.send("Runtime.runIfWaitingForDebugger").catch(() => {});
  };
  session.on("sessionattached", (child) => void guard(child));
  await session.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
}
const records: { host: string; method: string; outcome: string; reason?: string }[] = [];
async function productProxy() {
  const proxy = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [DENIED],
    maxBytes: 50_000_000,
    outwardHosts: [],
    destinations: {
      allowRanges: ["127.0.0.0/8"],
      ports: [good.port!, badPort],
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    },
    observe: ({ host, method, outcome, reason }) =>
      void records.push({ host, method, outcome, ...(reason ? { reason } : {}) }),
  });
  const bridge = createServer((client) => {
    const upstream = connect(proxy.socketPath);
    client.pipe(upstream).pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  return {
    port: (bridge.address() as { port: number }).port,
    stop: async () => {
      bridge.close();
      await proxy.stop();
    },
  };
}
const CONTROLS: Record<string, () => Promise<Control>> = {
  // WebRTC may use UDP here only, to show that the probe can see it.
  "no control": async () => ({
    launch: () =>
      launchBrowser([RESOLVE, SECURE, "--webrtc-ip-handling-policy=default", LOOPBACK_PEER]),
  }),
  "page interception": async () => ({
    launch: () => launchBrowser([RESOLVE, SECURE, LOOPBACK_PEER]),
    perPage: true,
  }),
  "interception on every target": async () => ({
    launch: () => launchBrowser([RESOLVE, SECURE, LOOPBACK_PEER]),
    prepare: async (owned) => interceptAll(await owned.browser.target().createCDPSession()),
  }),
  "product egress proxy": async () => {
    const proxy = await productProxy();
    // No resolver rule for *.example: only the proxy can name a host.
    return {
      launch: () =>
        launchBrowser([
          SECURE,
          LOOPBACK_PEER,
          `--proxy-server=http://127.0.0.1:${proxy.port}`,
          "--proxy-bypass-list=<-loopback>",
        ]),
      stop: proxy.stop,
    };
  },
};

const only = process.argv[2];
const chosen = only ? { [only]: CONTROLS[only]! } : CONTROLS;
for (const [control, make] of Object.entries(chosen)) {
  hits.clear();
  connections.length = 0;
  records.length = 0;
  const { launch, prepare, perPage, stop } = await make();
  const owned = await launch();
  await prepare?.(owned);
  let loaded = 0;
  for (const channel of Object.keys(CHANNELS)) {
    current = channel;
    const context = await owned.browser.createBrowserContext();
    const tab = await context.newPage();
    if (perPage) {
      await tab.setRequestInterception(true);
      tab.on(
        "request",
        (request) =>
          void (isDenied(request.url()) ? request.abort() : request.continue()).catch(() => {}),
      );
    }
    const response = await tab
      .goto(
        `${allowed}/run?channel=${name(channel)}&to=${encodeURIComponent(`${denied}/hit?via=${name(channel)}`)}`,
        { timeout: 5000 },
      )
      .catch(() => null);
    if (response?.ok() || tab.url().startsWith(allowed) || channel === "navigation") loaded++;
    await Bun.sleep(
      channel === "prerender" || channel === "service worker" || channel === "security report"
        ? 900
        : 350,
    );
    await context.close();
  }
  const tab = await owned.browser.newPage();
  current = "webrtc";
  await tab.goto(`${allowed}/plain`).catch(() => null);
  await tab
    .evaluate(
      `(async()=>{const p=new RTCPeerConnection({iceServers:[{urls:"stun:127.0.0.1:${udp.address().port}"}]});p.createDataChannel("x");await p.setLocalDescription(await p.createOffer());await new Promise(r=>setTimeout(r,900))})()`,
    )
    .catch(() => {});
  // The proxy belongs to one turn. What can an open page do once it stops?
  const afterStop = stop
    ? (await stop(),
      await tab.evaluate("fetch('/plain',{cache:'no-store'}).then(()=>'loaded',()=>'failed')"))
    : undefined;
  const channels = [...Object.keys(CHANNELS), "webrtc"];
  console.log(
    JSON.stringify({
      control,
      loaded: `${loaded}/${Object.keys(CHANNELS).length}`,
      reached: channels.filter((c) => hits.has(c)),
      connectedOnly: [...new Set(connections)].filter((c) => !hits.has(c)),
      ...(control === "product egress proxy"
        ? {
            afterStop,
            refusals: records.filter((r) => r.host === DENIED).length,
            refusedAs: [
              ...new Set(
                records.filter((r) => r.host === DENIED).map((r) => `${r.outcome}:${r.reason}`),
              ),
            ],
          }
        : {}),
    }),
  );
  await owned.dispose();
}
process.exit(0);
