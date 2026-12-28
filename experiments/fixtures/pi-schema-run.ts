/** Offline Pi schema fixture. Install fictional transport before loading the server. */
import "../../scripts/measure/pi-schema-offline-preload.ts";
import { join, resolve } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  PI_SCHEMA_PROMPT,
  PI_SCHEMA_MODEL,
  measurementForm,
  stagePiFixtureRuntime,
  measurementPromptReceipt,
} from "../../scripts/measure/pi-schema-measurement.ts";
import { assertPiSchemaAcceptance } from "../../scripts/measure/pi-schema-capture.ts";

const scratch = process.argv[2];
if (!scratch || process.env.BRAIN_MEASURE_CODEX_MODEL !== PI_SCHEMA_MODEL)
  throw new Error("Missing Pi schema fixture directory or model.");
const path = resolve(scratch, "brain");
const form = measurementForm(process.env.BRAIN_MEASURE_PI_SCHEMA_FORM);
const { createFixtureApp } = await import(
  "../../packages/ui-server/tests/helpers/native-app-fixture.ts"
);
const { resolveServerConfig } = await import("../../packages/ui-server/src/config/env.ts");
const { runOnce, assertMeasurableBrainPath } =
  await import("../../scripts/measure/measure-show-block-server.ts");
assertMeasurableBrainPath(path);
stagePiFixtureRuntime(path);
const index = Bun.spawn([resolve(path, "node_modules/.bin/brain"), "index", "--force", "--json"], {
  cwd: path,
  env: process.env,
  stdout: "pipe",
  stderr: "pipe",
});
const [indexOutput, indexError, indexExit] = await Promise.all([
  new Response(index.stdout).text(),
  new Response(index.stderr).text(),
  index.exited,
]);
await Bun.write(
  resolve(process.env.BRAIN_MEASURE_PI_RECEIPTS!, "fixture-index.json"),
  JSON.stringify({ exit: indexExit, stdout: indexOutput, stderr: indexError }, null, 2),
);
if (indexExit !== 0) throw new Error("Fixture's actual keyless CLI index failed.");
const stateRoot = mkdtempSync(join(tmpdir(), "odysseus-pi-schema-state-"));
const dbPath = join(stateRoot, "brain-ui.db");
let app: Awaited<ReturnType<typeof createFixtureApp>> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
try {
  const config = resolveServerConfig({
    AUTH_MODE: "none",
    HOST: "127.0.0.1",
    BRAIN_PATH: path,
    DB_PATH: dbPath,
    AGENT_BACKEND: "pi",
    BRAIN_UI_PI_PROFILES: JSON.stringify([
      { id: "measure", label: `Codex schema ${form}`, vendor: "openai-codex", model: PI_SCHEMA_MODEL },
    ]),
    BRAIN_UI_MODEL_DISCOVERY: "0",
    BRAIN_UI_PRICING_DISCOVERY: "0",
    BRAIN_UI_COASTLINE: "0",
    BRAIN_UI_TURN_TIMEOUT_MS: "180000",
  });
  app = await createFixtureApp({ config, dbPath });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
    websocket: app.websocket,
  });
  const record = await runOnce(
    `ws://127.0.0.1:${server.port}/ws`,
    "measure",
    path,
    "show_block",
    0,
    0,
    PI_SCHEMA_PROMPT,
  );
  // The worker flushes its receipts after the last upstream stream drains.
  const receiptsPath = resolve(process.env.BRAIN_MEASURE_PI_RECEIPTS!, "physical-requests.json");
  const physicalReceipts = existsSync(receiptsPath)
    ? JSON.parse(readFileSync(receiptsPath, "utf8"))
    : [];
  const evidence = {
    hostPrompt: measurementPromptReceipt(),
    billing: {
      route: "fictional offline response",
      additionalBilledUsd: null,
      invoiceKnown: false,
    },
    record,
  };
  await Bun.write(join(scratch, "result.json"), JSON.stringify(evidence, null, 2));
  assertPiSchemaAcceptance(record, physicalReceipts, form);
} finally {
  server?.stop(true);
  try {
    await app?.close();
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
}
