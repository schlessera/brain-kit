/**
 * Cleanup is reported as it happened: a blocked deletion, a failing stop, an
 * unconfirmed deletion or a lost answer is never `released`, and a later
 * release that succeeds is.
 */

import { describe, expect, test } from "bun:test";

import { fakeBoat, type FakeBoatOptions } from "./helpers/fake-boat";
import { contextFor, instantProvider, KEY, scriptedBoat } from "./helpers/context";

async function allocated(opts: Partial<FakeBoatOptions> = {}, retain = false) {
  const fakeOpts: FakeBoatOptions = { apiKey: KEY, readyAfterGets: 0, ...opts };
  const fake = fakeBoat(fakeOpts);
  const { provider, now } = instantProvider();
  const outcome = await provider.allocate(
    { key: "job-aeolus", leaseSeconds: 600, retain },
    contextFor(fake, { now }),
  );
  if (outcome.kind !== "ok") throw new Error(outcome.kind);
  return { fake, fakeOpts, provider, now, sandbox: outcome.sandbox };
}

describe("cleanup failures", () => {
  test("a blocked deletion fails; the next release is idempotent and released", async () => {
    const { fake, provider, now, sandbox } = await allocated({ deletionBlocked: true });
    const first = await provider.release(sandbox, "discard", contextFor(fake, { now }));
    expect(first).toEqual({ kind: "failed", reason: "Boat reports the deletion blocked" });
    const second = await provider.release(sandbox, "discard", contextFor(fake, { now }));
    expect(second.kind).toBe("released");
  });

  test("a stop that cannot save the disk is uncertain, never retained or failed; once Boat's own retry archives, the release retains", async () => {
    const { fake, fakeOpts, provider, now, sandbox } = await allocated({ stopFailing: true }, true);
    const first = await provider.release(sandbox, "retain", contextFor(fake, { now }));
    expect(first.kind).toBe("uncertain");
    expect(first.kind === "uncertain" && first.reason).toContain("snapshot upload failed");
    // Boat retries a failing stop itself, so the adapter keeps reading it until the call deadline.
    expect(fake.routes().filter((r) => r === "get-stop").length).toBeGreaterThan(1);
    expect(fake.sandboxes.get(sandbox.id)!.state).toBe("ready");
    fakeOpts.stopFailing = false;
    expect((await provider.release(sandbox, "retain", contextFor(fake, { now }))).kind).toBe(
      "retained",
    );
  });

  test("a stop that fails once and then archives within the call retains", async () => {
    const { fake, provider, now, sandbox } = await allocated({ stopFailingReads: 2 }, true);
    expect((await provider.release(sandbox, "retain", contextFor(fake, { now }))).kind).toBe(
      "retained",
    );
    expect(fake.requests.filter((r) => r.route === "stop").length).toBe(1);
  });

  test("a deletion whose answer is lost on every attempt is uncertain", async () => {
    const { fake, provider, now, sandbox } = await allocated();
    fake.failNext("delete", "lose-response", 3);
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "uncertain",
    );
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "released",
    );
  });

  test("a deletion not confirmed before the deadline is uncertain", async () => {
    const { fake, provider, now, sandbox } = await allocated();
    fake.failNext("deletion-op", { status: 500, code: "http_500" }, 3);
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "uncertain",
    );
  });

  test("a sandbox already gone is released, twice", async () => {
    const { fake, provider, now, sandbox } = await allocated();
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "released",
    );
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "released",
    );
    const confirmations = fake.requests
      .filter((r) => r.route === "delete")
      .map((r) => r.headers["x-ascii-confirm-delete"]);
    expect(confirmations).toEqual([sandbox.id, sandbox.id]);
  });
});

describe("deletion and stop confirmations", () => {
  const sandbox = { id: "ithaca" };
  const pending = () => Response.json({ operation: { id: "tide", status: "queued" } });
  const done = () => Response.json({ operation: { status: "completed" } });
  const missing = () => Response.json({}, { status: 404 });

  test("deletion polls the returned operation with a capped backoff until confirmation", async () => {
    const { provider, ctx, requests, waits } = scriptedBoat([
      Response.json({}),
      ...Array.from({ length: 5 }, pending),
      done(),
    ]);
    expect(await provider.release(sandbox, "discard", ctx)).toEqual({ kind: "released" });
    expect(waits).toEqual([250, 500, 1000, 2000, 2000]);
    expect(requests).toEqual([
      "GET /api/v1/sandboxes/ithaca/usage",
      "DELETE /api/v1/sandboxes/ithaca",
      ...Array(5).fill("GET /api/v1/deletion-operations/tide"),
    ]);
  });

  test("a missing operation id, blocked deletion and a failed poll have different outcomes", async () => {
    for (const [replies, kind, reason] of [
      [[Response.json({})], "uncertain", "Boat accepted the deletion without an operation id"],
      [
        [pending(), Response.json({ operation: { status: "blocked" } })],
        "failed",
        "Boat reports the deletion blocked",
      ],
      [[pending(), missing()], "uncertain", "reading the deletion: HTTP 404"],
      [
        [Response.json({ code: "busy" }, { status: 500 }), missing()],
        "uncertain",
        "deleting the sandbox: HTTP 404",
      ],
      [
        [Response.json({ code: "blocked" }, { status: 403 })],
        "failed",
        "deleting the sandbox: HTTP 403 blocked",
      ],
    ] as const) {
      const { provider, ctx } = scriptedBoat([Response.json({}), ...replies]);
      expect(await provider.release(sandbox, "discard", ctx)).toEqual({ kind, reason });
    }
  });

  test("a deletion poll needs time for both the wait and the reply", async () => {
    for (const budget of [1250, 1251]) {
      const { provider, ctx, waits } = scriptedBoat([Response.json({}), pending(), done()], budget);
      expect(await provider.release(sandbox, "discard", ctx)).toEqual(
        budget === 1250
          ? { kind: "uncertain", reason: "the deletion was still queued at the call deadline" }
          : { kind: "released" },
      );
      expect(waits).toEqual(budget === 1250 ? [] : [250]);
    }
  });

  const stop = () => Response.json({ stop: { id: "tide" } });
  const completed = () =>
    Response.json({ stop: { status: "completed", endedAt: "2026-07-12T10:00:00Z" } });
  test("retention starts at the reported stop time, then the operation end, then the local clock", async () => {
    const stopped = Date.parse("2026-07-26T11:00:00Z");
    const ended = Date.parse("2026-07-26T10:00:00Z");
    const local = Date.parse("2026-07-26T09:00:00Z");
    for (const [confirmation, info, expected] of [
      [
        completed(),
        Response.json({ sandbox: { stoppedAt: "2026-07-12T11:00:00Z" } }),
        { kind: "retained", until: stopped },
      ],
      [completed(), Response.json({ sandbox: {} }), { kind: "retained", until: ended }],
      [completed(), missing(), { kind: "retained", until: ended }],
      [
        completed(),
        Response.json({ sandbox: { dataExpiredAt: "2026-07-12T11:00:00Z" } }),
        { kind: "released" },
      ],
      [
        Response.json({ stop: { status: "completed" } }),
        Response.json({ sandbox: {} }),
        { kind: "retained", until: local },
      ],
      [
        Response.json({ stop: { status: "completed" } }),
        missing(),
        { kind: "uncertain", reason: "reading the stopped sandbox: HTTP 404" },
      ],
    ] as const) {
      const { provider, ctx, requests } = scriptedBoat([stop(), confirmation, info]);
      expect(await provider.release(sandbox, "retain", ctx)).toEqual(expected);
      expect(requests).toEqual([
        "POST /api/v1/sandboxes/ithaca/stop",
        "GET /api/v1/sandboxes/ithaca/stops/tide",
        "GET /api/v1/sandboxes/ithaca",
      ]);
    }
  });

  test("a stop operation disappearing differs from a missing sandbox or a resumed stop", async () => {
    for (const [replies, expected] of [
      [[missing()], { kind: "released" }],
      [[stop(), missing()], { kind: "uncertain", reason: "reading the stop: HTTP 404" }],
      [[Response.json({}, { status: 409 }), missing()], { kind: "released" }],
      [
        [
          Response.json({ sandbox: { stop: { id: "tide" } } }),
          Response.json({ stop: { status: "superseded" } }),
        ],
        { kind: "failed", reason: "the stop was superseded by a resume" },
      ],
      [
        [
          Response.json({}, { status: 409 }),
          Response.json({ sandbox: { state: "archived" } }),
          Response.json({ sandbox: {} }),
        ],
        { kind: "retained", until: Date.parse("2026-07-26T09:00:00Z") },
      ],
      [
        [Response.json({}, { status: 403 })],
        { kind: "failed", reason: "stopping the sandbox: HTTP 403" },
      ],
    ] as const) {
      const { provider, ctx, requests } = scriptedBoat([...replies]);
      expect(await provider.release(sandbox, "retain", ctx)).toEqual(expected);
      expect(requests).toHaveLength(replies.length);
    }
  });

  test("a stop still pending at the margin remains uncertain", async () => {
    const { provider, ctx, waits } = scriptedBoat(
      [stop(), ...Array.from({ length: 4 }, () => Response.json({ stop: { status: "saving" } }))],
      4750,
    );
    expect(await provider.release(sandbox, "retain", ctx)).toEqual({
      kind: "uncertain",
      reason: "the stop was still saving at the call deadline",
    });
    expect(waits).toEqual([250, 500, 1000]);
  });
});
