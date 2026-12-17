/**
 * Boat's error table mapped to the generic outcomes, with bounded retries:
 * at most MAX_ATTEMPTS requests per call, waits taken from the answer, capped
 * and never past the call deadline. A detached command is sent again only
 * when Boat says it provably did not run.
 */

import { describe, expect, test } from "bun:test";

import type { AllocateOutcome } from "@schlessera/brain";

import { fakeBoat, type Fault } from "./helpers/fake-boat";
import { contextFor, instantProvider, KEY, scriptedBoat } from "./helpers/context";

const shape = (o: AllocateOutcome) => (o.kind === "refused" ? `refused ${o.code}` : o.kind);

async function allocateWith(faults: Fault[], deadlineMs = 120_000) {
  const fake = fakeBoat({ apiKey: KEY, readyAfterGets: 0 });
  for (const fault of faults) fake.failNext("create", fault);
  const { provider, now, waits } = instantProvider();
  const outcome = await provider.allocate(
    { key: "job-ithaca", leaseSeconds: 600, retain: false },
    contextFor(fake, { now, deadlineMs }),
  );
  return {
    outcome: shape(outcome),
    creates: fake.routes().filter((r) => r === "create").length,
    waits,
    fake,
  };
}

describe("allocation errors", () => {
  const refusals: [number, string, string][] = [
    [401, "unauthorized", "refused provider_unavailable"],
    [403, "api_key_expired", "refused provider_unavailable"],
    [403, "api_key_action_forbidden", "refused provider_unavailable"],
    [403, "api_key_sandbox_forbidden", "refused provider_unavailable"],
    [403, "environment_forbidden", "refused provider_unavailable"],
    [403, "machine_class_plan_required", "refused provider_unavailable"],
    [403, "trial_machine_class_not_allowed", "refused provider_unavailable"],
    [403, "org_suspended", "refused provider_unavailable"],
    [402, "billing_required", "refused provider_unavailable"],
    [402, "team_member_cap_reached", "refused provider_unavailable"],
    [404, "snapshot_not_found", "refused provider_unavailable"],
    [409, "snapshot_data_expired", "refused provider_unavailable"],
    [400, "unknown_environment", "refused provider_unavailable"],
    [429, "limit_reached", "refused concurrency_exhausted"],
    [429, "member_limit_reached", "refused concurrency_exhausted"],
    [409, "idempotency_key_reused", "uncertain"],
    [400, "invalid_json", "failed"],
  ];
  for (const [status, code, expected] of refusals) {
    test(`${status} ${code} -> ${expected}, sent once`, async () => {
      const r = await allocateWith([{ status, code }]);
      expect([r.outcome, r.creates]).toEqual([expected, 1]);
    });
  }

  test("a start limit on the hour or day window refuses at once; the minute window is retried once", async () => {
    const hour = await allocateWith([
      { status: 429, code: "rate_limited", extra: { window: "hour" } },
    ]);
    expect([hour.outcome, hour.creates]).toEqual(["refused provider_unavailable", 1]);
    const minute = await allocateWith(
      Array(5).fill({
        status: 429,
        code: "rate_limited",
        extra: { window: "minute", retryAfterSeconds: 12 },
      }),
    );
    expect([minute.outcome, minute.creates, minute.waits]).toEqual([
      "refused provider_unavailable",
      2,
      [12_000],
    ]);
    const cleared = await allocateWith([
      { status: 429, code: "rate_limited", extra: { window: "minute" } },
    ]);
    expect([cleared.outcome, cleared.creates]).toEqual(["ok", 2]);
  });

  test("the IP limit and capacity are retried, waiting what Boat says, at most MAX_ATTEMPTS times", async () => {
    const ip = await allocateWith(
      Array(5).fill({ status: 429, code: "IP_RATE_LIMIT_EXCEEDED", extra: { retryAfter: 4 } }),
    );
    expect([ip.outcome, ip.creates, ip.waits]).toEqual([
      "refused provider_unavailable",
      3,
      [4000, 4000],
    ]);
    const header = await allocateWith([
      { status: 429, code: "IP_RATE_LIMIT_EXCEEDED", headers: { "Retry-After": "7" } },
    ]);
    expect([header.outcome, header.waits]).toEqual(["ok", [7000]]);
    const capacity = await allocateWith(
      Array(5).fill({ status: 503, code: "no_ready_machine", extra: { retryAfterSeconds: 3600 } }),
    );
    expect([capacity.outcome, capacity.creates, capacity.waits]).toEqual([
      "refused provider_unavailable",
      3,
      [30_000, 30_000],
    ]);
    const outOfCapacity = await allocateWith([
      { status: 503, code: "out_of_capacity", extra: { retryAfterSeconds: 2 } },
    ]);
    expect([outOfCapacity.outcome, outOfCapacity.creates]).toEqual(["ok", 2]);
  });

  test("no wait runs past the call deadline", async () => {
    const r = await allocateWith(
      Array(5).fill({ status: 503, code: "no_ready_machine", extra: { retryAfterSeconds: 20 } }),
      15_000,
    );
    expect([r.outcome, r.creates, r.waits]).toEqual(["refused provider_unavailable", 1, []]);
  });

  test("an in-progress key is retried under the same key, then left uncertain", async () => {
    const r = await allocateWith(Array(5).fill({ status: 409, code: "idempotency_in_progress" }));
    expect([r.outcome, r.creates]).toEqual(["uncertain", 3]);
    const creates = r.fake.requests.filter((q) => q.route === "create");
    expect(creates.map((q) => q.headers["idempotency-key"])).toEqual([
      "job-ithaca",
      "job-ithaca",
      "job-ithaca",
    ]);
    expect(creates.map((q) => q.body)).toEqual(Array(3).fill(creates[0]!.body));
    expect(JSON.parse(creates[0]!.body)).toEqual({
      labels: { "brain-kit/key": "job-ithaca", "brain-kit/instance": "boat-small" },
      ttlSeconds: 600,
      noEnv: true,
      snapshots: false,
    });
  });

  test("a timeout, a 5xx or a lost connection is retried under the same key, then uncertain", async () => {
    for (const fault of [
      "network",
      { status: 500, code: "http_500" },
      { status: 504, code: "gateway_timeout" },
    ] as Fault[]) {
      const r = await allocateWith(Array(5).fill(fault));
      expect([r.outcome, r.creates, r.waits]).toEqual(["uncertain", 3, [500, 1000]]);
    }
    const recovered = await allocateWith(["network"]);
    expect([recovered.outcome, recovered.creates, recovered.fake.created()]).toEqual(["ok", 2, 1]);
  });

  test("a refusal after an attempt that may have created a sandbox is uncertain, not refused", async () => {
    const r = await allocateWith([
      { status: 500, code: "http_500" },
      { status: 429, code: "limit_reached" },
    ]);
    expect(r.outcome).toBe("uncertain");
  });

  test("an aborted call sends nothing", async () => {
    const fake = fakeBoat({ apiKey: KEY });
    const controller = new AbortController();
    controller.abort();
    const { provider, now } = instantProvider();
    const outcome = await provider.allocate(
      { key: "job-x", leaseSeconds: 600, retain: false },
      contextFor(fake, { now, signal: controller.signal }),
    );
    expect([outcome.kind, fake.requests.length]).toEqual(["failed", 0]);
  });
});

describe("command and file errors", () => {
  async function ready() {
    const fake = fakeBoat({ apiKey: KEY, readyAfterGets: 0 });
    const { provider, now, waits } = instantProvider();
    const allocated = await provider.allocate(
      { key: "job-pylos", leaseSeconds: 600, retain: false },
      contextFor(fake, { now }),
    );
    if (allocated.kind !== "ok") throw new Error(allocated.kind);
    const exec = async (fault?: Fault, times = 1) => {
      if (fault) fake.failNext("exec", fault, times);
      const before = fake.routes().filter((r) => r === "exec").length;
      const outcome = await provider.exec(
        allocated.sandbox,
        { argv: ["exit", "0"], env: {} },
        contextFor(fake, { now }),
      );
      return {
        kind: outcome.kind,
        sent: fake.routes().filter((r) => r === "exec").length - before,
      };
    };
    return { fake, provider, now, waits, sandbox: allocated.sandbox, exec };
  }

  test("a 502 that may have run the command is uncertain and never sent again", async () => {
    const { exec } = await ready();
    expect(
      await exec({ status: 502, code: "sandbox_direct_failed", details: { retryable: false } }),
    ).toEqual({ kind: "uncertain", sent: 1 });
    expect(
      await exec({
        status: 502,
        code: "boat_direct_failed",
        details: { retryable: true, message: "something_else" },
      }),
    ).toEqual({ kind: "uncertain", sent: 1 });
    expect(await exec({ status: 500, code: "http_500" })).toEqual({ kind: "uncertain", sent: 1 });
    expect(await exec("network")).toEqual({ kind: "uncertain", sent: 1 });
  });

  test("a command Boat says did not run is sent again", async () => {
    const { exec } = await ready();
    expect(
      await exec({
        status: 502,
        code: "sandbox_direct_failed",
        details: { retryable: true, message: "sandbox_restoring" },
      }),
    ).toEqual({ kind: "ok", sent: 2 });
    expect(await exec({ status: 409, code: "boat_starting" })).toEqual({ kind: "ok", sent: 2 });
    expect(await exec({ status: 409, code: "sandbox_starting" })).toEqual({ kind: "ok", sent: 2 });
    expect(await exec({ status: 409, code: "sandbox_starting" }, 5)).toEqual({
      kind: "failed",
      sent: 3,
    });
  });

  test("a sandbox that cannot take commands, or an expired key, fails without a retry", async () => {
    const { exec } = await ready();
    expect(await exec({ status: 409, code: "sandbox_not_ready" })).toEqual({
      kind: "failed",
      sent: 1,
    });
    expect(await exec({ status: 403, code: "api_key_expired" })).toEqual({
      kind: "failed",
      sent: 1,
    });
    expect(await exec({ status: 401, code: "unauthorized" })).toEqual({ kind: "failed", sent: 1 });
  });

  test("file transfers are repeatable and are retried", async () => {
    const { fake, provider, now, sandbox } = await ready();
    fake.failNext("upload-url", {
      status: 502,
      code: "sandbox_direct_failed",
      details: { retryable: true },
    });
    fake.failNext("signed-put", "network");
    const data = new TextEncoder().encode("# Ithaca\n");
    const sha = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    const staged = await provider.stage!(
      sandbox,
      {
        files: [
          { path: "notes/voyage.md", sha256: sha, bytes: data.byteLength, read: async () => data },
        ],
        hash: sha,
      },
      contextFor(fake, { now }),
    );
    expect(staged.kind).toBe("ok");
    expect(fake.routes().filter((r) => r === "upload-url" || r === "signed-put")).toEqual([
      "upload-url",
      "upload-url",
      "signed-put",
      "signed-put",
    ]);
  });

  test("the extract command is never sent again on an unknown outcome: a lost answer is uncertain after one send", async () => {
    const { fake, provider, now, sandbox } = await ready();
    const data = new TextEncoder().encode("# Ithaca\n");
    const sha = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    const bundle = {
      files: [
        { path: "notes/voyage.md", sha256: sha, bytes: data.byteLength, read: async () => data },
      ],
      hash: sha,
    };
    fake.failNext("exec", "lose-response");
    const lost = await provider.stage!(sandbox, bundle, contextFor(fake, { now }));
    expect([lost.kind, fake.routes().filter((r) => r === "exec").length]).toEqual(["uncertain", 1]);
    fake.failNext("exec", { status: 502, code: "boat_direct_failed" });
    const failed = await provider.stage!(sandbox, bundle, contextFor(fake, { now }));
    expect([failed.kind, fake.routes().filter((r) => r === "exec").length]).toEqual([
      "uncertain",
      2,
    ]);
    // The host repeats the whole stage; the extract is safe to run again.
    expect((await provider.stage!(sandbox, bundle, contextFor(fake, { now }))).kind).toBe("ok");
    expect(
      new TextDecoder().decode(
        fake.sandboxes.get(sandbox.id)!.files.get("/home/user/work/notes/voyage.md"),
      ),
    ).toBe("# Ithaca\n");
  });

  test("the extract command keeps the uploaded archive and extracts into a fresh directory, so a run still in flight is never disturbed", async () => {
    const { fake, provider, now, sandbox } = await ready();
    const data = new TextEncoder().encode("# Ithaca\n");
    const sha = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    await provider.stage!(
      sandbox,
      {
        files: [
          { path: "notes/voyage.md", sha256: sha, bytes: data.byteLength, read: async () => data },
        ],
        hash: sha,
      },
      contextFor(fake, { now }),
    );
    const command = String(
      JSON.parse(fake.requests.filter((r) => r.route === "exec").at(-1)!.body).command,
    );
    const tar = /tar -xf '([^']+)'/.exec(command)?.[1];
    // Named by the bundle hash, so a run still in flight and its repeat read the same archive.
    expect(tar).toBe(`/tmp/brain-kit/${sha}.tar`);
    expect(command).not.toContain(`rm -f '${tar}'`);
    expect(command).toContain("mktemp -d");
    expect(command).not.toMatch(/-C work\b/);
    expect([...fake.sandboxes.get(sandbox.id)!.files.keys()]).toContain(tar!);
  });

  test("a lost process Boat's probe still finds running is running, never exited; one it finds ended is a provider error", async () => {
    const { fake, provider, now, sandbox } = await ready();
    const started = await provider.exec(
      sandbox,
      { argv: ["sleep", "3600"], env: {} },
      contextFor(fake, { now }),
    );
    if (started.kind !== "ok") throw new Error(started.kind);
    const proc = fake.sandboxes.get(sandbox.id)!.procs.get(Number(started.handle.id))!;
    proc.status = "lost";
    proc.probeRunning = true;
    expect((await provider.poll(started.handle, contextFor(fake, { now }))).kind).toBe("running");
    proc.probeRunning = false;
    const ended = await provider.poll(started.handle, contextFor(fake, { now }));
    expect(ended.kind === "exited" && ended.reason).toBe("provider_error");
  });

  test("file info and artifact downloads name the absolute path under /home/user/work", async () => {
    const { fake, provider, now, sandbox } = await ready();
    const started = await provider.exec(
      sandbox,
      { argv: ["write", "out/log.txt", "twenty trees"], env: {} },
      contextFor(fake, { now }),
    );
    expect(started.kind).toBe("ok");
    const got = await provider.collect!(
      sandbox,
      { paths: [{ path: "out/log.txt", maxBytes: 1024 }] },
      contextFor(fake, { now }),
    );
    expect(got).toEqual({
      kind: "ok",
      artifacts: [
        {
          path: "out/log.txt",
          status: "collected",
          data: new TextEncoder().encode("twenty trees"),
        },
      ],
    });
    const paths = fake.requests
      .filter((r) => r.route === "file-info" || r.route === "artifact")
      .map((r) => new URL(r.url).searchParams.get("path"));
    expect(paths).toEqual(["/home/user/work/out/log.txt", "/home/user/work/out/log.txt"]);
  });

  test("an expired key on poll, kill and release is a failure the host can retry, never success", async () => {
    const { fake, provider, now, sandbox } = await ready();
    const started = await provider.exec(
      sandbox,
      { argv: ["sleep", "60"], env: {} },
      contextFor(fake, { now }),
    );
    if (started.kind !== "ok") throw new Error(started.kind);
    fake.failNext("command-status", { status: 403, code: "api_key_expired" });
    expect((await provider.poll(started.handle, contextFor(fake, { now }))).kind).toBe("failed");
    fake.failNext("command-kill", { status: 403, code: "api_key_expired" });
    expect((await provider.kill(started.handle, contextFor(fake, { now }))).kind).toBe("failed");
    fake.failNext("usage", { status: 403, code: "api_key_expired" });
    fake.failNext("delete", { status: 403, code: "api_key_expired" });
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "failed",
    );
    expect((await provider.release(sandbox, "discard", contextFor(fake, { now }))).kind).toBe(
      "released",
    );
  });
});

describe("command status and artifact replies", () => {
  const sandbox = { id: "ithaca" };
  const handle = { sandbox, id: "7" };
  test("poll keeps output tails, truncation and the terminal cause", async () => {
    for (const [fields, reason, code, signal, truncated] of [
      [{ exitCode: 0 }, "exited", 0, null, false],
      [{ exitCode: 7, stdoutTruncated: true }, "exited", 7, null, true],
      [{ signal: "TERM", stderrTruncated: true }, "signal", null, "TERM", true],
      [{ signal: "INT", exitCode: 130 }, "signal", 130, "INT", false],
      [{ oomKilled: true, exitCode: 137, signal: "KILL" }, "oom", 137, "KILL", false],
      [{ status: "lost", oomKilled: true, exitCode: 1 }, "provider_error", 1, null, false],
      [{ exitCode: "0", signal: 1, stdoutTruncated: "true" }, "provider_error", null, null, false],
    ] as const) {
      const { provider, ctx, requests } = scriptedBoat([
        Response.json({ stdout: "sea", stderr: "wind", ...fields }),
      ]);
      expect(await provider.poll(handle, ctx)).toEqual({
        kind: "exited",
        stdout: "sea",
        stderr: "wind",
        reason,
        code,
        signal,
        truncated,
      });
      expect(requests).toEqual(["GET /api/v1/sandboxes/ithaca/commands/7?tailBytes=1048576"]);
    }
  });

  test("poll distinguishes a running probe from a stopped sandbox or a transient error", async () => {
    for (const [status, fields, kind] of [
      [200, { running: true }, "running"],
      [200, { status: "lost", running: true }, "running"],
      [200, { status: "running", running: false }, "running"],
      [200, { status: "exited", running: true, exitCode: 0 }, "exited"],
      [404, {}, "exited"],
      [409, { code: "machine_not_running" }, "exited"],
      [409, { code: "sandbox_not_ready" }, "exited"],
      [409, { code: "other" }, "failed"],
      [500, {}, "uncertain"],
    ] as const) {
      const { provider, ctx, requests } = scriptedBoat([Response.json(fields, { status })]);
      const result = await provider.poll(handle, ctx);
      expect(result.kind).toBe(kind);
      if (kind === "exited" && status !== 200)
        expect(result).toMatchObject({ reason: "provider_error", signal: null, code: null });
      expect(requests).toHaveLength(1);
    }
  });

  test("a kill applies only to the signaled command and only until it exits", async () => {
    for (const signaled of [true, false]) {
      const done = () => Response.json({ status: "exited", exitCode: 0 });
      const { provider, ctx } = scriptedBoat([
        Response.json({ signaled }),
        done(),
        done(),
        Response.json({ status: "running" }),
        done(),
        done(),
      ]);
      expect(await provider.kill(handle, ctx)).toEqual({ kind: "ok" });
      for (const other of [
        { ...handle, id: "8" },
        { ...handle, sandbox: { id: "pylos" } },
      ])
        expect(await provider.poll(other, ctx)).toMatchObject({ reason: "exited" });
      expect(await provider.poll(handle, ctx)).toEqual({ kind: "running" });
      expect(await provider.poll(handle, ctx)).toMatchObject({
        reason: signaled ? "killed" : "exited",
      });
      expect(await provider.poll(handle, ctx)).toMatchObject({ reason: "exited" });
    }
  });

  test("collect enforces both caps before download and rechecks the received bytes", async () => {
    const bytes = Uint8Array.of(0, 255, 1);
    const { provider, ctx, requests } = scriptedBoat([
      Response.json({ size: 3 }),
      new Response(bytes),
      Response.json({ size: 4 }),
      Response.json({ size: 52428801 }),
      Response.json({ size: 52428800 }),
      new Response(bytes),
      Response.json({ size: 1 }),
      new Response(Uint8Array.of(1, 2, 3, 4)),
      Response.json({ isDir: true, size: 0 }),
      Response.json({}),
      new Response(null, { status: 204 }),
    ]);
    const paths = ["exact", "large", "over", "at", "grew", "dir", "empty"].map((path) => ({
      path,
      maxBytes: ["over", "at"].includes(path) ? 60000000 : 3,
    }));
    expect(await provider.collect!(sandbox, { paths }, ctx)).toEqual({
      kind: "ok",
      artifacts: [
        { path: "exact", status: "collected", data: bytes },
        { path: "large", status: "too_large", bytes: 4 },
        { path: "over", status: "too_large", bytes: 52428801 },
        { path: "at", status: "collected", data: bytes },
        { path: "grew", status: "too_large" },
        { path: "dir", status: "missing" },
        { path: "empty", status: "collected", data: new Uint8Array() },
      ],
    });
    expect(
      requests
        .filter((r) => r.includes("/artifacts?"))
        .map((r) => new URLSearchParams(r.split("?")[1]).get("path")),
    ).toEqual(["exact", "at", "grew", "empty"].map((path) => "/home/user/work/" + path));
  });

  test("missing files at either request stay distinct from failed reads", async () => {
    for (const [status, code, kind] of [
      [404, "gone", "ok"],
      [400, "file_not_found", "ok"],
      [400, "no_such_file", "ok"],
      [400, "ENOENT", "ok"],
      [400, "bad", "failed"],
      [403, "not_found", "failed"],
    ] as const) {
      for (const stage of ["info", "download"]) {
        const error = Response.json({ code }, { status });
        const { provider, ctx, requests } = scriptedBoat(
          stage === "info" ? [error] : [Response.json({ size: 1 }), error],
        );
        const path = "out/sea + wind";
        const result = await provider.collect!(sandbox, { paths: [{ path, maxBytes: 1 }] }, ctx);
        if (kind === "ok")
          expect(result).toEqual({ kind: "ok", artifacts: [{ path, status: "missing" }] });
        else
          expect(result).toEqual({
            kind: "failed",
            reason: `${stage === "info" ? "reading" : "downloading"} ${path}: HTTP ${status} ${code}`,
          });
        expect(requests).toHaveLength(stage === "info" ? 1 : 2);
        for (const request of requests)
          expect(new URLSearchParams(request.split("?")[1]).get("path")).toBe(
            "/home/user/work/out/sea + wind",
          );
      }
    }
  });
});
