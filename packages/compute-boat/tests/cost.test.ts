/**
 * Cost is Boat's own usage report at list price, taken from the answer.
 * Unknown is `null`, never zero, and no rate is written into the adapter.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { fakeBoat } from "./helpers/fake-boat";
import { contextFor, instantProvider, KEY, scriptedBoat } from "./helpers/context";

async function run(secondsPerDollar: number) {
  let t = Date.parse("2026-07-12T09:00:00Z");
  const fake = fakeBoat({ apiKey: KEY, readyAfterGets: 0, secondsPerDollar, now: () => t });
  const { provider, now } = instantProvider(t);
  const allocated = await provider.allocate(
    { key: "job-circe", leaseSeconds: 3600, retain: true },
    contextFor(fake, { now }),
  );
  if (allocated.kind !== "ok") throw new Error(allocated.kind);
  t += 1000 * 1000;
  return { fake, provider, now, sandbox: allocated.sandbox, advance: (ms: number) => (t += ms) };
}

describe("cost", () => {
  test("usd is the dollars Boat reports, partial while it runs and complete once stopped", async () => {
    const { fake, provider, now, sandbox } = await run(100_000);
    expect(await provider.usage!(sandbox, contextFor(fake, { now }))).toEqual({
      usd: 0.01,
      seconds: 1000,
      coverage: "partial",
    });
    await provider.release(sandbox, "retain", contextFor(fake, { now }));
    expect(await provider.usage!(sandbox, contextFor(fake, { now }))).toEqual({
      usd: 0.01,
      seconds: 1000,
      coverage: "complete",
    });
  });

  test("a different list price changes the figure: nothing is computed from a built-in rate", async () => {
    const { fake, provider, now, sandbox } = await run(50_000);
    expect((await provider.usage!(sandbox, contextFor(fake, { now }))).usd).toBe(0.02);
  });

  test("a deleted sandbox reports the reading taken before deletion as partial", async () => {
    const { fake, provider, now, sandbox } = await run(100_000);
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "released",
    );
    expect(await provider.usage!(sandbox, contextFor(fake, { now }))).toEqual({
      usd: 0.01,
      seconds: 1000,
      coverage: "partial",
    });
  });

  test("no report is null with unknown coverage, never zero", async () => {
    const { fake, provider, now, sandbox } = await run(100_000);
    fake.failNext("usage", { status: 500, code: "http_500" }, 3);
    expect(await provider.usage!(sandbox, contextFor(fake, { now }))).toEqual({
      usd: null,
      seconds: null,
      coverage: "unknown",
    });
    fake.failNext("usage", { status: 404, code: "not_found" });
    expect(await provider.usage!({ id: "bx_unknown2" }, contextFor(fake, { now }))).toEqual({
      usd: null,
      seconds: null,
      coverage: "unknown",
    });
  });

  test("the adapter source carries no price or rate", () => {
    const src = resolve(import.meta.dir, "..", "src");
    const text = readdirSync(src)
      .map((f) => readFileSync(join(src, f), "utf8"))
      .join("\n");
    expect(
      text.match(
        /secondsPerDollar|vmHourDollars|overagePrices|\$\s?\d+(\.\d+)?\s*\/\s*(h|hour|month)/g,
      ),
    ).toBeNull();
  });
});

describe("usage replies", () => {
  const sandbox = { id: "ithaca" };
  test("zero is a price, invalid amounts keep known seconds and only an explicit stop completes usage", async () => {
    for (const [fields, usd, seconds, coverage] of [
      [{ dollars: 0, seconds: 0, running: false }, 0, 0, "complete"],
      [{ dollars: 0.75, seconds: 12.5, running: true }, 0.75, 12.5, "partial"],
      [{ dollars: 1, seconds: "12" }, 1, null, "partial"],
      [{ dollars: 1, running: 0 }, 1, null, "partial"],
      [{ dollars: -0.01, seconds: 5, running: false }, null, 5, "unknown"],
      [{ dollars: "1", seconds: 3 }, null, 3, "unknown"],
      [{ seconds: "2" }, null, null, "unknown"],
    ] as const) {
      const { provider, ctx, requests } = scriptedBoat([Response.json(fields)]);
      expect(await provider.usage!(sandbox, ctx)).toEqual({ usd, seconds, coverage });
      expect(requests).toEqual(["GET /api/v1/sandboxes/ithaca/usage"]);
    }
  });

  test("a cached reading belongs to one sandbox and only backs a missing usage report", async () => {
    const missing = () => Response.json({}, { status: 404 });
    const { provider, ctx, requests } = scriptedBoat([
      Response.json({ dollars: 0, seconds: 12 }),
      Response.json({ operation: { status: "completed" } }),
      missing(),
      Response.json({}, { status: 403 }),
      missing(),
      missing(),
      Response.json({ dollars: 1, seconds: 48, running: false }),
    ]);
    expect(await provider.release(sandbox, "discard", ctx)).toEqual({ kind: "released" });
    expect(await provider.release(sandbox, "discard", ctx)).toEqual({ kind: "released" });
    const unknown = { usd: null, seconds: null, coverage: "unknown" } as const;
    expect(await provider.usage!(sandbox, ctx)).toEqual(unknown);
    expect(await provider.usage!({ id: "pylos" }, ctx)).toEqual(unknown);
    expect(await provider.usage!(sandbox, ctx)).toEqual({
      usd: 0,
      seconds: 12,
      coverage: "partial",
    });
    expect(await provider.usage!(sandbox, ctx)).toEqual({
      usd: 1,
      seconds: 48,
      coverage: "complete",
    });
    expect(requests.slice(0, 3)).toEqual([
      "GET /api/v1/sandboxes/ithaca/usage",
      "DELETE /api/v1/sandboxes/ithaca",
      "DELETE /api/v1/sandboxes/ithaca",
    ]);
  });

  test("a failed, malformed or negative pre-deletion reading cannot become a price", async () => {
    for (const [status, dollars] of [
      [403, 1],
      [200, "2"],
      [200, -1],
    ] as const) {
      const { provider, ctx } = scriptedBoat([
        Response.json({ dollars, seconds: 42 }, { status }),
        Response.json({ operation: { status: "completed" } }),
        Response.json({}, { status: 404 }),
      ]);
      expect(await provider.release(sandbox, "discard", ctx)).toEqual({ kind: "released" });
      expect(await provider.usage!(sandbox, ctx)).toEqual({
        usd: null,
        seconds: null,
        coverage: "unknown",
      });
    }
  });
});
