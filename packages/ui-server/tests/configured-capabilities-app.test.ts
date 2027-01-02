/**
 * #6503: `createApp` reads what the deployment configured from the server's
 * own settings and hands it to the WebSocket host, which names it on every
 * interactive turn. Without that wiring every new chat would list the four
 * original per-deployment capabilities again.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { resolveComputeConfig } from "../src/config/env.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createFixtureApp as createApp } from "./helpers/native-app-fixture.js";
import { testServerConfig } from "./helpers/test-config.js";

const KEYS = ["APIFY_TOKEN", "BRAIN_UI_GITHUB_TOOLS_TOKEN", "BRAIN_UI_GOOGLE_HOME"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const roots: string[] = [];
const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const key of KEYS)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
});

async function app(
  env: Partial<Record<(typeof KEYS)[number], string>>,
  computeKeys?: string,
  inferenceOrigins?: string[],
) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-capabilities-app-"));
  roots.push(root);
  const brain = join(root, "brain");
  await createFixtureBrain(resolve(import.meta.dir, "../../.."), brain, {
    linkDependencies: false,
  });
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, env);
  const db = join(root, "ui.db");
  const backend = makeFakeBackend({ id: "claude", async startTurn() {} });
  const created = await createApp({
    config: {
      ...testServerConfig({ brain, db }),
      ...(computeKeys
        ? { compute: resolveComputeConfig({ BRAIN_UI_COMPUTE_KEYS: computeKeys }, db) }
        : {}),
      ...(inferenceOrigins ? { schedules: { inferenceOrigins } } : {}),
    },
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  closers.push(() => created.close());
  return created;
}

test("a deployment with nothing configured names no capability", async () => {
  const created = await app({});
  expect(created.wsHost.configuredCapabilities, "APP_CONFIGURED_NONE").toEqual([]);
});

test("the server's own settings decide which capabilities it names", async () => {
  const created = await app(
    { APIFY_TOKEN: "odysseus-apify", BRAIN_UI_GITHUB_TOOLS_TOKEN: "odysseus-github" },
    "boat",
    ["https://inference.example"],
  );
  expect(created.wsHost.configuredCapabilities, "APP_CONFIGURED_FROM_SETTINGS").toEqual([
    "compute",
    "apify",
    "github",
    "schedules",
  ]);
});
