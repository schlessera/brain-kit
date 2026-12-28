import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
  resolveServerConfig,
} from "@schlessera/brain-ui-server";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { createFixtureApp } from "../../../packages/ui-server/tests/helpers/native-app-fixture.ts";
import { REFERENCE_INSTANT } from "../../../packages/ui-kit/fixtures/time.ts";
import { captureSearchFixture } from "../../captures/core-fixture.ts";
import { verifyFontCache } from "../../captures/fonts.ts";
import { hashTree } from "../../captures/provenance.ts";

const backend: AgentBackend = {
  id: "odysseus",
  capabilities: {
    resume: true,
    permissions: false,
    thinking: false,
    attachments: false,
    askUser: false,
    costReporting: false,
    concurrentSessions: false,
    followUp: false,
  },
  listProfiles: () => [{ id: "odysseus", label: "Local fixture" }],
  listSessions: async () => [
    {
      id: "raft",
      title: "Raft supplies",
      createdAt: REFERENCE_INSTANT.getTime(),
      lastActiveAt: REFERENCE_INSTANT.getTime(),
      totalCostUsd: 0,
      numTurns: 1,
    },
  ],
  getHistory: async (id) =>
    id !== "raft"
      ? []
      : [
          { role: "user", content: "What should I pack for the crossing?", toolCalls: [] },
          {
            role: "assistant",
            content:
              "Pack **fresh water**, bread and rope for the seventeen-day crossing from Ogygia. Keep the spare timber within reach on the raft.",
            toolCalls: [],
          },
        ],
  async startTurn() {
    throw new Error("Reload must not start a turn");
  },
};

export async function fixture() {
  const root = process.cwd();
  const scratch = await mkdtemp("/tmp/odysseus-");
  const brain = join(scratch, "brain"),
    assets = join(scratch, "client");
  await mkdir(assets);
  await captureSearchFixture(root, brain);
  const fonts = await verifyFontCache(root, "/fonts");
  let css = Buffer.from(fonts.css).toString();
  await mkdir(join(assets, "fonts"));
  for (const asset of fonts.lock.assets) {
    css = css.replaceAll(asset.url, "/" + asset.file);
    await writeFile(join(assets, asset.file), fonts.files.get(asset.url)!);
  }
  await writeFile(join(assets, "fonts.css"), css);
  await writeFile(join(assets, "app.css"), await readFile("packages/ui-react/dist/styles.css"));
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "client.tsx")],
    outdir: assets,
    target: "browser",
    minify: true,
    splitting: true,
    define: { "process.env.NODE_ENV": '"production"' },
    metafile: true,
  });
  if (!build.success) throw new Error(build.logs.join("\n"));
  const inputs = Object.keys(build.metafile!.inputs);
  if (
    !inputs.some((file) => file.endsWith("ui-react/dist/index.js")) ||
    inputs.some((file) => /ui-(react|kit)\/src\//.test(file))
  )
    throw new Error("Expected built packages");
  await writeFile(
    join(assets, "index.html"),
    `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<script>if(location.search==="?early") document.documentElement.dataset.theme=localStorage.getItem("odysseus:brain-theme") || "dark"</script>
<link rel="stylesheet" href="/fonts.css"><link rel="stylesheet" href="/app.css">
<style>html,body,#app{height:100%;margin:0}body{font-family:var(--font-body)}</style>
</head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>`,
  );
  const hash = await hashTree(scratch, "client");
  const app = await createFixtureApp({
    config: resolveServerConfig({
      BRAIN_PATH: brain,
      DB_PATH: join(scratch, "ui.db"),
      AUTH_MODE: "none",
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      BRAIN_UI_PRICING_DISCOVERY: "0",
      BRAIN_UI_MODEL_DISCOVERY: "0",
    }),
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    staticRoot: assets,
  });
  const control = { fault: "" };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    websocket: app.websocket,
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      const resource = path.endsWith(".ttf")
        ? "font"
        : path === "/app.css"
          ? "css"
          : path === "/api/files/content"
            ? "data"
            : null;
      if (resource && control.fault === "delay-" + resource) await Bun.sleep(600);
      if (resource && control.fault === "fail-" + resource)
        return new Response("Fixture unavailable", {
          status: 503,
          headers: { "Cache-Control": "no-store" },
        });
      if (path === "/" || /^\/(?:fonts\/\d+\.ttf|[\w.-]+\.(?:css|js))$/.test(path)) {
        const file = Bun.file(join(assets, path === "/" ? "index.html" : path));
        if (await file.exists())
          return new Response(file, {
            headers: {
              "Cache-Control": path === "/" ? "no-store" : "public, max-age=3600, immutable",
            },
          });
      }
      return app.fetch(req, srv);
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    control,
    hash,
    lock: fonts.hash,
    async close() {
      server.stop(true);
      await app.close();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}
