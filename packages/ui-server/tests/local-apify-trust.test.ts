/**
 * The host's Apify account does nothing before trust (#3136): the Apify routes
 * of a real local server whose repository turns Apify on, with every request
 * to Apify answered and counted here. A trusted local server and a hosted one
 * are the controls. Keyless and offline; the token and account are made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStaticBackendRegistry } from "../src/agent/backend";
import { createApp, type CreateAppOptions } from "../src/app";
import { makeFakeBackend } from "./helpers/fake-backend";
import { createFixtureApp } from "./helpers/native-app-fixture";
import { testServerConfig } from "./helpers/test-config";

const TOKEN = "apify_api_ODYSSEUS_SENTINEL_local_trust";
const APIFY = "https://api.apify.com";
const POLICY = `---
schema_version: 1
apify:
  enabled: true
---
Odysseus decides what leaves Ithaca.
`;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Answers Apify's account request in this process and counts it; anything else keeps the network guard. */
function fakeApify(): string[] {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
  const guarded = globalThis.fetch;
  const seen: string[] = [];
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== APIFY) return guarded(input, init);
    seen.push(url.pathname);
    return Response.json({ data: { id: "IthacaHousehold01", username: "penelope" } });
  }) as typeof fetch;
  Object.defineProperty(globalThis, "fetch", { ...descriptor, value: fake });
  cleanups.push(() => Object.defineProperty(globalThis, "fetch", descriptor));
  return seen;
}

async function serve(kind: "untrusted" | "trusted" | "hosted") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-apify-trust-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repository = (name: string) => {
    const path = join(root, name);
    mkdirSync(join(path, "context/policies"), { recursive: true });
    writeFileSync(join(path, "context/policies/governance.md"), POLICY);
    return path;
  };
  const brain = repository("ithaca");
  mkdirSync(join(root, "state"));

  const before = process.env.APIFY_TOKEN;
  process.env.APIFY_TOKEN = TOKEN;
  cleanups.push(() => {
    if (before === undefined) delete process.env.APIFY_TOKEN;
    else process.env.APIFY_TOKEN = before;
  });
  const seen = fakeApify();
  const backend = makeFakeBackend({ id: "claude" });
  const options: CreateAppOptions = {
    config: testServerConfig(
      { brain, db: join(root, "state/ui.db") },
      kind === "hosted"
        ? {}
        : {
            BRAIN_UI_MODE: "local",
            ...(kind === "trusted" ? { BRAIN_UI_LOCAL_TRUST: brain } : {}),
          },
    ),
    registry: createStaticBackendRegistry([backend], backend.id),
  };
  const app = await (kind === "hosted" ? createFixtureApp(options) : createApp(options));
  cleanups.push(() => app.close());
  return {
    seen,
    get: (path: string) => app.fetch(new Request(`http://localhost${path}`)),
    revoke: () =>
      app.fetch(
        new Request("http://localhost/api/apify/actors/revoke", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost",
            host: "localhost",
          },
          body: JSON.stringify({ actor_id: "HarborNotices01" }),
        }),
      ),
    /** Another repository takes the brain's place, with the same policy. */
    replace() {
      const other = repository("impostor");
      renameSync(brain, `${brain}-moved`);
      renameSync(other, brain);
    },
  };
}
type Server = Awaited<ReturnType<typeof serve>>;
const ROUTES = [
  ["the settings read", (server) => server.get("/api/apify")],
  ["Check again", (server) => server.get("/api/apify?refresh=1")],
  // Which account's approval it is, only Apify can say.
  ["revoking a remembered approval", (server) => server.revoke()],
] satisfies [string, (server: Server) => Response | Promise<Response>][];

const refused = async (response: Response, reason: string) =>
  expect([response.status, await response.json()], "APIFY_REFUSED").toEqual([
    503,
    {
      error: "capability_unavailable",
      capabilityId: "repository_code",
      reason,
      message: expect.any(String),
      remedy: "restart_with_trust",
    },
  ]);

describe.each(ROUTES)("%s", (_name, ask) => {
  test("sends Apify nothing before the repository is trusted, and says why", async () => {
    const server = await serve("untrusted");
    const response = await ask(server);
    expect(server.seen, "NOTHING_SENT_BEFORE_TRUST").toEqual([]);
    await refused(response, "pre_trust");
  });

  test("sends nothing once another directory took the trusted one's place", async () => {
    const server = await serve("trusted");
    server.replace();
    const response = await ask(server);
    expect(server.seen, "NOTHING_SENT_AFTER_THE_CHANGE").toEqual([]);
    await refused(response, "identity_changed");
  });

  test.each([["trusted"], ["hosted"]] as const)("a %s server asks Apify", async (kind) => {
    const server = await serve(kind);
    expect((await ask(server)).status).toBe(200);
    expect(server.seen, "THE_POLICY_IS_IN_FORCE").toContain("/v2/users/me");
  });
});
