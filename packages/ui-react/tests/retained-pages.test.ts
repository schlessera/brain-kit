import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../ui-server/src/app-env.js";
import { createStaticBackendRegistry } from "../../ui-server/src/agent/backend.js";
import { createUiDb } from "../../ui-server/src/db/client.js";
import { createSessionRoutes } from "../../ui-server/src/routes/sessions.js";
import { makeFakeBackend } from "../../ui-server/tests/helpers/fake-backend.js";
import { createBrainApi } from "../src/lib/api-client.js";
import { createSessionListStore } from "../src/stores/session-list-state.js";

test("one native scan for the whole catalog, with identical rows and warnings on older hosts", async () => {
  const db = createUiDb(":memory:");
  try {
    const backend = makeFakeBackend({ id: "ithaca" });
    const unavailable = makeFakeBackend({ id: "pylos" });
    unavailable.listSessions = async () => {
      throw new Error("offline");
    };
    let scans = 0;
    backend.listSessions = async () => {
      scans++;
      return Array.from({ length: 100 }, (_, i) => ({
        id: "ship-" + i,
        title: "Voyage " + i,
        createdAt: 0,
        lastActiveAt: i,
        totalCostUsd: 0,
        numTurns: 1,
      }));
    };
    const registry = createStaticBackendRegistry([backend, unavailable]);
    let discoveries = 0,
      barriers = 0;
    const routes = createSessionRoutes({
      registry: {
        ...registry,
        async getBackends() {
          discoveries++;
          return registry.getBackends();
        },
      },
      db,
      settled: async () => {
        barriers++;
      },
    });
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("principal", {
        id: "odysseus",
        kind: "owner",
        authMethod: "password",
        label: "Odysseus",
        credentialId: null,
        createdBy: null,
        createdAt: 0,
        expiresAt: Date.now() + 10000,
        lastSeenAt: null,
        revokedAt: null,
      });
      await next();
    });
    app.route("/", routes);
    async function catalog(legacy: boolean) {
      discoveries = scans = barriers = 0;
      const sizes: number[] = [];
      const api = createBrainApi(
        () => "",
        async (url) => {
          const target = new URL(url, "http://localhost");
          if (legacy) target.searchParams.delete("retainedOnly");
          const response = await app.request(target.href);
          const body = await response.text();
          sizes.push(body.length);
          return new Response(body, { status: response.status });
        },
      );
      const store = createSessionListStore({ api });
      await store.getState().refresh();
      const { sessions, warning } = store.getState();
      return { sessions: JSON.stringify(sessions), warning, scans, discoveries, barriers, sizes };
    }
    const add = db.prepare(
      "INSERT INTO dialogue_owners(id,principal_id,coverage,created_at) VALUES(?,'odysseus','complete',?)",
    );
    for (let i = 0; i < 403; i++) add.run("sea-" + i, i);
    const legacy = await catalog(true);
    const current = await catalog(false);
    expect(legacy.scans).toBe(3);
    expect(current.scans).toBe(1);
    expect(current.discoveries).toBe(1);
    expect(current.barriers).toBe(3);
    expect(current.sessions).toBe(legacy.sessions);
    expect(JSON.parse(current.sessions)).toHaveLength(503);
    expect(current.warning).toBe(legacy.warning);
    expect(current.warning).toContain("unavailable");
    expect(current.sizes[0]).toBe(legacy.sizes[0]);
    expect(current.sizes[1]!).toBeLessThan(legacy.sizes[1]!);
    db.run("DELETE FROM dialogue_owners WHERE created_at>=200");
    expect(await catalog(false)).toEqual(await catalog(true));
  } finally {
    db.close();
  }
});
