import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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
import { fixture } from "./transcript";
import { measureHistory } from "./measure-history";
import { browser, mobile } from "./mobile";

const repetitions = Number(process.argv[2] ?? 3);
const historyRun = process.argv[4] === "pages";
const baseline = process.argv[3] ?? "2c7aeb1740def61d03c121d33030a74ed988112e";
const git = (...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
};
async function bundle(before: boolean) {
  // Hold the host, SDK and fixture fixed. Replay only the changed React
  // sources from the base revision. No patching the running checkout.
  const paths = new Set(
    git("diff", "--name-only", baseline, "--", "packages/ui-react/src").trim().split("\n"),
  );
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "client.ts")],
    target: "browser",
    minify: true,
    plugins: before
      ? [
          {
            name: "baseline",
            setup(build) {
              build.onLoad({ filter: /\/ui-react\/src\/.*\.tsx?$/ }, ({ path }) => {
                const file = relative(process.cwd(), path);
                if (!paths.has(file)) return;
                return {
                  contents: git("show", baseline + ":" + file),
                  loader: file.endsWith(".tsx") ? "tsx" : "ts",
                };
              });
            },
          },
        ]
      : [],
  });
  if (!result.success) throw new AggregateError(result.logs);
  return result.outputs[0]!;
}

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
const bundles = { before: await bundle(true), after: await bundle(false) };
async function trial(variant: keyof typeof bundles, expand: boolean, length?: number) {
  const before = variant === "before";
  const dir = mkdtempSync(join(scratch, "trial-")),
    brain = join(dir, "brain");
  await createFixtureBrain(process.cwd(), brain, { linkDependencies: false });
  installFakeBrain(brain, {
    body: `if (args[0] === "index") ${FAKE_INDEX_SOURCE} else console.log(JSON.stringify(args[0] === "module" ? {enabled:[],available:[]} : {}));`,
  });
  await Bun.write(join(assets, "client.js"), bundles[variant]);
  const transcript: SessionHistoryMessage[] = length
    ? fixture(length)
    : Array.from({ length: 40 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: "Log " + i + ". " + "The crew checks the sails before we reach Ithaca. ".repeat(4),
        toolCalls: [],
      }));
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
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
        for (let i = 0; i < 20; i++) {
          text("Row " + i + ". ");
          await Bun.sleep(15);
        }
      if (turn === 2) {
        for (const [i, gate] of gates.entries()) {
          const toolUseId = "sail-" + i,
            toolName = "Read",
            input = { path: "notes/sail-" + i + ".md" };
          bridge.emit({ type: "tool_use_start", sessionId, toolUseId, toolName });
          bridge.emit({ type: "tool_use_complete", sessionId, toolUseId, toolName, input });
          if (expand) await gate.promise;
          const output = "Reef " + i + ". " + "Ithaca ".repeat(1200);
          bridge.emit({ type: "tool_result", sessionId, toolUseId, output, isError: false });
          message.toolCalls.push({ id: toolUseId, name: toolName, input, output });
        }
        for (let i = 0; i < 100; i++) text("West wind.");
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
  const page = await chromium.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const requests: string[] = [],
    frames: string[] = [],
    textTimes: number[] = [];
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
    page.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        const frame = JSON.parse(payload.toString());
        frames.push(frame.type + (frame.type === "status" ? ":" + frame.detail : ""));
        if (frame.type === "text_delta") textTimes.push(now());
        if (
          frame.type === "activity_delta" &&
          ["tool_input", "tool_output"].includes(frame.event?.eventType)
        )
          payloadBytes += Buffer.byteLength(payload);
      }),
    );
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
    await page.goto(link.origin);
    link.start();
    const start = now();
    await page.evaluate("start()");
    await wait("state().connected && document.querySelector('textarea.bk-composer')");
    const ready = now() - start;
    await wait("state().drafts===5");
    record("cold", now() - start);
    if (length) {
      await measureHistory(page, link, variant, transcript);
      return;
    }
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
    await until(() => textTimes.length >= 20);
    await wait("!state().streaming");
    record("paced", now() - a);
    const b = await send(2);
    if (expand) {
      for (let i = 0; i < 2; i++) {
        await wait("state().tools.length>" + i);
        await page.evaluate("expand(state().tools[" + i + "])");
        await wait("document.querySelector('#row').innerText.includes('sail-" + i + ".md')");
        gates[i]!.resolve();
        await wait("document.querySelector('#row').innerText.includes('Reef " + i + ".')");
        const payloads = () => page.locator("#row pre").allTextContents();
        const seen = await payloads();
        assert.equal(seen.length, 2);
        assert.ok(seen[0]!.includes("sail-" + i + ".md") && seen[1]!.startsWith("Reef " + i + "."));
        await page.evaluate("expand(null)");
        await wait("!document.querySelector('#row pre')");
        await page.evaluate("expand(state().tools[" + i + "])");
        await wait("document.querySelectorAll('#row pre').length===2");
        assert.deepEqual(await payloads(), seen);
        if (i === 0) await page.evaluate("expand(null)");
      }
    }
    await until(() => textTimes.length >= 120);
    await wait("!state().streaming");
    record("burst", now() - b);
    const uninterrupted = link.bytes(),
      elapsed = now() - start;
    const c = await send(3);
    await until(() => textTimes.length >= 121);
    const disconnect = now(),
      frameCount = frames.length;
    link.drop();
    unseen.resolve();
    await wait("!state().connected");
    await wait("state().connected");
    await until(() => frames.slice(frameCount).includes("status:Session in progress"));
    const reattach = now() - disconnect;
    resume.resolve();
    await until(() => frames.slice(frameCount).includes("status:Session loaded"));
    await wait(
      "!state().streaming && document.body.innerText.includes('and arrived.') && document.body.innerText.includes('passed the Sirens')",
    );
    const recovered = now();
    if (expand) {
      await wait("document.querySelectorAll('#row pre').length===2");
      assert.deepEqual(
        (await page.locator("#row pre").allTextContents()).map(
          (s) => s.includes("sail-1.md") || s.startsWith("Reef 1."),
        ),
        [true, true],
      );
    }
    await Bun.sleep(350);
    record("drop", recovered - c);
    const first = [textTimes[0]! - a, textTimes[20]! - b, textTimes[120]! - c];
    const waits = ready + history + first[0]! + first[1]!;
    assert.ok(requests.some((p) => p.includes("vpn-check")));
    assert.equal(
      requests.some((p) => p.includes("/bootstrap?")),
      !before,
    );
    assert.equal(
      requests.filter((p) => p.includes("/activity/runs/return-")).length,
      before ? 5 : 0,
    );
    assert.equal(requests.filter((p) => /drafts\/draft-\d$/.test(p)).length, before ? 5 : 0);
    assert.equal(payloadBytes > 0, before);
    assert.equal(
      requests.some((p) => p.includes("include=payloads")),
      expand && !before,
    );
    assert.equal(await page.evaluate("state().count"), 46);
    console.log(
      JSON.stringify({
        variant,
        expand,
        ready,
        history,
        first,
        burstBps: Math.round(1e6 / (textTimes[119]! - b)),
        reattach,
        waits,
        dropWaits: waits + first[2]! + recovered - disconnect,
        elapsed,
        dropElapsed: recovered - start,
        payloadBytes,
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
    for (const gate of gates) gate.resolve();
    unseen.resolve();
    resume.resolve();
    await page.close();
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
    '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><div id="app"></div><div id="row" style="position:fixed;top:0;max-height:40vh;width:100%;overflow:auto;background:white"></div><script type="module" src="/client.js"></script>',
  );
  for (const [file, pkg] of [
    ["kit", "ui-kit"],
    ["app", "ui-react"],
  ] as const)
    copyFileSync(resolve("packages", pkg, "dist/styles.css"), join(assets, file + ".css"));
  for (let i = 0; i < repetitions; i++)
    for (const scenario of historyRun ? [40, 300, 1000] : [false, true])
      for (const variant of (i % 2 ? ["after", "before"] : ["before", "after"]) as Array<
        keyof typeof bundles
      >)
        await trial(
          variant,
          scenario === true,
          typeof scenario === "number" ? scenario : undefined,
        );
} finally {
  await chromium.close();
  rmSync(scratch, { recursive: true, force: true });
}
