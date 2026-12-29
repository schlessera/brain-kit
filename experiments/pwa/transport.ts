// Run the same script and client in each built revision, in the offline
// Chromium image: bun experiments/pwa/transport.ts 3. Time from mount,
// excluding shell assets. Each trial has a fresh browser context and host.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createStaticBackendRegistry } from "@schlessera/brain-ui-server";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createFixtureBrain } from "../../scripts/captures/core-fixture";
import {
  FAKE_INDEX_SOURCE,
  installFakeBrain,
} from "../../packages/ui-server/tests/helpers/fake-brain-cli";
import { createFixtureApp } from "../../packages/ui-server/tests/helpers/native-app-fixture";
import { testServerConfig } from "../../packages/ui-server/tests/helpers/test-config";
import { makeFakeBackend, resultFrame } from "../../packages/ui-server/tests/helpers/fake-backend";
import { seedServingDb } from "../../packages/ui-server/tests/helpers/serving-seed";
import { createActivityStore } from "../../packages/ui-server/src/activity/store";
import { browser, mobile } from "./mobile";

const repetitions = Number(process.argv[2] ?? 3);
async function bundle() {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "transport-client.ts")],
    target: "browser",
    minify: true,
  });
  if (!result.success) throw new AggregateError(result.logs);
  return result.outputs[0]!;
}

const PACED = Array.from({ length: 20 }, (_, i) => "Row " + i + ". ");
const BURST = Array.from({ length: 100 }, () => "West wind.");
const uptoBurst = [...PACED, ...BURST].join("").length;
const timestamp = Date.UTC(2026, 6, 12);
const sessionId = "ithaca";
const sessions = Array.from({ length: 50 }, (_, i) => ({
  id: i ? "ship-" + i : sessionId,
  title: "Voyage " + i,
  createdAt: timestamp - i,
  lastActiveAt: timestamp - i,
  totalCostUsd: 0,
  numTurns: 20,
}));
const chromium = await browser();
const scratch = mkdtempSync(join(tmpdir(), "ithaca-pwa-"));
const assets = join(scratch, "assets");
mkdirSync(assets);
const now = () => Math.round(performance.now());
const client = await bundle();
async function trial(run: number) {
  const dir = mkdtempSync(join(scratch, "trial-")),
    brain = join(dir, "brain");
  await createFixtureBrain(process.cwd(), brain, { linkDependencies: false });
  installFakeBrain(brain, {
    body: `if (args[0] === "index") ${FAKE_INDEX_SOURCE} else console.log(JSON.stringify(args[0] === "module" ? {enabled:[],available:[]} : {}));`,
  });
  await Bun.write(join(assets, "client.js"), client);
  const transcript: SessionHistoryMessage[] = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: "Log " + i + ". " + "The crew checks the sails before we reach Ithaca. ".repeat(4),
    toolCalls: [],
  }));

  const resume = Promise.withResolvers<void>();
  const unseen = Promise.withResolvers<void>();
  let turn = 0;
  const backend = makeFakeBackend({
    id: "voyage",
    sessions,
    getHistory: async () => structuredClone(transcript),
    async startTurn({ bridge, prompt }) {
      turn++;
      bridge.emit({ type: "session_info", sessionId, isNew: false });
      transcript.push({ role: "user", content: prompt.split("\n")[0]!, toolCalls: [] });
      const message: SessionHistoryMessage = { role: "assistant", content: "", toolCalls: [] };
      transcript.push(message);
      const text = (text: string) => {
        message.content += text;
        if (turn === 3) message.parts = [{ kind: "text", text: message.content }];
        bridge.emit({ type: "text_delta", sessionId, text });
      };
      if (turn === 1)
        for (const row of PACED) {
          text(row);
          await Bun.sleep(15);
        }
      if (turn === 2) {
        for (let i = 0; i < 2; i++) {
          const toolUseId = "sail-" + i,
            toolName = "Read",
            input = { path: "notes/sail-" + i + ".md" };
          bridge.emit({ type: "tool_use_start", sessionId, toolUseId, toolName });
          bridge.emit({ type: "tool_use_complete", sessionId, toolUseId, toolName, input });

          const output = "Reef " + i + ". " + "Ithaca ".repeat(1200);
          bridge.emit({ type: "tool_result", sessionId, toolUseId, output, isError: false });
          message.toolCalls.push({ id: toolUseId, name: toolName, input, output });
        }
        for (const wind of BURST) text(wind);
      }
      if (turn === 3) {
        text("The ship ");
        await unseen.promise;
        text("passed the Sirens ");
        await resume.promise;
        text("and arrived.");
      }
      bridge.emit(resultFrame(sessionId));
    },
  });
  const app = await createFixtureApp({
    config: testServerConfig({ brain, db: join(dir, "ui.db") }),
    registry: createStaticBackendRegistry([backend], backend.id),
    staticRoot: assets,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
    websocket: app.websocket,
  });
  const link = await mobile(server.port!);
  const context = await chromium.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const requests: string[] = [],
    frames: string[] = [],
    // Fragments may share a frame, so text is counted by its length.
    texts: { at: number; end: number }[] = [];
  const received = () => texts.at(-1)?.end ?? 0;
  /** When the client had more than `length` characters of streamed text. */
  const textAfter = (length: number) => texts.find((t) => t.end > length)!.at;
  let payloadBytes = 0;
  try {
    seedServingDb(app.db, (db) => {
      const store = createActivityStore(db, { writer: "voyage" });
      for (const s of sessions)
        db.run(
          "INSERT INTO sessions(id,title,created_at,last_active_at,provider_id,backend_id) VALUES (?,?,?,?,?,?)",
          [s.id, s.title, s.createdAt, s.lastActiveAt, "voyage", "voyage"],
        );
      for (let i = 0; i < 5; i++) {
        const runId = "return-" + i;
        store.startSpan({
          runId,
          spanId: runId,
          sessionId,
          name: "invoke_agent",
          kind: "turn",
          origin: "session",
          startedAt: timestamp - i,
        });
        store.endSpan(runId, { outcome: "success", endedAt: timestamp + 10 - i });
        store.rollupRun(runId);
      }
    });
    for (let i = 1; i <= 5; i++) {
      const saved = await app.fetch(
        new Request("http://localhost/api/drafts/draft-" + i, {
          method: "PUT",
          headers: {
            host: "localhost",
            origin: "http://localhost",
            "content-type": "application/json",
            "if-match": "0",
            "idempotency-key": "draft-save-" + i,
          },
          body: JSON.stringify({ sessionId: "ship-" + i, text: "Draft " + i, attachmentIds: [] }),
        }),
      );
      assert.equal(saved.status, 200, await saved.text());
    }
    page.on("pageerror", (e) => console.error(e.message));
    page.on("request", (r) => {
      if (r.url().includes("/api/")) requests.push(r.url().slice(link.origin.length));
    });
    let closed = 0,
      hello = 0;
    page.on("websocket", (socket) => {
      socket.on("close", () => {
        closed = now();
      });
      socket.on("framereceived", ({ payload }) => {
        const frame = JSON.parse(payload.toString());
        if (frame.type === "server_hello" && !hello) hello = now();
        frames.push(frame.type + (frame.type === "status" ? ":" + frame.detail : ""));
        if (frame.type === "text_delta")
          texts.push({ at: now(), end: received() + frame.text.length });
        if (
          frame.type === "activity_delta" &&
          ["tool_input", "tool_output"].includes(frame.event?.eventType)
        )
          payloadBytes += Buffer.byteLength(payload);
      });
    });
    const wait = (expression: string) =>
      page.waitForFunction(expression, undefined, { timeout: 15000 });
    const chunks: Record<string, unknown> = {};
    let prior = link.bytes(),
      from = 0;
    function record(stage: string, ms: number) {
      const current = link.bytes();
      chunks[stage] = {
        ms,
        requests: requests.length - from,
        ...Object.fromEntries(
          Object.entries(current).map(([k, v]) => [k, v - prior[k as keyof typeof prior]]),
        ),
      };
      prior = current;
      from = requests.length;
    }
    // Chromium in the loopback-only namespace starts with an offline
    // hint. Simulate an online tab for both runs. The namespace still has
    // no route beyond loopback.
    await page.goto(link.origin);
    await page.evaluate(() =>
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }),
    );
    assert.equal(await page.evaluate(() => navigator.onLine), true);
    link.start();
    const start = now();
    await page.evaluate("start()");
    await wait("state().connected && document.querySelector('textarea.bk-composer')");
    const ready = now() - start;
    await wait("state().drafts===5");
    record("cold", now() - start);
    const open = now();
    await page.evaluate("panel(true)");
    await wait("state().sessions===50");
    await page.evaluate("panel(false);resume()");
    await wait("state().count===40 && document.body.innerText.includes('Log 39.')");
    const history = now() - open;
    await wait("state().history===5");
    record("panel", now() - open);
    const warm = now();
    await page.evaluate("panel(true)");
    await wait("document.body.innerText.includes('Voyage 1')");
    await wait("state().sessions===50 && !state().loading");
    await page.evaluate("panel(false)");
    record("warm", now() - warm);
    const composer = page.locator("textarea.bk-composer");
    async function send(i: number) {
      await composer.fill("Return to Ithaca " + i);
      await composer.locator("..").locator('[aria-label="Send"]').waitFor();
      const sent = now();
      await composer.press("Enter");
      return sent;
    }
    async function until(fn: () => boolean) {
      const start = now();
      while (!fn()) {
        if (now() - start > 15000) throw new Error("Timeout: " + fn);
        await Bun.sleep(5);
      }
    }
    const a = await send(1);
    await until(() => received() >= PACED.join("").length);
    await wait("!state().streaming");
    record("paced", now() - a);
    const b = await send(2);
    await until(() => received() >= uptoBurst);
    await wait("!state().streaming");
    record("burst", now() - b);
    const uninterrupted = link.bytes(),
      elapsed = now() - start;
    const c = await send(3);
    await until(() => received() > uptoBurst);
    const disconnect = now(),
      frameCount = frames.length;
    link.drop();
    unseen.resolve();
    await wait("!state().connected");
    await wait("state().connected");
    await until(() => frames.slice(frameCount).includes("status:Session in progress"));
    assert.ok(closed >= disconnect);
    const reattach = now() - closed;
    resume.resolve();
    await until(() => frames.slice(frameCount).includes("status:Session loaded"));
    await wait(
      "!state().streaming && document.body.innerText.includes('and arrived.') && document.body.innerText.includes('passed the Sirens')",
    );
    const recovered = now();
    await Bun.sleep(350);
    record("drop", recovered - c);
    const first = [
      textAfter(0) - a,
      textAfter(PACED.join("").length) - b,
      textAfter(uptoBurst) - c,
    ];
    const waits = ready + history + first[0]! + first[1]!;
    assert.ok(requests.some((p) => p.includes("vpn-check")));
    assert.ok(payloadBytes > 0);
    assert.equal(await page.evaluate("state().count"), 46);
    console.log(
      JSON.stringify({
        run,
        ready,
        hello: hello - start,
        history,
        first,
        burstBps: Math.round((1000 * BURST.join("").length) / (textAfter(uptoBurst - 1) - b)),
        reattach,
        waits,
        dropWaits: waits + first[2]! + recovered - closed,
        elapsed,
        dropElapsed: recovered - start,
        payloadBytes,
        textFrames: texts.length,
        uninterrupted,
        total: link.bytes(),
        chunks,
        requests,
      }),
    );
  } catch (error) {
    console.error(
      await page.evaluate("window.state?.()"),
      requests,
      frames.slice(-18),
      (await page.locator("body").innerText()).slice(-400),
    );
    throw error;
  } finally {
    unseen.resolve();
    resume.resolve();
    await context.close();
    link.close();
    server.stop(true);
    app.cancelActiveTurns();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  await Bun.write(
    join(assets, "index.html"),
    '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><div id="app"></div><script type="module" src="/client.js"></script>',
  );
  for (const [file, pkg] of [
    ["kit", "ui-kit"],
    ["app", "ui-react"],
  ] as const)
    copyFileSync(resolve("packages", pkg, "dist/styles.css"), join(assets, file + ".css"));
  for (let i = 0; i < repetitions; i++) await trial(i + 1);
} finally {
  await chromium.close();
  rmSync(scratch, { recursive: true, force: true });
}
