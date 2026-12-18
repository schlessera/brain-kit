/**
 * #5701: the request log leaves out a successful, fast answer on a poll path
 * (/api/health, /api/vpn-check), and keeps a failing or slow one so outages and
 * stalls stay visible. Every other path is logged as before.
 *
 * The middleware runs over a controlled clock: each route advances it by the
 * duration the case needs, so "slow" is a measured duration, not a sleep.
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env.js";
import { POLL_SLOW_MS, requestLogMiddleware } from "../src/middleware/request-log.js";
import { createRecordingObservability } from "../src/observability/index.js";

function harness() {
  const observability = createRecordingObservability();
  let now = Date.UTC(2026, 6, 12, 9, 15, 2, 417);
  const app = new Hono<AppEnv>();
  app.use("*", requestLogMiddleware({ log: observability.logger("http"), now: () => now }));
  // Each route answers with the status and takes the duration the query asks for.
  app.all("*", (c) => {
    now += Number(c.req.query("ms") ?? 0);
    const status = Number(c.req.query("status") ?? 200);
    return c.body(null, status as 200);
  });
  const send = (path: string, status: number, ms = 0) =>
    app.fetch(new Request(`http://localhost${path}?status=${status}&ms=${ms}`));
  const records = () => observability.logs.find({ scope: "http", body: "request" });
  return { send, records, observability };
}

describe("request log — poll paths (#5701)", () => {
  for (const path of ["/api/vpn-check", "/api/health"]) {
    test(`a fast success on ${path} leaves no record`, async () => {
      const h = harness();
      for (const status of [200, 204, 304]) await h.send(path, status, POLL_SLOW_MS - 1);
      expect(h.observability.logs.count(), "POLL_SUCCESS_NOT_LOGGED").toBe(0);
    });

    test(`a failing answer on ${path} is logged at INFO`, async () => {
      const h = harness();
      for (const status of [401, 403, 500, 503]) await h.send(path, status, 3);
      expect(
        h.records().map((r) => [r.severity, r.attributes.path, r.attributes.status]),
        "POLL_FAILURE_LOGGED",
      ).toEqual([
        ["INFO", path, 401],
        ["INFO", path, 403],
        ["INFO", path, 500],
        ["INFO", path, 503],
      ]);
    });

    test(`a success on ${path} at or past the slow threshold is logged`, async () => {
      const h = harness();
      await h.send(path, 200, POLL_SLOW_MS);
      await h.send(path, 200, POLL_SLOW_MS + 4_000);
      expect(
        h.records().map((r) => [r.attributes.status, r.attributes["duration.ms"]]),
        "POLL_SLOW_SUCCESS_LOGGED",
      ).toEqual([
        [200, POLL_SLOW_MS],
        [200, POLL_SLOW_MS + 4_000],
      ]);
    });
  }

  test("the threshold is one second", () => {
    expect(POLL_SLOW_MS).toBe(1000);
  });
});

describe("request log — every other path", () => {
  test("is logged as before: same attributes, path only, never the query string", async () => {
    const h = harness();
    await h.send("/api/status", 200, 2);
    await h.send("/api/vpn-check/extra", 200, 0);
    await h.send("/", 304, 0);

    const records = h.records();
    expect(records.map((r) => r.severity)).toEqual(["INFO", "INFO", "INFO"]);
    expect(records.map((r) => r.attributes)).toEqual([
      { method: "GET", path: "/api/status", status: 200, "duration.ms": 2 },
      { method: "GET", path: "/api/vpn-check/extra", status: 200, "duration.ms": 0 },
      { method: "GET", path: "/", status: 304, "duration.ms": 0 },
    ]);
    // The harness passes status and duration in the query string; none of it is recorded.
    expect(JSON.stringify(records)).not.toContain("?");
    expect(JSON.stringify(records)).not.toContain("ms=");
  });

  test("a share bearer path is redacted", async () => {
    const h = harness();
    await h.send("/s/odysseus-bearer-token", 200);
    expect(h.records()[0]?.attributes.path).toBe("/s/[redacted]");
  });

  test("a resolved principal is attached", async () => {
    const observability = createRecordingObservability();
    const app = new Hono<AppEnv>();
    app.use("*", requestLogMiddleware({ log: observability.logger("http") }));
    app.use("*", async (c, next) => {
      c.set("principal", { id: "penelope-id", label: "Penelope" } as never);
      await next();
    });
    app.get("*", (c) => c.body(null, 200));
    await app.fetch(new Request("http://localhost/api/status"));
    // A poll that fails still names who polled.
    await app.fetch(new Request("http://localhost/api/vpn-check", { method: "POST" }));

    expect(
      observability.logs
        .find({ scope: "http" })
        .map((r) => [
          r.attributes.path,
          r.attributes.status,
          r.attributes["auth.principal.id"],
          r.attributes["auth.principal.label"],
        ]),
    ).toEqual([
      ["/api/status", 200, "penelope-id", "Penelope"],
      ["/api/vpn-check", 404, "penelope-id", "Penelope"],
    ]);
  });
});
