// Evidence-only host for epic #2079. The real ui-server app with a keyless
// scripted backend (no provider, no network) whose assistant reply carries a
// ```diagram fence, and the real puppeteer renderer behind /api/render so the
// message's share → PDF runs the shipped static path. Adapted from
// scripts/captures/runtime-server.ts (approval-roundtrip).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
  resolveServerConfig,
} from "@schlessera/brain-ui-server";
import { createRenderer } from "@schlessera/brain-render-puppeteer";
import { createFixtureApp } from "../../../packages/ui-server/tests/helpers/native-app-fixture.ts";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";
import { registerStaticRenderers } from "@schlessera/brain-ui-sdk/render";
import { diagramsStaticPack } from "@schlessera/brain-module-diagrams/render";

// A deployment's server build registers each bundled module's static pack, as
// its client build registers the client pack (docs/extending/content-renderers.md).
registerStaticRenderers(diagramsStaticPack);

const root = resolve(import.meta.dir, "../../.."),
  scratch = process.argv[2];
if (!scratch) throw new Error("usage: server.ts <scratch>");
await mkdir(scratch, { recursive: true });
const brain = resolve(scratch, "brain"),
  assets = resolve(scratch, "client");
await mkdir(assets, { recursive: true });
await createFixtureBrain(root, brain);
await writeFile(
  resolve(brain, "brain.config.ts"),
  'import {defineConfig} from "@schlessera/brain";\nexport default defineConfig({profile:{name:"Odysseus",cliTitle:"Odysseus’s notebook"},modules:{"@schlessera/brain-module-diagrams":{}}});\n',
);
// The vendored CLI entry the server's brain client runs, as the ui-server
// media-flow fixture writes it.
await mkdir(resolve(brain, "scripts"), { recursive: true });
await writeFile(
  resolve(brain, "scripts/brain-cli.ts"),
  `await import(${JSON.stringify(resolve(root, "packages/core/src/cli/brain.ts"))});\n`,
);
const built = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "client.ts")],
  target: "browser",
  outdir: assets,
  naming: "client.js",
});
if (!built.success) throw new Error(`client build failed: ${built.logs.join("; ")}`);
await writeFile(
  resolve(assets, "index.html"),
  `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>`,
);
await writeFile(resolve(assets, "kit.css"), await readFile(resolve(root, "packages/ui-kit/dist/styles.css")));
await writeFile(resolve(assets, "app.css"), await readFile(resolve(root, "packages/ui-react/dist/styles.css")));

// The shipped, checked worked example from the authoring skill.
const diagram = (
  await readFile(
    resolve(root, "packages/module-diagrams/skills/diagram/references/examples/er.diagram.yaml"),
    "utf8",
  )
).trim();
const mermaid = "flowchart LR\n  ogygia[Ogygia] -->|raft| scheria[Scheria]\n  scheria -->|Phaeacian ship| ithaca[Ithaca]";
// The same sources as standalone files, for the file viewer's dispatch.
await writeFile(resolve(brain, "notes/voyages.diagram.yaml"), diagram + "\n");
await writeFile(resolve(brain, "notes/route.mmd"), mermaid + "\n");
const replies: Record<string, string> = {
  diagram:
    "Here are the voyage records Odysseus keeps:\n\n```diagram\n" +
    diagram +
    "\n```\n\nEvery provision belongs to one voyage.",
  both:
    "The route home as a quick sketch:\n\n```mermaid\n" +
    mermaid +
    "\n```\n\nAnd the voyage records as an editorial figure:\n\n```diagram\n" +
    diagram +
    "\n```\n",
};
let sequence = 0;
const backend: AgentBackend = {
  id: "evidence-scripted",
  capabilities: {
    resume: false,
    permissions: false,
    thinking: false,
    attachments: false,
    askUser: false,
    costReporting: false,
    concurrentSessions: false,
    followUp: false,
  },
  listProfiles: () => [{ id: "evidence-scripted", label: "Local fixture · no model" }],
  listSessions: async () => [],
  getHistory: async () => [],
  async startTurn({ prompt, bridge, sessionId }) {
    const id = sessionId ?? `odysseus-evidence-${++sequence}`;
    bridge.emit({ type: "session_info", sessionId: id, isNew: !sessionId });
    const text = /mermaid/i.test(prompt) ? replies.both : replies.diagram;
    bridge.emit({ type: "text_delta", sessionId: id, text });
    bridge.emit({ type: "result", sessionId: id, outcome: "success", durationMs: 0, numTurns: 1, isError: false });
  },
};
const renderer = createRenderer({
  executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
  noSandbox: true,
});
const app = await createFixtureApp({
  config: resolveServerConfig({
    BRAIN_PATH: brain,
    DB_PATH: resolve(scratch, "ui.db"),
    AUTH_MODE: "none",
    HOST: "127.0.0.1",
    NODE_ENV: "test",
    BRAIN_UI_PRICING_DISCOVERY: "0",
    BRAIN_UI_MODEL_DISCOVERY: "0",
  }),
  staticRoot: assets,
  registry: createStaticBackendRegistry([backend], backend.id),
  observability: createRecordingObservability(),
  renderer,
  turnTimeoutMs: 20_000,
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.EVIDENCE_PORT ?? 0),
  websocket: app.websocket,
  fetch: (request, server) => app.fetch(request, server),
});
console.log(JSON.stringify({ origin: `http://127.0.0.1:${server.port}` }));
const close = async () => {
  server.stop(true);
  await renderer.shutdown();
  await app.close();
  process.exit(0);
};
process.on("SIGTERM", () => void close());
process.on("SIGINT", () => void close());
