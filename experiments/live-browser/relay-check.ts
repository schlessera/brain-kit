/** Desktop check of the relay and its command list (#3124). Not WebView evidence. */
import { launchBrowser } from "./browser.js";
import { CLAUDE_LIMIT, Executor, Sizing, type Step } from "./executor.js";
import { startFixture } from "./fixture.js";
import { HumanInputDriver } from "./human-input.js";
import { runClaudeTurn } from "./native.js";
import { PageHost, RelayedSession } from "./relay.js";
import { FULL, PageView } from "./stream.js";

const size = { width: 412, height: 800 };
const fixture = startFixture((_request, url) =>
  url.pathname === "/relay"
    ? new Response(
        `<!doctype html><title>Argo log</title><meta name=viewport content="width=device-width"><style>body{margin:0;height:3000px;font:16px sans-serif}input,button{position:absolute;left:20px;width:200px;height:40px}</style><input id=q style="top:20px"><button id=go style="top:80px" onclick="document.title=q.value">Log</button>`,
        { headers: { "content-type": "text/html" } },
      )
    : undefined,
);
const owned = await launchBrowser();
const tab = await owned.browser.newPage();
await tab.setViewport({ ...size, isMobile: true, hasTouch: true });
const page = await tab.createCDPSession();

const TOKEN = crypto.randomUUID();
let session!: RelayedSession;
let ready = Promise.withResolvers<void>();
let unknown = -1;
let wireBytes = 0;
const server = Bun.serve<{ session?: RelayedSession }>({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request, self) =>
    self.upgrade(request, { data: {} }) ? undefined : new Response("", { status: 400 }),
  websocket: {
    maxPayloadLength: 20_000_000,
    message(socket, data) {
      const text = String(data);
      wireBytes += text.length;
      if (socket.data.session) return socket.data.session.receive(text);
      if (JSON.parse(text).token !== TOKEN) return socket.close(4401);
      session = socket.data.session = new RelayedSession((out) => void socket.send(out));
      ready.resolve();
    },
    close: (socket) => {
      if (socket.data.session) unknown = socket.data.session.disconnected();
    },
  },
});
const url = `ws://127.0.0.1:${server.port}`;
let lost = Promise.withResolvers<void>();
const host = new PageHost(page, () => lost.resolve());
const report = (check: string, detail: object) => console.log(JSON.stringify({ check, ...detail }));
const evaluate = async (expression: string) =>
  (
    (await session.send("Runtime.evaluate", { expression, returnByValue: true })) as {
      result: { value: unknown };
    }
  ).result.value;
const refused = (work: Promise<unknown>) =>
  work.then(
    () => "ALLOWED",
    (error: Error) => error.message,
  );
const until = async (work: () => Promise<boolean>) => {
  for (let i = 0; i < 80 && !(await work()); i++) await Bun.sleep(25);
};

await host.connect(url, "wrong");
await lost.promise;
report("wrong token", { sessionOpened: session !== undefined });
lost = Promise.withResolvers<void>();
await host.connect(url, TOKEN);
await ready.promise;

await session.send("Page.enable");
await session.send("Page.navigate", { url: `${fixture.origin}/relay` });
await until(async () => (await evaluate("document.readyState")) === "complete");
report("navigate and evaluate", { title: await evaluate("document.title") });
report("refusals", {
  file: await refused(session.send("Page.navigate", { url: "file:///etc/hostname" })),
  cookies: await refused(session.send("Network.getAllCookies")),
  target: await refused(session.send("Target.createTarget", { url: "about:blank" })),
});
const step: Step = async (command) => {
  await command();
  return true;
};
const results = await runClaudeTurn(
  [
    { id: "1", name: "left_click", input: { coordinate: [100, 40] } },
    { id: "2", name: "type", input: { text: "Aulis" } },
    { id: "3", name: "left_click", input: { coordinate: [100, 100] } },
    { id: "4", name: "screenshot", input: {} },
  ] as never,
  new Executor(() => session.cdp, new Sizing(size, CLAUDE_LIMIT)),
  step,
);
report("executor task", {
  errors: results.filter((r) => r.is_error).length,
  title: await evaluate("document.title"),
});

const ages: number[] = [];
const view = new PageView(session.cdp, { ...FULL, ...size }, (frame) => {
  ages.push(Date.now() - frame.capturedAt);
  view.drawn();
});
await view.start();
const hand = new HumanInputDriver(session.cdp, size);
const before = wireBytes;
const started = performance.now();
for (let swipe = 0; swipe < 3; swipe++) {
  await hand.apply({ type: "touch", phase: "start", x: 0.5, y: 0.8 });
  for (let y = 0.78; y > 0.3; y -= 0.02) {
    await hand.apply({ type: "touch", phase: "move", x: 0.5, y });
    await Bun.sleep(12);
  }
  await hand.apply({ type: "touch", phase: "end", x: 0.5, y: 0.3 });
}
const seconds = (performance.now() - started) / 1000;
// Read before typing, which scrolls the focused field back into view.
const scrolled = await evaluate("scrollY");
await hand.apply({ type: "compose", text: "日", cursor: 1 });
await hand.apply({ type: "text", text: "日本" });
ages.sort((a, b) => a - b);
report("touch, text and screencast", {
  scrolled,
  text: await evaluate("q.value"),
  frames: ages.length,
  ageP50: ages[ages.length >> 1],
  frameKB: Math.round(view.counts.bytes / view.counts.sent / 1000),
  kBPerSecond: Math.round((wireBytes - before) / seconds / 1000),
});

const pending = refused(
  session.send("Runtime.evaluate", { expression: "new Promise(()=>{})", awaitPromise: true }),
);
await Bun.sleep(50);
const old = session;
host.close();
await lost.promise;
let framesAfter = 0;
page.on("Page.screencastFrame", () => framesAfter++);
await tab.evaluate("scrollBy(0,300)");
await Bun.sleep(400);
report("disconnect", {
  pending: await pending,
  unknown,
  later: await refused(old.send("Page.enable")),
  framesAfter,
});

ready = Promise.withResolvers<void>();
await host.connect(url, TOKEN);
await ready.promise;
report("reconnect", { newSession: session !== old, title: await evaluate("document.title") });
report("commands used", { used: [...old.used].sort() });
await owned.dispose();
await fixture.stop();
process.exit(0);
