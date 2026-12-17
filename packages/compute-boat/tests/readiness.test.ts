/**
 * Readiness is Boat's sandbox state, not setup completion: a `ready` sandbox
 * whose setup still runs takes commands, and a provisioned one whose setup is
 * done does not. Long commands run detached, and the remote auto-stop is
 * always finite.
 */

import { describe, expect, test } from "bun:test";

import { fakeBoat } from "./helpers/fake-boat";
import { contextFor, instantProvider, KEY, scriptedBoat } from "./helpers/context";

describe("readiness and long commands", () => {
  test("a ready sandbox whose setup is still running takes the command", async () => {
    const fake = fakeBoat({ apiKey: KEY, readyAfterGets: 2, setupStatus: "running" });
    const { provider, now, waits } = instantProvider();
    const allocated = await provider.allocate(
      { key: "job-telemachus-1", leaseSeconds: 600, retain: false },
      contextFor(fake, { now }),
    );
    if (allocated.kind !== "ok") throw new Error(allocated.kind);
    const started = await provider.exec(
      allocated.sandbox,
      { argv: ["exit", "0"], env: {} },
      contextFor(fake, { now }),
    );
    expect(started.kind).toBe("ok");
    expect(waits).toEqual([250]);
    expect(fake.routes()).toEqual(["list", "create", "get", "get", "exec"]);
    const sandbox = fake.sandboxes.get(allocated.sandbox.id)!;
    expect([sandbox.state, sandbox.setupStatus]).toEqual(["ready", "running"]);
  });

  test("a provisioned sandbox whose setup is done is waited for, and nothing runs before the deadline", async () => {
    const fake = fakeBoat({ apiKey: KEY, readyAfterGets: Infinity, setupStatus: "done" });
    const { provider, now, waits } = instantProvider();
    const allocated = await provider.allocate(
      { key: "job-telemachus-2", leaseSeconds: 600, retain: false },
      contextFor(fake, { now }),
    );
    if (allocated.kind !== "ok") throw new Error(allocated.kind);
    const started = await provider.exec(
      allocated.sandbox,
      { argv: ["exit", "0"], env: {} },
      contextFor(fake, { now, deadlineMs: 20_000 }),
    );
    expect(started.kind).toBe("failed");
    expect(started.kind === "failed" && started.reason).toContain("provisioned");
    expect(fake.routes().filter((r) => r === "exec")).toEqual([]);
    expect(waits).toEqual([250, 500, 1000, ...Array(8).fill(2000)]);
  });

  test("a long command starts detached, with no synchronous timeout, and polls as running", async () => {
    const fake = fakeBoat({ apiKey: KEY, readyAfterGets: 0 });
    const { provider, now } = instantProvider();
    const allocated = await provider.allocate(
      { key: "job-telemachus-3", leaseSeconds: 7200, retain: false },
      contextFor(fake, { now }),
    );
    if (allocated.kind !== "ok") throw new Error(allocated.kind);
    const started = await provider.exec(
      allocated.sandbox,
      { argv: ["sleep", "3600"], env: {} },
      contextFor(fake, { now }),
    );
    if (started.kind !== "ok") throw new Error(started.kind);
    const body = JSON.parse(fake.requests.find((r) => r.route === "exec")!.body);
    expect([body.detached, body.timeoutSeconds]).toEqual([true, undefined]);
    expect((await provider.poll(started.handle, contextFor(fake, { now }))).kind).toBe("running");
  });

  test("the remote auto-stop is the host's backstop, finite and within Boat's ceiling", async () => {
    const fake = fakeBoat({ apiKey: KEY, readyAfterGets: 0 });
    const { provider, now } = instantProvider();
    await provider.allocate(
      { key: "job-a", leaseSeconds: 600, remoteExpirySeconds: 720, retain: false },
      contextFor(fake, { now }),
    );
    await provider.allocate(
      { key: "job-b", leaseSeconds: 600, retain: false },
      contextFor(fake, { now }),
    );
    await provider.allocate(
      { key: "job-c", leaseSeconds: 600, remoteExpirySeconds: 2_592_001, retain: false },
      contextFor(fake, { now }),
    );
    const ttls = fake.requests
      .filter((r) => r.route === "create")
      .map((r) => JSON.parse(r.body).ttlSeconds);
    expect(ttls).toEqual([720, 600, 2_592_000]);
  });
});

describe("allocation and command admission", () => {
  test("the create request rounds expiry up, clamps its minimum and sends each configured option", async () => {
    const options = { environment: "ithaca", from: "voyage", machine: "large", org: "crew" };
    for (const [leaseSeconds, expiry] of [
      [1.1, 2],
      [0, 1],
      [2591999, 2591999],
    ] as const) {
      const fake = fakeBoat({ apiKey: KEY });
      const { provider, now } = instantProvider();
      const allocated = await provider.allocate(
        { key: "job:penelope", leaseSeconds, retain: true },
        contextFor(fake, { options, now }),
      );
      expect(allocated.kind).toBe("ok");
      expect(fake.routes()).toEqual(["list", "create"]);
      const [list, create] = fake.requests;
      const params = new URL(list!.url).searchParams;
      expect(params.getAll("label")).toEqual([
        "brain-kit/key=job:penelope",
        "brain-kit/instance=boat-small",
      ]);
      expect(params.get("limit")).toBe("10");
      expect(create!.headers["idempotency-key"]).toBe("job:penelope");
      expect(JSON.parse(create!.body)).toEqual({
        ttlSeconds: expiry,
        snapshots: true,
        noEnv: false,
        type: "large",
        org: "crew",
        environment: "ithaca",
        from: "voyage",
        labels: { "brain-kit/key": "job:penelope", "brain-kit/instance": "boat-small" },
      });
    }
  });

  test("lookup ignores cancelled and malformed entries but never chooses between live matches", async () => {
    const live = { id: "island", state: "idle" };
    const ignored = [null, { id: 5 }, { id: "other", state: "cancelled" }];
    for (const [sandboxes, expected] of [
      [ignored, { kind: "not_found" }],
      [[...ignored, live], { kind: "ok", sandbox: { id: "island", data: { state: "idle" } } }],
      [
        [live, { id: "ship" }],
        { kind: "uncertain", reason: "2 sandboxes carry this allocation key" },
      ],
    ] as const) {
      const { provider, ctx } = scriptedBoat([Response.json({ sandboxes })]);
      expect(await provider.find!("job-ithaca", ctx)).toEqual(expected);
    }
  });

  const sandbox = { id: "ithaca" };
  const command = { argv: ["exit", "0"], env: {} };
  const started = () => Response.json({ processId: 42, commandId: "voyage" });
  const handle = { id: "42", sandbox, data: { commandId: "voyage" } };
  test("each runnable state yields the detached process handle", async () => {
    for (const state of ["ready", "running", "idle"]) {
      const { provider, ctx, requests, waits } = scriptedBoat([
        Response.json({ sandbox: { state } }),
        started(),
      ]);
      expect(await provider.exec(sandbox, command, ctx)).toEqual({ kind: "ok", handle });
      expect(requests).toEqual([
        "GET /api/v1/sandboxes/ithaca",
        "POST /api/v1/sandboxes/ithaca/commands",
      ]);
      expect(waits).toEqual([]);
    }
  });
  test("terminal states stop immediately with the sandbox error", async () => {
    for (const state of ["error", "cancelled", "archiving", "archived"]) {
      const { provider, ctx, requests, waits } = scriptedBoat([
        Response.json({ sandbox: { state, error: "gone" } }),
      ]);
      expect(await provider.exec(sandbox, command, ctx)).toEqual({
        kind: "failed",
        reason: `the sandbox is ${state}: gone`,
      });
      expect(requests).toHaveLength(1);
      expect(waits).toEqual([]);
    }
  });
  test("the first readiness wait must leave more than a second for the answer", async () => {
    for (const budget of [1250, 1251]) {
      const { provider, ctx, waits } = scriptedBoat(
        [
          Response.json({ sandbox: { state: "cloning" } }),
          Response.json({ sandbox: { state: "ready" } }),
          started(),
        ],
        budget,
      );
      const result = await provider.exec(sandbox, command, ctx);
      expect(result).toEqual(
        budget === 1250
          ? { kind: "failed", reason: "the sandbox was still cloning at the call deadline" }
          : { kind: "ok", handle },
      );
      expect(waits).toEqual(budget === 1250 ? [] : [250]);
    }
  });
});
