/**
 * The host secret store's owner routes through the real app (#5703): only the
 * human owner creates, replaces, lists or deletes a secret; the listing holds
 * names, destinations and timestamps, never a value; and a value written
 * through the API is in no file under the brain or the server's state (the
 * UI database and its WAL, Activity, the turn journal) nor in the server log.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createFixtureApp } from "./helpers/native-app-fixture.js";
import { testServerConfig } from "./helpers/test-config";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createRecordingObservability } from "../src/observability/index";
import { makeFakeBackend } from "./helpers/fake-backend";

const ROOT = resolve(import.meta.dir, "../../..");
const PASSWORD = "Ithaca is the harbour, not the voyage";
const KEY = "odysseus-secrets-key-0123456789abcdefghij";
const SENTINEL = "odysseus-sentinel-routes-8e4a17c3";
const ORIGIN = "https://api.ithaca.invalid";
const SITE = "http://localhost";
const names = ["BRAIN_UI_SECRETS_HOME", "BRAIN_UI_SECRETS_KEY"] as const;
const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));

let root: string;
let home: string;
let app: Awaited<ReturnType<typeof createFixtureApp>>;
const observability = createRecordingObservability();
let owner = "";
let agent = "";

beforeAll(async () => {
  // Under the repository's own tmp directory, outside every temp area.
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-secret-routes-")));
  const brain = join(root, "brain"),
    state = join(root, "state");
  home = join(root, "secrets-home");
  mkdirSync(brain);
  mkdirSync(state);
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  process.env.BRAIN_UI_SECRETS_HOME = home;
  process.env.BRAIN_UI_SECRETS_KEY = KEY;
  const backend = makeFakeBackend({ id: "fake" });
  app = await createFixtureApp({
    config: testServerConfig(
      { brain, db: join(state, "ui.sqlite") },
      {
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: await Bun.password.hash(PASSWORD),
        COOKIE_SECRET: "odysseus-cookie-secret-0123456789abcdef",
      },
    ),
    observability,
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  const login = await app.fetch(
    new Request(`${SITE}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
  expect(login.status).toBe(200);
  owner = login.headers.get("set-cookie")!.split(";")[0]!;
  const minted = await app.fetch(
    new Request(`${SITE}/api/auth/principals`, {
      method: "POST",
      headers: { cookie: owner, "content-type": "application/json" },
      body: JSON.stringify({ label: "Eurylochus' delegate" }),
    }),
  );
  expect(minted.status).toBe(200);
  agent = `brain_ui_session=${encodeURIComponent(((await minted.json()) as { cookie: string }).cookie)}`;
});

afterAll(async () => {
  await app?.close();
  for (const name of names)
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  rmSync(root, { recursive: true, force: true });
});

const call = (
  method: string,
  path: string,
  cookie: string,
  body?: unknown,
  headers: Record<string, string> = { origin: SITE },
) =>
  app.fetch(
    new Request(`${SITE}/api${path}`, {
      method,
      headers: {
        cookie,
        host: "localhost",
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** Every file under `dir` whose raw bytes hold `text`. */
function filesHolding(dir: string, text: string): string[] {
  const found: string[] = [];
  const needle = Buffer.from(text);
  const walk = (path: string) => {
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
      return;
    }
    if (info.isFile() && readFileSync(path).includes(needle)) found.push(path);
  };
  walk(dir);
  return found;
}

describe("host secret routes", () => {
  test("only the human owner writes, lists and deletes a secret; a delegated agent is refused", async () => {
    const refused = await call("PUT", "/secrets/ITHACA_HARBOUR", agent, {
      value: SENTINEL,
      origins: [ORIGIN],
      placement: "bearer",
    });
    expect(refused.status, "AGENT_CANNOT_CREATE_SECRET").toBe(403);
    expect((await call("GET", "/secrets", agent)).status, "AGENT_CANNOT_LIST_SECRETS").toBe(403);
    expect((await call("GET", "/secrets", owner)).status).toBe(200);
    expect(
      ((await (await call("GET", "/secrets", owner)).json()) as { secrets: unknown[] }).secrets,
    ).toEqual([]);

    const crossOrigin = await call(
      "PUT",
      "/secrets/ITHACA_HARBOUR",
      owner,
      { value: SENTINEL, origins: [ORIGIN], placement: "bearer" },
      { origin: "https://troy.invalid" },
    );
    expect(crossOrigin.status, "CROSS_ORIGIN_WRITE_REFUSED").toBe(403);

    const created = await call("PUT", "/secrets/ITHACA_HARBOUR", owner, {
      value: SENTINEL,
      origins: [ORIGIN],
      placement: "bearer",
    });
    expect(created.status).toBe(201);
    const createdBody = await created.text();
    expect(createdBody, "CREATE_RESPONSE_HOLDS_NO_VALUE").not.toContain(SENTINEL);

    const listing = await call("GET", "/secrets", owner);
    const listed = (await listing.json()) as {
      status: unknown;
      secrets: Array<Record<string, unknown>>;
    };
    expect(listed.status).toEqual({ available: true });
    expect(listed.secrets).toHaveLength(1);
    expect(Object.keys(listed.secrets[0]!).sort(), "LISTING_FIELDS").toEqual([
      "createdAt",
      "name",
      "origins",
      "placement",
      "updatedAt",
    ]);
    expect(listed.secrets[0]).toEqual(
      expect.objectContaining({ name: "ITHACA_HARBOUR", origins: [ORIGIN], placement: "bearer" }),
    );
    expect(JSON.stringify(listed), "LISTING_HOLDS_NO_VALUE").not.toContain(SENTINEL);

    const widened = await call("PUT", "/secrets/ITHACA_HARBOUR", owner, {
      origins: [ORIGIN, "https://troy.invalid"],
      placement: "bearer",
    });
    expect(widened.status, "ROUTE_WIDENING_NEEDS_VALUE").toBe(409);
    const lineBreak = await call("PUT", "/secrets/PENELOPE_LOOM", owner, {
      value: `${SENTINEL}\r\nx-injected: 1`,
      origins: [ORIGIN],
      placement: "bearer",
    });
    expect(lineBreak.status).toBe(400);
    expect(((await lineBreak.json()) as { reason: string }).reason).toBe("value_line_break");

    expect(
      (await call("DELETE", "/secrets/ITHACA_HARBOUR", agent)).status,
      "AGENT_CANNOT_DELETE",
    ).toBe(403);
    expect(
      ((await (await call("GET", "/secrets", owner)).json()) as { secrets: unknown[] }).secrets,
    ).toHaveLength(1);
  });

  test("a secret value written through the API is in no brain file, server state, Activity, journal or log", async () => {
    const stored = await call("PUT", "/secrets/ARGO_MANIFEST", owner, {
      value: `${SENTINEL}-manifest`,
      origins: [ORIGIN],
      placement: "x-api-key",
    });
    expect(stored.status).toBe(201);
    // Control: the store took it, so the scan below could have found it.
    const listing = (await (await call("GET", "/secrets", owner)).json()) as {
      secrets: Array<{ name: string }>;
    };
    expect(listing.secrets.map((entry) => entry.name)).toContain("ARGO_MANIFEST");
    // The brain, the UI database with its WAL and SHM, Activity and the journal under the state directory, and the
    // sealed store itself.
    expect(filesHolding(root, SENTINEL), "SENTINEL_IN_NO_FILE").toEqual([]);
    const logs = JSON.stringify(observability.logs.find({}));
    expect(logs.length, "LOG_SCAN_CONTROL").toBeGreaterThan(0);
    expect(logs, "SENTINEL_IN_NO_LOG").not.toContain(SENTINEL);
    expect((await call("DELETE", "/secrets/ARGO_MANIFEST", owner)).status).toBe(204);
  });
});

test("under proxy auth a proxy user is refused every host secret route", async () => {
  const proxyRoot = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-secret-routes-proxy-")));
  const backend = makeFakeBackend({ id: "fake" });
  mkdirSync(join(proxyRoot, "brain"));
  mkdirSync(join(proxyRoot, "state"));
  const proxied = await createFixtureApp({
    config: testServerConfig(
      { brain: join(proxyRoot, "brain"), db: join(proxyRoot, "state", "ui.sqlite") },
      { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-forwarded-user" },
    ),
    observability: createRecordingObservability(),
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  try {
    const as = (method: string, path: string, body?: unknown) =>
      proxied.fetch(
        new Request(`${SITE}/api${path}`, {
          method,
          headers: {
            "x-forwarded-user": "penelope@ithaca.invalid",
            host: "localhost",
            origin: SITE,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    expect((await as("GET", "/secrets")).status, "PROXY_USER_CANNOT_LIST").toBe(403);
    expect(
      (
        await as("PUT", "/secrets/ITHACA_HARBOUR", {
          value: SENTINEL,
          origins: [ORIGIN],
          placement: "bearer",
        })
      ).status,
      "PROXY_USER_CANNOT_STORE",
    ).toBe(403);
    expect((await as("DELETE", "/secrets/ITHACA_HARBOUR")).status, "PROXY_USER_CANNOT_DELETE").toBe(
      403,
    );
  } finally {
    await proxied.close();
    rmSync(proxyRoot, { recursive: true, force: true });
  }
});
