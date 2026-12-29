import { afterAll, describe, expect, test } from "bun:test";
import { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globalAgent } from "node:http";
import { CLI_LOG, type HttpContractApp } from "./helpers/http-contract-app";
import {
  closeHttpMountFixture,
  createHttpMountPool,
  httpMountAgentKey,
} from "./helpers/http-mount-pool";
import { observeMountTimers } from "./helpers/http-mount-timers";
import { mountLifetimes } from "./helpers/http-mount-lifetimes";
import { documentedRoutes, httpCoverageMatrix } from "./helpers/http-spec";
import { seedServingDb } from "./helpers/serving-seed.js";

import {
  checks,
  checkHandler,
  checkShared,
  freshOperations,
  makePool,
  prepare,
  sharedOperations,
} from "./helpers/http-supported-mounts";

test("every supported method/path has a named real handler check", () => {
  const freshFiles = readdirSync(import.meta.dir).filter((file) =>
    /^http-supported-mounts-.*\.test\.ts$/.test(file),
  );
  expect(
    [...sharedOperations, ...freshFiles.flatMap(freshOperations)].sort(),
    "each supported operation is registered exactly once across the mount files",
  ).toEqual(Object.keys(checks).sort());
  expect(Object.keys(checks).length).toBeGreaterThan(0);
  expect(Object.keys(mountLifetimes).sort()).toEqual(Object.keys(checks).sort());
  for (const lifetime of Object.values(mountLifetimes))
    expect(lifetime.effects.length).toBeGreaterThan(0);
  expect([...Object.keys(checks), "GET /ws"].sort()).toEqual(
    documentedRoutes
      .filter((r) => r.classification === "S")
      .map((r) => `${r.method} ${r.path}`)
      .sort(),
  );
});

// Finish this group before creating any incompatible app: native fixture
// startup observers are process-scoped, and each pool owns its whole lifetime.
describe("immutable mount readers", () => {
  const pool = makePool();
  afterAll(() => pool.close());
  for (const operation of sharedOperations) {
    test(`mounted supported handler: ${operation}`, () =>
      pool.run((t) => checkShared(operation, t)));
  }
});

// These controls execute the same response oracles, never a sampled substitute.
test("shared mount readers keep their responses in repeated and permuted order", async () => {
  const pool = makePool();
  try {
    for (const order of [
      sharedOperations,
      [...sharedOperations].reverse(),
      [...sharedOperations.slice(5), ...sharedOperations.slice(0, 5)],
    ]) {
      for (const operation of order) await pool.run((t) => checkShared(operation, t));
    }
  } finally {
    await pool.close();
  }
});

test("a dirty failed mount discards its resources before the next independent case", async () => {
  const timers = observeMountTimers();
  let failedStartup: HttpContractApp | undefined;
  let attempts = 0;
  const pool = createHttpMountPool(
    async () =>
      (
        await prepare("", (t) => {
          timers.own(t);
          if (attempts++ === 0) {
            failedStartup = t;
            throw new Error("injected seed failure");
          }
        })
      ).t,
  );
  let dirty: HttpContractApp | undefined;
  try {
    await expect(pool.run((t) => checkShared("GET /api/health", t))).rejects.toThrow(
      "injected seed failure",
    );
    expect(failedStartup).toBeDefined();
    expect(existsSync(failedStartup!.root)).toBe(false);
    expect(existsSync(failedStartup!.app.config.nativeBrain!.socketPath)).toBe(false);
    expect(() => failedStartup!.app.db.query("SELECT 1").get()).toThrow();
    timers.expectEmpty("failed-startup-disposed");
    await expect(
      pool.run(async (t) => {
        dirty = t;
        expect(timers.pending.size).toBeGreaterThan(0);
        seedServingDb(t.app.db, (seeding) =>
          seeding.exec("UPDATE principals SET revoked_at = 1; DELETE FROM passkey_credentials"),
        );
        writeFileSync(join(t.brainPath, "notes/arrival.md"), "dirty case");
        writeFileSync(join(t.brainPath, CLI_LOG), '["wrong-command"]\n');
        writeFileSync(join(t.app.config.voice.cacheDir, "keyterms.json"), "dirty cache");
        throw new Error("injected mount failure");
      }),
    ).rejects.toThrow("injected mount failure");
    timers.expectEmpty("dirty-case-disposed");
    const agentKey = httpMountAgentKey(dirty!);
    expect(globalAgent.sockets[agentKey] ?? []).toHaveLength(0);
    expect(globalAgent.freeSockets[agentKey] ?? []).toHaveLength(0);
    expect(globalAgent.requests[agentKey] ?? []).toHaveLength(0);
    expect(dirty).toBeDefined();
    expect(existsSync(dirty!.root)).toBe(false);
    expect(existsSync(dirty!.app.config.nativeBrain!.socketPath)).toBe(false);
    expect(dirty!.app.wsHost.turnTasks.size).toBe(0);
    expect(() => dirty!.app.db.query("SELECT 1").get()).toThrow();
    for (const operation of sharedOperations)
      await pool.run(async (t) => {
        expect(t.root).not.toBe(dirty!.root);
        await checkShared(operation, t);
      });
    await pool.close();
    timers.expectEmpty("rebuilt-pool-closed");
    // A separate fresh app must also retain its native startup observer after
    // the failed and rebuilt shared environments have completely shut down.
    const fresh = await prepare("GET /api/auth/principals", (t) => {
      timers.own(t);
    });
    try {
      // The journal's startup maintenance pass commits an observation and hands
      // its previous checkpoint to a background release (#2872), whose native
      // request can still hold a socket while the six below connect (#3550).
      // Join the pass and that release before counting this case's sockets.
      const journal = fresh.t.app.wsHost.journal;
      expect(journal).toBeDefined();
      await journal!.ready;
      await journal!.maintain();
      await journal!.releasesSettled();
      const native = createNativeBrainManagerClient(fresh.t.app.config.nativeBrain!);
      await Promise.all(Array.from({ length: 6 }, () => native.ready()));
      const freshKey = httpMountAgentKey(fresh.t);
      const sockets = [
        ...(globalAgent.sockets[freshKey] ?? []),
        ...(globalAgent.freeSockets[freshKey] ?? []),
      ];
      expect(sockets).toHaveLength(6);
      // Re-arm the existing idle deadlines. The observer includes keepalive
      // timers too, so replacing six deadlines keeps the live count stable.
      // Native shutdown must cancel all six before the final zero check.
      const beforeSocketTimers = timers.pending;
      for (const socket of sockets) {
        expect(socket.timeout).toBeGreaterThan(0);
        socket.setTimeout(socket.timeout!);
      }
      const afterSocketTimers = timers.pending;
      expect(afterSocketTimers.size).toBe(beforeSocketTimers.size);
      expect(
        [...beforeSocketTimers].filter((handle) => !afterSocketTimers.has(handle)),
      ).toHaveLength(6);
      expect(
        [...afterSocketTimers].filter((handle) => !beforeSocketTimers.has(handle)),
      ).toHaveLength(6);
      await checkHandler(
        "GET /api/auth/principals",
        checks["GET /api/auth/principals"]!,
        fresh.t,
        fresh.cookie,
      );
    } finally {
      await closeHttpMountFixture(fresh.t);
    }
    timers.expectEmpty("fresh-native-sockets-closed");
  } finally {
    try {
      await pool.close();
    } finally {
      timers.restore();
    }
  }
});

test("mount pool preserves the original failure when disposal also fails", async () => {
  const original = new Error("handler assertion"),
    cleanup = new Error("disposal failed");
  const fixture = {
    app: { config: { nativeBrain: { socketPath: "/tmp/odysseus-unopened.sock" } } },
    async close() {
      throw cleanup;
    },
  } as unknown as HttpContractApp;
  const pool = createHttpMountPool(async () => fixture);
  try {
    await pool.run(async () => {
      throw original;
    });
    throw new Error("Expected the mount case to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([original, cleanup]);
  } finally {
    await pool.close();
  }
});

test("coverage matrix names every supported operation and its real mounting receipt", () => {
  const rows = [
    ...httpCoverageMatrix.matchAll(/^\| `(GET|POST|PUT|DELETE) ([^`]+)` \| ([^|]+) \|/gm),
  ];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.map((r) => `${r[1]} ${r[2]}`).sort()).toEqual(
    documentedRoutes
      .filter((r) => r.classification === "S")
      .map((r) => `${r.method} ${r.path}`)
      .sort(),
  );
  for (const row of rows) {
    expect(row[3]!.trim()).toBe(
      row[2] === "/ws"
        ? "Real upgrade and server_hello"
        : `\`mounted supported handler: ${row[1]} ${row[2]}\``,
    );
  }
});
