/**
 * Recovery of hosted compute jobs whose durable evidence is incomplete
 * (#3347): a lost hosting row beside a finished record, a damaged admission,
 * and a job record that is permanently gone. A verified terminal record
 * settles by itself; a loss that needs judgment waits for the owner; a cause
 * keeps what kind of failure it was and never its text. Keyless, offline.
 */
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createComputeService } from "@schlessera/brain/internal";

import { createActivityStore } from "../src/activity/store.js";
import { computeFailureKind, ComputeSettlementError } from "../src/brain/compute-failure.js";
import type { ComputeHostOptions } from "../src/brain/compute-host.js";
import { computeFixture, SENTINEL, summary } from "./helpers/compute-host-fixture.js";

type Fixture = ReturnType<typeof computeFixture>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

let now = 0;
const driver = { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 };

/** A retained job has a complete usage reading, so its price is known. */
const retained = {
  config: summary({ "boat-small": { hourlyCeilingUsd: 0.6, retainOnRelease: true } }),
};

async function begin(options: Parameters<typeof computeFixture>[0] = {}) {
  now = Date.UTC(2026, 6, 12, 9);
  const f = computeFixture({
    config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
    ...options,
    host: { clock: () => now, driver, ...options.host },
  });
  fixtures.push(f);
  await f.begin("t-1");
  return f;
}

async function restart(f: Fixture, host: Partial<ComputeHostOptions> = {}, recover = true) {
  await f.host.close();
  const next = computeFixture({
    db: f.db,
    dirs: { base: f.base, brain: f.brain, state: f.state },
    vendor: { fake: f.fake, clock: f.vendorClock },
    host: { clock: () => now, driver, ...host },
  });
  fixtures.unshift(next);
  if (recover) await next.host.recover();
  return next;
}

/** A job the owner's conversation started, with its command's outcome lost or still running. */
async function start(f: Fixture, kind: "uncertain" | "running" = "uncertain"): Promise<string> {
  if (kind === "uncertain") f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
  const result = await f.host.forTurn(f.turn("t-1"))({
    tool: "brain_compute_run",
    input: { provider: "boat-small", argv: ["sleep", "30"] } as never,
    toolUseId: "toolu_ithaca",
  });
  if (!result.ok || !("job" in result)) throw new Error(JSON.stringify(result));
  const job = result.job as { id: string; state: string };
  expect(job.state).toBe(kind);
  return job.id;
}

/** `brain compute reconcile` in a shell over the same state: no host ledger, its own credential. */
async function shellReconcile(f: Fixture, retain = false) {
  const cli = createComputeService({
    root: f.brain,
    stateDir: f.state,
    config: {
      compute: {
        providers: {
          "boat-small": {
            provider: "boat",
            apiKeyEnv: "BOAT_CI_KEY",
            lease: { maxSeconds: 3600 },
            maxConcurrent: 2,
            hourlyCeilingUsd: 0.6,
            ...(retain ? { retainOnRelease: true } : {}),
          },
        },
      },
    } as never,
    env: { BOAT_CI_KEY: SENTINEL },
    clock: { now: () => f.vendorClock.now },
    fetch: f.fake.fetch,
  });
  return cli.reconcile();
}

const pathOf = (f: Fixture, id: string) => `${f.state}/jobs/${id}/job.json`;
const recordOf = (f: Fixture, id: string) => JSON.parse(readFileSync(pathOf(f, id), "utf8"));
const edit = (f: Fixture, id: string, change: (record: any) => void) => {
  const record = recordOf(f, id);
  change(record);
  writeFileSync(pathOf(f, id), JSON.stringify(record));
};
const lose = (f: Fixture, id: string) => renameSync(pathOf(f, id), pathOf(f, id) + ".lost");
const restore = (f: Fixture, id: string) => renameSync(pathOf(f, id) + ".lost", pathOf(f, id));
const reservation = (f: Fixture, id: string) =>
  f.db
    .query("SELECT status, actual_usd FROM compute_budget_reservations WHERE job_id = ?")
    .get(id) as { status: string; actual_usd: number | null };
const hostRow = (f: Fixture, id: string) =>
  f.db.query("SELECT settled_at FROM compute_hosted_jobs WHERE job_id = ?").get(id) as {
    settled_at: number | null;
  } | null;
const totals = (f: Fixture) => f.budgets.receipt("t-1").scopes.map((o) => o.costUsd);
const pending = (f: Fixture) =>
  (f.db.query("SELECT COUNT(*) AS n FROM compute_pending_settlements").get() as { n: number }).n;
const settled = { unresolvedJobs: 0, firstCause: null };

/** Let the retry's backoff pass and visit once. */
async function visit(f: Fixture) {
  now += 120_000;
  await f.host.drive();
}
/** Two failed visits put the job in the owner's recovery status. */
async function untilReported(f: Fixture, id: string) {
  await visit(f);
  await visit(f);
  expect(f.host.recoveryStatus()).toMatchObject({ unresolvedJobs: 1, firstCause: { jobId: id } });
}

/** An owner who accepts, and what they were asked. */
function owner() {
  const asked: string[] = [];
  return {
    asked,
    accept: async (what: "uncertain" | "lost_record") => {
      asked.push(what);
      return true;
    },
  };
}

describe("a finished record settles without its hosting row", () => {
  for (const evidence of ["record", "Activity", "marker"] as const)
    for (const reboot of [false, true])
      test(`a shell-finished job closes at its recorded price (left: ${evidence}, restart=${reboot})`, async () => {
        const f = await begin({
          ...retained,
          ...(evidence === "Activity" ? {} : { host: { activity: undefined } }),
        });
        // The crash window: core published job.json, the host row never committed.
        f.db.exec(`CREATE TEMP TRIGGER lose_job AFTER INSERT ON compute_hosted_jobs BEGIN
          DELETE FROM compute_hosted_jobs WHERE job_id = NEW.job_id; END`);
        const id = await start(f, "running");
        if (evidence !== "marker") f.db.exec("DELETE FROM compute_unfinished_jobs");
        const first = await restart(f, evidence === "Activity" ? {} : { activity: undefined });
        await untilReported(first, id);
        expect(first.host.recoveryStatus().firstCause, "OPEN_JOB_STAYS_HELD").toMatchObject({
          site: "visit",
          errorClass: "AdmissionMissing",
        });
        expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
        first.tick(60_000);
        expect(await shellReconcile(f, true)).toMatchObject({
          visited: [{ id, cleanup: "retained" }],
        });
        const record = recordOf(f, id);
        expect(record.reservation.settled).toBe(true);
        expect(record.cost.actual).toMatchObject({ coverage: "complete" });
        const requests = f.fake.requests.length;
        const next = reboot
          ? await restart(first, evidence === "Activity" ? {} : { activity: undefined })
          : first;
        await visit(next);
        expect(next.host.recoveryStatus(), "SHELL_FINISHED_RECOVERS").toEqual(settled);
        expect(pending(f)).toBe(0);
        expect(next.host.status().openJobs).toBe(0);
        expect(reservation(f, id), "RECORDED_PRICE_KEPT").toEqual({
          status: "settled",
          actual_usd: record.cost.actual.usd,
        });
        expect(f.fake.requests, "LOCAL_SETTLEMENT_ONLY").toHaveLength(requests);
        if (evidence === "Activity") {
          expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
            outcome: "success",
            attrs: { "brain.compute.cleanup": "retained", "brain.compute.stuck": false },
          });
          expect(f.store.runRollup!(`compute:${id}`)?.costUsd).toBe(record.cost.actual.usd);
        }
        expect(recordOf(f, id), "RECORD_UNCHANGED").toEqual(record);
      });

  test("a run that never reached Activity is recorded from the finished job", async () => {
    const f = await begin({ ...retained, host: { activity: undefined } });
    const id = await start(f, "running");
    f.db.exec("DELETE FROM compute_hosted_jobs");
    f.tick(60_000);
    await shellReconcile(f, true);
    const next = await restart(f, {
      activity: { store: f.store, stream: { pump() {} } as never, governance: async () => {} },
    });
    await visit(next);
    const { cost } = recordOf(f, id);
    expect(f.store.runRollup!(`compute:${id}`), "MISSING_RUN_RECORDED").toMatchObject({
      outcome: "success",
      costUsd: cost.actual.usd,
      principalId: "odysseus",
      sessionId: "sess-ogygia",
    });
    expect(next.host.recoveryStatus()).toEqual(settled);
    expect(pending(f)).toBe(0);
  });

  for (const [damage, change] of [
    ["no verified release", (r: any) => (r.cleanup.state = "release_failed")],
    ["a pending release", (r: any) => (r.cleanup.state = "pending")],
    ["an open settlement intent", (r: any) => (r.reservation.settlementPending = true)],
    ["no settlement", (r: any) => (r.reservation.settled = false)],
    ["a different end", (r: any) => (r.terminal.state = "failed")],
    ["another turn", (r: any) => (r.caller.turn = "t-aeaea")],
    ["another conversation", (r: any) => (r.caller.session = "sess-aeaea")],
    ["another amount", (r: any) => (r.reservation.usd = 0.1)],
    ["another job", (r: any) => (r.id = "job_calypso")],
  ] as const)
    test(`a record with ${damage} proves nothing and stays held`, async () => {
      const f = await begin(retained);
      const id = await start(f, "running");
      f.db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM compute_hosted_jobs;
        DELETE FROM compute_hosted_jobs`);
      f.tick(60_000);
      await shellReconcile(f, true);
      const good = readFileSync(pathOf(f, id), "utf8");
      edit(f, id, change);
      const requests = f.fake.requests.length;
      await untilReported(f, id);
      expect(reservation(f, id), "UNPROVEN_RECORD_HELD").toEqual({
        status: "active",
        actual_usd: null,
      });
      expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
      expect(f.fake.requests).toHaveLength(requests);
      writeFileSync(pathOf(f, id), good);
      await visit(f);
      expect(f.host.recoveryStatus()).toEqual(settled);
      expect(reservation(f, id).status).toBe("settled");
    });

  for (const [site, write] of [
    ["observation", "INSERT ON compute_unfinished_jobs"],
    ["budget", "UPDATE OF status ON compute_budget_reservations"],
    ["activity", "INSERT ON activity_run_rollups"],
    ["host", "DELETE ON compute_unfinished_jobs"],
  ] as const)
    test(`a suppressed ${site} write keeps the retry open across a restart`, async () => {
      const f = await begin(retained);
      const id = await start(f, "running");
      f.db.exec("DELETE FROM compute_hosted_jobs");
      if (site === "observation") f.db.exec("DELETE FROM compute_unfinished_jobs");
      f.tick(60_000);
      await shellReconcile(f, true);
      const requests = f.fake.requests.length;
      f.db.exec(`CREATE TRIGGER blocked BEFORE ${write} BEGIN SELECT RAISE(IGNORE); END`);
      // The ledger alone must not end the retries of a job without a row.
      let next = await restart(f);
      await untilReported(next, id);
      expect(next.host.recoveryStatus().firstCause, "UNBOUND_WRITE_REPORTED").toMatchObject({
        site,
        errorClass: "ComputeVerificationError",
      });
      next = await restart(next);
      expect(next.host.recoveryStatus().unresolvedJobs).toBe(1);
      f.db.exec("DROP TRIGGER blocked");
      await visit(next);
      expect(next.host.recoveryStatus()).toEqual(settled);
      expect(pending(f)).toBe(0);
      expect(f.store.runRollup!(`compute:${id}`)?.outcome).toBe("success");
      expect(reservation(f, id)).toEqual({
        status: "settled",
        actual_usd: recordOf(f, id).cost.actual.usd,
      });
      expect(f.fake.requests).toHaveLength(requests);
    });

  test("a damaged admission also takes a finished record, only for its own job", async () => {
    const f = await begin(retained);
    const id = await start(f, "running");
    f.db.exec("UPDATE compute_hosted_jobs SET instance_config = '{'");
    f.tick(60_000);
    await shellReconcile(f, true);
    const good = readFileSync(pathOf(f, id), "utf8");
    edit(f, id, (r) => (r.caller.principal = "eurylochus"));
    const requests = f.fake.requests.length;
    await untilReported(f, id);
    expect(f.host.recoveryStatus().firstCause, "OTHER_IDENTITY_HELD").toMatchObject({
      errorClass: "AdmissionUnreadable",
    });
    expect(hostRow(f, id)).toEqual({ settled_at: null });
    writeFileSync(pathOf(f, id), good);
    await visit(f);
    expect(hostRow(f, id), "DAMAGED_ADMISSION_RECOVERS").toEqual({ settled_at: now });
    expect(f.host.recoveryStatus()).toEqual(settled);
    expect(reservation(f, id)).toEqual({
      status: "settled",
      actual_usd: JSON.parse(good).cost.actual.usd,
    });
    expect(f.fake.requests).toHaveLength(requests);
  });

  test("the owner can end an uncertain job without its row; its sandbox still waits for release", async () => {
    const f = await begin();
    const id = await start(f);
    f.db.exec("DELETE FROM compute_hosted_jobs");
    const { asked, accept } = owner();
    expect(await f.host.abandon(id, accept), "NOT_YET_REPORTED").toBe("unknown");
    await untilReported(f, id);
    const requests = f.fake.requests.length;
    expect(await f.host.abandon(id, async () => false), "OWNER_ONLY").toBe("conflict");
    expect(recordOf(f, id).state).toBe("uncertain");
    expect(await f.host.abandon(id, accept), "UNBOUND_OWNER_DECISION").toMatchObject({
      state: "releasing",
      settled: false,
    });
    expect(asked).toEqual(["uncertain"]);
    // The host holds no admission to call the provider under.
    expect(f.fake.requests).toHaveLength(requests);
    expect(f.fake.liveSandboxes()).toBe(1);
    expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
    await visit(f);
    expect(f.host.recoveryStatus().unresolvedJobs).toBe(1);
    await shellReconcile(f);
    expect(f.fake.liveSandboxes()).toBe(0);
    await visit(f);
    expect(f.host.recoveryStatus()).toEqual(settled);
    expect(reservation(f, id), "ABANDONED_STAYS_UNPRICED").toEqual({
      status: "settled",
      actual_usd: null,
    });
    expect(totals(f)).toEqual([0.6, 0.6, 0.6]);
    expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
      outcome: "error",
      attrs: { "brain.compute.cleanup": "released", "brain.compute.cost_coverage": "unknown" },
    });
  });
});

describe("the owner accepts a permanently lost record", () => {
  for (const row of [true, false])
    for (const activity of [true, false])
      test(`the job ends at unknown cost with cleanup unknown (row=${row}, Activity=${activity})`, async () => {
        const f = await begin(activity ? {} : { host: { activity: undefined } });
        const id = await start(f);
        if (!row) f.db.exec("DELETE FROM compute_hosted_jobs");
        lose(f, id);
        const { asked, accept } = owner();
        expect(await f.host.abandon(id, accept, true), "LOSS_NOT_ESTABLISHED").toBe(
          row ? "conflict" : "unknown",
        );
        await untilReported(f, id);
        expect(f.host.recoveryStatus().firstCause).toMatchObject({
          site: "visit",
          errorClass: "JobRecordMissing",
        });
        const requests = f.fake.requests.length;
        expect(await f.host.abandon(id, accept), "LOSS_NEEDS_ACKNOWLEDGEMENT").toBe("record_lost");
        expect(asked, "NO_DECISION_YET").toEqual([]);
        expect(await f.host.abandon(id, async () => false, true)).toBe("conflict");
        expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
        expect(await f.host.abandon(id, accept, true), "OWNER_ENDS_LOST_JOB").toEqual({
          jobId: id,
          state: "abandoned",
          cleanup: "unknown",
          settled: true,
        });
        expect(asked).toEqual(["lost_record"]);
        expect(f.host.recoveryStatus()).toEqual(settled);
        expect(f.host.status().openJobs).toBe(0);
        expect(pending(f)).toBe(0);
        if (row) expect(hostRow(f, id)).toEqual({ settled_at: now });
        expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
        // Unknown is never free: the admitted amount still counts.
        expect(totals(f), "LOST_CHARGE_COUNTS").toEqual([0.6, 0.6, 0.6]);
        if (activity) {
          expect(f.store.getSpan(`compute:${id}`), "NO_INVENTED_RELEASE").toMatchObject({
            outcome: "error",
            attrs: {
              "brain.compute.cleanup": "unknown",
              "brain.compute.stuck": false,
              "brain.compute.cost_coverage": "unknown",
            },
          });
          expect(f.store.runRollup!(`compute:${id}`)?.costUsd).toBeNull();
        }
        expect(f.fake.requests, "NO_PROVIDER_CALL").toHaveLength(requests);
        expect(f.fake.liveSandboxes()).toBe(1);
        expect(await f.host.abandon(id, accept, true)).toBe(row ? "conflict" : "unknown");
        expect(asked).toHaveLength(1);
      });

  for (const [site, write] of [
    ["budget", "UPDATE OF status ON compute_budget_reservations"],
    ["activity", "INSERT ON activity_run_rollups"],
    ["host", "UPDATE OF settled_at ON compute_hosted_jobs"],
  ] as const)
    test(`a suppressed ${site} write retries after a restart without asking again`, async () => {
      const f = await begin();
      const id = await start(f);
      lose(f, id);
      await untilReported(f, id);
      const requests = f.fake.requests.length;
      f.db.exec(`CREATE TRIGGER blocked BEFORE ${write} BEGIN SELECT RAISE(IGNORE); END`);
      const { asked, accept } = owner();
      expect(await f.host.abandon(id, accept, true), "LOSS_SETTLEMENT_PENDING").toMatchObject({
        cleanup: "unknown",
        settled: false,
      });
      const next = await restart(f);
      expect(next.host.recoveryStatus().unresolvedJobs).toBe(1);
      f.db.exec("DROP TRIGGER blocked");
      await visit(next);
      expect(next.host.recoveryStatus(), "ACCEPTED_LOSS_DURABLE").toEqual(settled);
      expect(hostRow(f, id)).toEqual({ settled_at: now });
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(f.store.runRollup!(`compute:${id}`)?.outcome).toBe("error");
      expect(asked).toHaveLength(1);
      expect(f.fake.requests).toHaveLength(requests);
    });

  test("a decision the database did not keep is not a decision", async () => {
    const f = await begin();
    const id = await start(f);
    lose(f, id);
    await untilReported(f, id);
    f.db.exec(`CREATE TRIGGER blocked BEFORE INSERT ON compute_accepted_losses
      BEGIN SELECT RAISE(IGNORE); END`);
    await expect(f.host.abandon(id, owner().accept, true)).rejects.toThrow(
      "Missing accepted compute loss",
    );
    expect(reservation(f, id), "UNSAVED_DECISION_SETTLES_NOTHING").toEqual({
      status: "active",
      actual_usd: null,
    });
  });

  test("a record that returns withdraws the acceptance and is released normally", async () => {
    const f = await begin();
    const id = await start(f);
    lose(f, id);
    await untilReported(f, id);
    f.db.exec(`CREATE TRIGGER blocked BEFORE UPDATE OF status ON compute_budget_reservations
      BEGIN SELECT RAISE(IGNORE); END`);
    const { asked, accept } = owner();
    expect(await f.host.abandon(id, accept, true)).toMatchObject({ settled: false });
    f.db.exec("DROP TRIGGER blocked");
    restore(f, id);
    await visit(f);
    expect(hostRow(f, id), "RETURNED_RECORD_DECIDES").toEqual({ settled_at: null });
    expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
    // The earlier acceptance does not cover a later loss.
    lose(f, id);
    await visit(f);
    expect(hostRow(f, id), "NEW_LOSS_NEEDS_NEW_DECISION").toEqual({ settled_at: null });
    restore(f, id);
    await visit(f);
    expect(await f.host.abandon(id, accept)).toMatchObject({ cleanup: "released", settled: true });
    expect(asked).toEqual(["lost_record", "uncertain"]);
    expect(f.fake.liveSandboxes()).toBe(0);
  });

  test("a price and an end committed before the loss both stand", async () => {
    const f = await begin(retained);
    const id = await start(f, "running");
    f.db.exec(`CREATE TRIGGER blocked BEFORE UPDATE OF settled_at ON compute_hosted_jobs
      BEGIN SELECT RAISE(IGNORE); END`);
    f.tick(60_000);
    await untilReported(f, id);
    const before = f.store.getSpan(`compute:${id}`);
    expect(before?.outcome).toBe("success");
    const charge = reservation(f, id);
    expect(charge).toEqual({ status: "settled", actual_usd: expect.any(Number) });
    lose(f, id);
    f.db.exec("DROP TRIGGER blocked");
    await visit(f);
    expect(hostRow(f, id)).toEqual({ settled_at: null });
    expect(await f.host.abandon(id, owner().accept, true)).toMatchObject({
      cleanup: "retained",
      settled: true,
    });
    expect(f.store.getSpan(`compute:${id}`), "COMMITTED_END_STANDS").toEqual(before);
    expect(reservation(f, id), "COMMITTED_PRICE_STANDS").toEqual(charge);
    expect(hostRow(f, id)).toEqual({ settled_at: now });
  });

  test("a run swept before the loss keeps its interruption", async () => {
    const f = await begin();
    const id = await start(f);
    const sweep = createActivityStore(f.db, { writer: "after-restart" });
    expect(sweep.sweepStale(60_000, Date.now() + 120_000)).toBe(1);
    lose(f, id);
    await untilReported(f, id);
    expect(await f.host.abandon(id, owner().accept, true)).toMatchObject({ settled: true });
    expect(f.store.getSpan(`compute:${id}`)?.outcome, "INTERRUPTION_KEPT").toBe("interrupted");
    expect(
      f.store.snapshotRun(`compute:${id}`)?.events.find((e) => e.eventType === "compute_settlement")
        ?.payload,
    ).toMatchObject({ state: "abandoned", cleanup: "unknown", actualUsd: null });
  });

  for (const row of [true, false])
    for (const damage of ["a directory", "cut short", "another job"] as const)
      test(`a record that is ${damage} is not lost until the owner moves it aside (row=${row})`, async () => {
        const f = await begin();
        const id = await start(f);
        if (!row) f.db.exec("DELETE FROM compute_hosted_jobs");
        const text = readFileSync(pathOf(f, id), "utf8");
        if (damage === "a directory") {
          lose(f, id);
          mkdirSync(pathOf(f, id));
        } else if (damage === "cut short") writeFileSync(pathOf(f, id), text.slice(0, 80));
        else edit(f, id, (r) => (r.caller.session = "sess-aeaea"));
        await untilReported(f, id);
        const { asked, accept } = owner();
        for (const acknowledge of [false, true])
          expect(await f.host.abandon(id, accept, acknowledge), "DAMAGED_IS_NOT_LOST").toBe(
            "record_unusable",
          );
        expect(asked).toEqual([]);
        expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
        if (damage === "a directory") rmdirSync(pathOf(f, id));
        else lose(f, id);
        expect(await f.host.abandon(id, accept, true), "MOVED_ASIDE_CAN_END").toMatchObject({
          cleanup: "unknown",
          settled: true,
        });
        expect(asked).toEqual(["lost_record"]);
      });

  test("a record the host cannot look for is not lost", async () => {
    const f = await begin();
    const id = await start(f);
    const dir = dirname(pathOf(f, id));
    renameSync(dir, dir + ".saved");
    writeFileSync(dir, "");
    await untilReported(f, id);
    expect(f.host.recoveryStatus().firstCause, "UNSEARCHABLE_IS_NOT_ABSENT").toMatchObject({
      errorClass: "Error",
      errorCode: "ENOTDIR",
    });
    const { asked, accept } = owner();
    await expect(f.host.abandon(id, accept, true)).rejects.toThrow();
    expect(asked).toEqual([]);
    expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
    rmSync(dir);
    renameSync(dir + ".saved", dir);
    await visit(f);
    expect(await f.host.abandon(id, accept)).toMatchObject({ cleanup: "released", settled: true });
  });

  test("one lost record leaves the other jobs running", async () => {
    const f = await begin();
    const id = await start(f);
    const other = await start(f, "running");
    lose(f, id);
    await visit(f);
    f.tick(60_000);
    await visit(f);
    expect(f.host.recoveryStatus()).toMatchObject({
      unresolvedJobs: 1,
      firstCause: { jobId: id },
    });
    expect(hostRow(f, other), "OTHER_JOB_CONTINUES").toEqual({ settled_at: now });
    expect(reservation(f, other).status).toBe("settled");
  });
});

describe("a cause names its kind of failure and nothing else", () => {
  const thrown = (message: string, props: Record<string, unknown> = {}) =>
    Object.assign(new Error(message), props);
  for (const [name, error, kind] of [
    ["a plain error", thrown(SENTINEL), ["Error", null]],
    ["a permission error", thrown(SENTINEL, { code: "EACCES" }), ["Error", "EACCES"]],
    [
      "a locked database",
      thrown(SENTINEL, { name: "SQLiteError", code: "SQLITE_BUSY_SNAPSHOT" }),
      ["SQLiteError", "SQLITE_BUSY"],
    ],
    ["a secret name and code", thrown("x", { name: SENTINEL, code: SENTINEL }), ["unknown", null]],
    [
      "a code that only starts like a known one",
      thrown("x", { code: `SQLITE_${SENTINEL.toUpperCase()}` }),
      ["Error", null],
    ],
    ["a thrown string", SENTINEL, ["unknown", null]],
    ["nothing", undefined, ["unknown", null]],
    [
      "a hostile object",
      new Proxy(
        {},
        {
          get: () => {
            throw new Error(SENTINEL);
          },
        },
      ),
      ["unknown", null],
    ],
  ] as const)
    test(`${name} reads as ${kind[0]}/${kind[1]}`, () => {
      const [errorClass, errorCode] = kind;
      expect(computeFailureKind(error)).toEqual({ errorClass, errorCode });
      const failure = new ComputeSettlementError("budget", { error });
      expect(failure).toMatchObject({ site: "budget", errorClass, errorCode });
      expect(Bun.inspect(failure) + JSON.stringify(failure)).not.toContain(SENTINEL);
    });

  for (const [name, expected, breakIt] of [
    [
      "a locked database",
      { site: "budget", errorClass: "SQLiteError", errorCode: "SQLITE_BUSY" },
      (f: Fixture) => {
        f.budgets.compute.settle = async () => {
          throw thrown(SENTINEL, { name: "SQLiteError", code: "SQLITE_BUSY" });
        };
      },
    ],
    [
      "an unwritable record",
      { site: "visit", errorClass: "Error", errorCode: "EACCES" },
      (f: Fixture, id: string) => {
        broken.publish = pathOf(f, id);
      },
    ],
    [
      "a failed readback",
      { site: "budget", errorClass: "ComputeVerificationError", errorCode: null },
      (f: Fixture) =>
        void f.db
          .exec(`CREATE TRIGGER blocked BEFORE UPDATE OF status ON compute_budget_reservations
          BEGIN SELECT RAISE(IGNORE); END`),
    ],
  ] as const)
    test(`${name} is told apart in the ledger, the log, Activity and owner status`, async () => {
      const logs: unknown[] = [];
      broken.publish = null;
      const f = await begin({
        host: { log: { enabled: () => true, emit: (record: unknown) => void logs.push(record) } },
        beforePublish(path) {
          if (path === broken.publish) throw thrown(SENTINEL, { code: "EACCES" });
        },
      });
      const id = await start(f, "running");
      breakIt(f, id);
      f.tick(60_000);
      await untilReported(f, id);
      const cause = f.host.recoveryStatus().firstCause;
      expect(cause, "CAUSE_KIND").toMatchObject({ jobId: id, ...expected });
      const events = f.store
        .snapshotRun(`compute:${id}`)
        ?.events.filter((e) => e.eventType === "compute_settlement_failed");
      expect(events, "ACTIVITY_CAUSE_KIND").toEqual([expect.objectContaining({ payload: cause })]);
      const entry = logs.find((l) => JSON.stringify(l).includes("slow reconciliation")) as {
        attributes: Record<string, unknown>;
      };
      expect(entry.attributes.errorClass, "LOG_CAUSE_KIND").toBe(expected.errorClass);
      expect(entry.attributes.errorCode ?? null).toBe(expected.errorCode);
      const saved = f.db.query("SELECT * FROM compute_settlement_failures").all();
      expect(JSON.stringify([cause, events, logs, saved]), "NO_ERROR_TEXT").not.toContain(SENTINEL);
      const next = await restart(f, {}, false);
      expect(next.host.recoveryStatus().firstCause, "CAUSE_KIND_DURABLE").toEqual(cause);
      broken.publish = null;
    });

  for (const [name, errorClass] of [
    ["credential", "ComputeCredentialError"],
    ["release", "ReleaseFailed"],
  ] as const)
    test(`a failed ${name} has its own category`, async () => {
      let refuse = false;
      const f = await begin({
        host: {
          credential: () => {
            if (refuse) throw new Error(SENTINEL);
            return SENTINEL;
          },
        },
      });
      const id = await start(f, "running");
      f.tick(60_000);
      if (name === "credential") refuse = true;
      else f.fake.failNext("delete", { status: 403, code: "forbidden" }, 10);
      await untilReported(f, id);
      expect(f.host.recoveryStatus().firstCause, "OWN_CATEGORY").toMatchObject({
        site: "visit",
        errorClass,
      });
    });

  test("a cause saved before the kind was kept reads as unknown", async () => {
    const f = await begin();
    const id = await start(f);
    f.db
      .query(
        "INSERT INTO compute_settlement_failures(job_id, site, failed_at) VALUES (?, 'visit', 1)",
      )
      .run(id);
    expect(f.host.recoveryStatus().firstCause, "OLD_CAUSE_UNKNOWN").toMatchObject({
      errorClass: "unknown",
      errorCode: null,
    });
  });
});

const broken: { publish: string | null } = { publish: null };
