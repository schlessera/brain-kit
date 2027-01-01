// What a reconnect waits for, with each part of #6278 alone and together, in
// the offline Chromium image: bun experiments/pwa/reconnect.ts 5. One page
// loses its socket while an answer runs; the page's own WebSocket leaves out
// what an arm does not use, as an older client or host would.
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStaticBackendRegistry } from "@schlessera/brain-ui-server";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createFixtureApp } from "../../packages/ui-server/tests/helpers/native-app-fixture";
import { testServerConfig } from "../../packages/ui-server/tests/helpers/test-config";
import { makeFakeBackend, resultFrame } from "../../packages/ui-server/tests/helpers/fake-backend";
import { seedServingDb } from "../../packages/ui-server/tests/helpers/serving-seed";
import { createInboxStore } from "../../packages/ui-server/src/inbox/store";
import { browser, mobile } from "./mobile";

const repetitions = Number(process.argv[2] ?? 5);
const ARMS = {
  before: [],
  flag: ["flag"],
  requests: ["requests"],
  catchUp: ["catchUp"],
  together: ["flag", "requests", "catchUp"],
} as const;
type Use = "flag" | "requests" | "catchUp";
interface Seen {
  opened: number;
  sent: string[];
  got: { type: string; at: number }[];
}

/** Runs in the page, before the app: records each socket and withholds what `use` lacks. */
function install() {
  const Native = window.WebSocket;
  const seen: Seen[] = [];
  const wire = { use: ["flag", "requests", "catchUp"] as Use[], seen };
  class Wire extends Native {
    private readonly log: Seen = { opened: 0, sent: [], got: [] };
    private readonly created = performance.now();
    constructor(url: string) {
      super(wire.use.includes("flag") ? url : url.split("?")[0]!);
      seen.push(this.log);
      this.addEventListener("open", () => (this.log.opened = this.at()));
    }
    private at = () => performance.now() - this.created;
    override send(data: string) {
      const frame = JSON.parse(data);
      if (!wire.use.includes("requests")) delete frame.bootstrap;
      this.log.sent.push(frame.type);
      super.send(JSON.stringify(frame));
    }
    override set onmessage(handler: ((event: MessageEvent) => void) | null) {
      super.onmessage = (event: MessageEvent) => {
        const frame = JSON.parse(String(event.data));
        this.log.got.push({ type: frame.type, at: this.at() });
        if (frame.type === "server_hello") {
          if (!wire.use.includes("requests")) delete frame.capabilities.helloBootstrap;
          if (!wire.use.includes("catchUp")) delete frame.capabilities.inboxCatchUp;
        }
        handler?.({ data: JSON.stringify(frame) } as MessageEvent);
      };
    }
  }
  Object.assign(window, { WebSocket: Wire, wire });
}

const median = (values: number[]) =>
  Math.round(values.toSorted((a, b) => a - b)[values.length >> 1]! * 10) / 10;

const scratch = mkdtempSync(join(tmpdir(), "ithaca-reconnect-"));
const assets = join(scratch, "assets");
const brain = join(scratch, "brain");
mkdirSync(assets);
mkdirSync(brain);
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "transport-client.ts")],
  target: "browser",
  minify: true,
});
await Bun.write(join(assets, "client.js"), built.outputs[0]!);
await Bun.write(
  join(assets, "index.html"),
  '<!doctype html><link rel="icon" href="data:,"><div id="app"></div><script type="module" src="/client.js"></script>',
);
const log: SessionHistoryMessage[] = Array.from({ length: 40 }, (_, i) => ({
  role: i % 2 ? "assistant" : "user",
  content: `Log ${i}. ${"The crew checks the sails before we reach Ithaca. ".repeat(40)}`,
  toolCalls: [],
}));
const landed = Promise.withResolvers<void>();
const backend = makeFakeBackend({
  id: "voyage",
  getHistory: async () => structuredClone(log),
  async startTurn({ bridge, prompt }) {
    bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: false });
    log.push({ role: "user", content: prompt, toolCalls: [] });
    bridge.emit({ type: "text_delta", sessionId: "ithaca", text: "Rowing." });
    await landed.promise;
    bridge.emit(resultFrame("ithaca"));
  },
});
const app = await createFixtureApp({
  config: testServerConfig({ brain, db: join(scratch, "ui.db") }),
  registry: createStaticBackendRegistry([backend], backend.id),
  staticRoot: assets,
});
seedServingDb(app.db, (db) => {
  db.run(
    "INSERT INTO sessions(id,title,created_at,last_active_at,provider_id,backend_id) VALUES ('ithaca','Voyage',1,1,'voyage','voyage')",
  );
  const inbox = createInboxStore(db);
  for (let i = 0; i < 50; i++)
    inbox.ingest({
      threadId: `thread-${i}`,
      itemId: `item-${i}`,
      dedupKey: `dedup-${i}`,
      stagingId: `staging-${i}`,
      source: "share",
      stakes: 2,
      expiresAt: Date.now() + 86_400_000,
    });
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: app.fetch,
  websocket: app.websocket,
});
const link = await mobile(server.port!);
const chromium = await browser();
try {
  const page = await chromium.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(install);
  await page.goto(link.origin);
  await page.evaluate(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }),
  );
  link.start();
  const wait = (expression: string) =>
    page.waitForFunction(expression, undefined, { timeout: 15_000 });
  await page.evaluate("start()");
  await wait("state().connected");
  await page.evaluate("resume()");
  await wait("state().count === 40");
  const composer = page.locator("textarea.bk-composer");
  await composer.fill("Row to Ithaca");
  await composer.press("Enter");
  const last = "wire.seen.at(-1)";
  // The send is confirmed: a drop before that also measures its recovery.
  await wait(`${last}.got.some((f) => f.type === "text_delta")`);
  const got = (type: string) => `${last}.got.filter((f) => f.type === "${type}")`;
  /** Every answer a reconnect asks for has arrived. */
  const settled = [
    `${got("session_history")}.length > 0`,
    `${got("activity_snapshot")}.length > 0`,
    `${last}.got.filter((f) => /^safety_(page|unavailable|subscribed)/.test(f.type)).length > 0`,
    `${last}.got.filter((f) => /^inbox_(snapshot|catch_up)$/.test(f.type)).length > 1`,
  ].join(" && ");
  async function reconnect(use: readonly Use[]) {
    const sockets = (await page.evaluate("wire.seen.length")) as number;
    await page.evaluate((next) => {
      (window as unknown as { wire: { use: readonly Use[] } }).wire.use = next;
    }, use);
    link.drop();
    await wait("!state().connected");
    // Coming online skips the client's backoff.
    await page.evaluate("window.dispatchEvent(new Event('online'))");
    await wait(`wire.seen.length > ${sockets}`);
    const from = link.bytes();
    await wait(settled);
    // A second replay, where there is one, is still on its way.
    await page.waitForTimeout(500);
    const to = link.bytes();
    const seen = (await page.evaluate(last)) as Seen;
    const at = (type: RegExp) => seen.got.filter((f) => type.test(f.type)).map((f) => f.at);
    return {
      open: seen.opened,
      hello: at(/^server_hello$/)[0]!,
      // The turn is known to run once the last replay's status is here.
      firstReplay: at(/^session_history$/)[0]!,
      lastReplay: at(/^session_history$/).at(-1)!,
      activity: at(/^activity_snapshot$/)[0]!,
      inbox: at(/^inbox_(snapshot|catch_up)$/)[1]!,
      safety: at(/^safety_/)[0]!,
      replays: at(/^session_history$/).length,
      sent: seen.sent.length,
      received: seen.got.length,
      up: to.wsUp - from.wsUp,
      down: to.wsDown - from.wsDown,
    };
  }
  // Both the page and the host start each arm from the same baseline.
  await reconnect(ARMS.together);
  const runs = Object.fromEntries(
    Object.keys(ARMS).map((arm) => [arm, [] as Awaited<ReturnType<typeof reconnect>>[]]),
  );
  for (let i = 0; i < repetitions; i++)
    for (const [arm, use] of Object.entries(ARMS)) {
      // An arm without catch-up leaves no baseline for the next.
      await reconnect(ARMS.together);
      const run = await reconnect(use);
      runs[arm]!.push(run);
      console.log(JSON.stringify({ arm, run: i + 1, ...run }));
    }
  for (const [arm, all] of Object.entries(runs))
    console.log(
      JSON.stringify({
        arm,
        medianOf: all.length,
        ...Object.fromEntries(
          Object.keys(all[0]!).map((key) => [
            key,
            median(all.map((run) => run[key as keyof typeof run])),
          ]),
        ),
      }),
    );
} finally {
  await chromium.close();
  landed.resolve();
  link.close();
  server.stop(true);
  await app.close();
  rmSync(scratch, { recursive: true, force: true });
}
