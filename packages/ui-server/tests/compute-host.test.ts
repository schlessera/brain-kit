/**
 * Hosted external compute admission (#3108) against a fake Boat: identity
 * from the host, per-use approval that is never remembered and never asked
 * of a turn that cannot answer, data-to-provider and mask refusals before any
 * export, credentials that stay on the host, atomic budget and slot
 * reservation, unknown accounting, cancellation, restart and uncertain
 * outcomes in Activity. Keyless, offline, disposable state.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { until } from "../../../tests/helpers/until";
import type { ComputeToolResult } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  privateStateRefusalOf,
  WorkerPrivateStateError,
} from "@schlessera/brain-host-runtime/internal";

import { createBoatProvider } from "../../compute-boat/src/provider.js";
import type { ComputeHostOptions } from "../src/brain/compute-host.js";
import { createActivityStore, summarizeRollups } from "../src/activity/store.js";
import { resolveComputeConfig } from "../src/config/env.js";
import { computeFixture, SENTINEL, summary } from "./helpers/compute-host-fixture.js";

type Fixture = ReturnType<typeof computeFixture>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});
const fixture = (options: Parameters<typeof computeFixture>[0] = {}) => {
  const f = computeFixture(options);
  fixtures.push(f);
  return f;
};

function restart(f: Fixture, host: Partial<ComputeHostOptions> = {}) {
  const second = computeFixture({
    db: f.db,
    dirs: { base: f.base, brain: f.brain, state: f.state },
    vendor: { fake: f.fake, clock: f.vendorClock },
    host: { driver: { initialDelayMs: 60_000 }, ...host },
  });
  fixtures.unshift(second);
  return second;
}

const ok = <T extends ComputeToolResult>(result: T) => {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`);
  return result as Extract<T, { ok: true }> & {
    job: {
      id: string;
      state: string;
      cleanup: { state: string };
      cost: { estimate: { usd: number | null } };
    };
  };
};
const code = (result: ComputeToolResult) => (result.ok ? "ok" : result.error.code);
const run = (input: Record<string, unknown> = {}) => ({
  tool: "brain_compute_run" as const,
  input: { provider: "boat-small", argv: ["exit", "0"], ...input } as never,
  toolUseId: "toolu_ithaca",
});
const job = (
  tool: "brain_compute_status" | "brain_compute_cancel" | "brain_compute_collect",
  id: string,
) => ({ tool, input: { job: id } });

async function awaitComputeStatus(check: () => Promise<boolean>, what: string, ms = 5_000) {
  const end = Date.now() + watchdogMs(ms);
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

describe("identity comes from the host", () => {
  test("a run records the turn's principal, session and turn; another conversation cannot address the job", async () => {
    const f = fixture();
    await f.begin("t-1");
    const started = ok(await f.host.forTurn(f.turn("t-1"))(run()));
    const row = f.db
      .query(
        "SELECT principal_id, session_id, turn_id, tool_use_id FROM compute_hosted_jobs WHERE job_id = ?",
      )
      .get(started.job.id);
    expect(row, "HOSTED_CALLER_FROM_TURN").toEqual({
      principal_id: "odysseus",
      session_id: "sess-ogygia",
      turn_id: "t-1",
      tool_use_id: "toolu_ithaca",
    });
    // A later turn of the same conversation may collect it.
    await f.begin("t-2");
    expect(
      code(await f.host.forTurn(f.turn("t-2"))(job("brain_compute_status", started.job.id))),
      "LATER_TURN_SAME_SESSION",
    ).toBe("ok");
    // Another conversation, or another principal, sees no such job.
    expect(
      code(
        await f.host.forTurn(f.turn("t-3", { sessionId: () => "sess-aeaea" }))(
          job("brain_compute_status", started.job.id),
        ),
      ),
      "OTHER_SESSION_JOB_UNKNOWN",
    ).toBe("job_unknown");
    expect(
      code(
        await f.host.forTurn(
          f.turn("t-4", { principalId: "eurylochus", sessionId: () => "sess-aeaea" }),
        )(job("brain_compute_cancel", started.job.id)),
      ),
      "OTHER_PRINCIPAL_JOB_UNKNOWN",
    ).toBe("job_unknown");
  });

  test("a re-login in the same conversation reaches its jobs, and the change of principal is recorded on the run", async () => {
    const f = fixture();
    await f.begin("t-1");
    const started = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })));
    await f.begin("t-2");
    // The host authorized this principal for the conversation; the job is the conversation's (ruling R7).
    expect(
      code(
        await f.host.forTurn(f.turn("t-2", { principalId: "odysseus-relogin" }))(
          job("brain_compute_status", started.job.id),
        ),
      ),
      "RELOGIN_SAME_SESSION_REACHES_JOB",
    ).toBe("ok");
    const events = f.store
      .snapshotRun(`compute:${started.job.id}`)!
      .events.filter((event) => event.eventType === "compute_principal");
    expect(
      events.map((event) => event.payload),
      "PRINCIPAL_CHANGE_RECORDED",
    ).toEqual([
      {
        owner: "odysseus",
        principal: "odysseus-relogin",
        turn: "t-2",
        tool: "brain_compute_status",
      },
    ]);
    expect(
      code(
        await f.host.forTurn(
          f.turn("t-3", { principalId: "odysseus-relogin", sessionId: () => "sess-aeaea" }),
        )(job("brain_compute_collect", started.job.id)),
      ),
      "RELOGIN_OTHER_SESSION_UNKNOWN",
    ).toBe("job_unknown");
  });

  test("a turn revoked while its card was open is refused under the admission lock, with nothing reserved", async () => {
    const f = fixture();
    await f.begin("t-1");
    let current = true;
    const turn = f.turn("t-1", {
      isCurrent: () => current,
      decide: () => {
        current = false;
        return { behavior: "allow" };
      },
    });
    expect(code(await f.host.forTurn(turn)(run())), "RECHECK_AFTER_CARD_REFUSES").toBe(
      "policy_denied",
    );
    expect({
      reserved: (
        f.db.query("SELECT COUNT(*) AS n FROM compute_budget_reservations").get() as { n: number }
      ).n,
      created: f.fake.created(),
    }).toEqual({ reserved: 0, created: 0 });
  });

  test("a turn without a session yet, or no longer current, is refused before anything is read", async () => {
    const f = fixture();
    expect(code(await f.host.forTurn(f.turn("t-1", { sessionId: () => undefined }))(run()))).toBe(
      "policy_denied",
    );
    expect(
      code(await f.host.forTurn(f.turn("t-1", { isCurrent: () => false }))(run())),
      "REVOKED_TURN_REFUSED",
    ).toBe("policy_denied");
    expect(f.reads).toEqual([]);
  });
});

describe("approval", () => {
  test("a typed turn approves each run on a command card that names everything sent and no secret", async () => {
    const f = fixture();
    await f.begin("t-1");
    ok(
      await f.host.forTurn(f.turn("t-1"))(
        run({
          source: ["notes/raft.md"],
          env: { VOYAGE: "ithaca" },
          artifacts: [{ path: "out/log.txt", max_bytes: 1024 }],
        }),
      ),
    );
    expect(f.cards, "APPROVAL_CARD_SHOWN").toHaveLength(1);
    const card = f.cards[0]!.request;
    expect(card, "APPROVAL_CARD_KIND_COMMAND").toMatchObject({
      kind: "command",
      toolName: "mcp__brain-ui__brain_compute_run",
      toolUseId: "toolu_ithaca",
    });
    expect(card.input).toMatchObject({
      instance: "boat-small",
      provider: "boat",
      lease_seconds: 3600,
      estimate: "unknown (no hourly ceiling configured)",
      argv: ["exit", "0"],
      env_names: ["VOYAGE"],
      source: { files: [{ path: "notes/raft.md" }] },
    });
    expect(JSON.stringify(card)).not.toContain(SENTINEL);
    expect(
      f.governance
        .filter((event) => event.kind === "outward_action")
        .map((event) => event.payload as { action: string; decision: string; target: string }),
      "OUTWARD_ACTION_RECORDED",
    ).toEqual([
      expect.objectContaining({
        action: "compute_run",
        decision: "approved",
        target: "boat-small",
      }),
    ]);
    // Never remembered: the next run asks again.
    ok(await f.host.forTurn(f.turn("t-1"))(run()));
    expect(f.cards, "APPROVAL_PER_USE").toHaveLength(2);
  });

  test("a denied or edited card refuses and allocates nothing", async () => {
    const f = fixture();
    await f.begin("t-1");
    expect(
      code(
        await f.host.forTurn(
          f.turn("t-1", { decide: () => ({ behavior: "deny", message: "Not today" }) }),
        )(run()),
      ),
      "DENIED_CARD",
    ).toBe("policy_denied");
    expect(
      code(
        await f.host.forTurn(
          f.turn("t-1", {
            decide: () => ({ behavior: "allow", updatedInput: { argv: ["exit", "1"] } }),
          }),
        )(run()),
      ),
      "EDITED_CARD_REFUSED",
    ).toBe("policy_denied");
    expect(f.fake.created(), "NOTHING_ALLOCATED_AFTER_DENIAL").toBe(0);
    expect(
      f.governance
        .filter((event) => event.kind === "outward_action")
        .map((event) => (event.payload as { decision: string }).decision),
    ).toEqual(["declined", "declined"]);
  });

  test("voice, a turn without a grant surface, and a turn with no client are refused without a card", async () => {
    const f = fixture();
    await f.begin("t-1");
    for (const [label, turn] of [
      ["voice", f.turn("t-1", { posture: "voice", noGrantSurface: true })],
      ["no grant surface", f.turn("t-1", { noGrantSurface: true })],
      ["no client", f.turn("t-1", { hasClient: () => false })],
    ] as const) {
      expect(code(await f.host.forTurn(turn)(run())), `NO_PROMPT_${label}`).toBe(
        "approval_required",
      );
    }
    expect(f.cards, "NO_CARD_SHOWN").toHaveLength(0);
    expect(f.fake.created()).toBe(0);
    expect(
      f.governance
        .filter((event) => event.kind === "outward_action")
        .map((event) => (event.payload as { decision: string }).decision),
    ).toEqual(["refused", "refused", "refused"]);
  });

  test("a plan shows what a run would get and never shows a card", async () => {
    const f = fixture();
    expect(
      ok(
        await f.host.forTurn(f.turn("t-1"))({
          tool: "brain_compute_plan",
          input: { provider: "boat-small", argv: ["true"], source: ["notes/raft.md"] },
        }),
      ),
    ).toMatchObject({ plan: { instance: "boat-small" } });
    expect(
      code(
        await f.host.forTurn(f.turn("t-1", { posture: "voice", noGrantSurface: true }))({
          tool: "brain_compute_plan",
          input: { provider: "boat-small", argv: ["true"] },
        }),
      ),
    ).toBe("approval_required");
    expect(f.cards).toHaveLength(0);
  });
});

describe("data routing before export", () => {
  test("a masked folder, a .env file and a Tier A path are refused as sources before any allocation", async () => {
    const f = fixture();
    await f.begin("t-1");
    const refused: unknown[] = [];
    const maskGuard = {
      assert(tool: string, paths: readonly string[]) {
        const hit = paths.find((path) => path === "health" || path.startsWith("health/"));
        if (hit) {
          refused.push({ tool, hit });
          throw Object.assign(
            new (require("../src/brain/provider-mask-refusal.js").ProviderMaskRefusedError)({
              tool,
              path: hit,
              rule: { list: "providers", index: 0, pattern: "health/**" },
            }),
          );
        }
      },
    };
    const turn = f.turn("t-1", { maskGuard });
    expect(
      code(await f.host.forTurn(turn)(run({ source: ["health/sea-sickness.md"] }))),
      "MASKED_SOURCE_REFUSED",
    ).toBe("source_refused");
    expect(refused).toEqual([
      { tool: "mcp__brain-ui__brain_compute_run", hit: "health/sea-sickness.md" },
    ]);
    expect(code(await f.host.forTurn(turn)(run({ source: [".env"] }))), "ENV_SOURCE_REFUSED").toBe(
      "source_refused",
    );
    expect(
      code(await f.host.forTurn(turn)(run({ source: ["context/policies/governance.md"] }))),
      "TIER_A_SOURCE_REFUSED",
    ).toBe("source_refused");
    expect(code(await f.host.forTurn(turn)(run({ cwd: "health" }))), "MASKED_CWD_REFUSED").toBe(
      "source_refused",
    );
    expect({ cards: f.cards.length, created: f.fake.created() }).toEqual({ cards: 0, created: 0 });
  });

  test("the turn's frozen provider rules apply with the instance as recipient", async () => {
    const f = fixture();
    await f.begin("t-1");
    const turn = f.turn("t-1", {
      policy: {
        providers: [{ paths: ["notes/**"], allow: ["boat-large"] }],
        protect: [],
        release: [],
      } as never,
    });
    expect(
      code(await f.host.forTurn(turn)(run({ source: ["notes/raft.md"] }))),
      "FROZEN_PROVIDER_RULE",
    ).toBe("policy_denied");
    expect(f.fake.created()).toBe(0);
  });
});

describe("credentials stay on the host", () => {
  test("the bound credential reaches the vendor request only: not the records, results, card or governance", async () => {
    const f = fixture();
    await f.begin("t-1");
    const compute = f.host.forTurn(f.turn("t-1"));
    const started = ok(await compute(run({ argv: ["printenv"] })));
    await awaitComputeStatus(
      async () =>
        ok(await compute(job("brain_compute_status", started.job.id))).job.state !== "running",
      "the job to end",
    );
    const collected = await compute(job("brain_compute_collect", started.job.id));
    expect(
      f.fake.requests.some((request) => request.headers.authorization?.includes(SENTINEL)),
      "VENDOR_GETS_KEY",
    ).toBe(true);
    expect(f.stateFilesContaining(SENTINEL), "NO_SECRET_IN_RECORDS").toEqual([]);
    expect(
      JSON.stringify([started, collected, f.cards, f.governance]),
      "NO_SECRET_IN_RESULTS",
    ).not.toContain(SENTINEL);
    expect(JSON.stringify(f.db.query("SELECT * FROM compute_hosted_jobs").all())).not.toContain(
      SENTINEL,
    );
  });

  test("a collect names artifacts by path and hash, never by host file", async () => {
    const f = fixture();
    await f.begin("t-1");
    const compute = f.host.forTurn(f.turn("t-1"));
    const started = ok(
      await compute(
        run({
          argv: ["write", "out/log.txt", "Ithaca in sight"],
          artifacts: [{ path: "out/log.txt" }],
        }),
      ),
    );
    await awaitComputeStatus(
      async () =>
        ok(await compute(job("brain_compute_status", started.job.id))).job.state === "succeeded",
      "the job to succeed",
    );
    const collected = ok(
      await compute(job("brain_compute_collect", started.job.id)),
    ) as unknown as { artifacts: Array<Record<string, unknown>> };
    expect(collected.artifacts, "COLLECT_HIDES_HOST_PATH").toEqual([
      expect.objectContaining({ path: "out/log.txt", status: "collected" }),
    ]);
    expect(collected.artifacts[0], "COLLECT_NO_FILE_FIELD").not.toHaveProperty("file");
    expect(JSON.stringify(collected)).not.toContain(f.state);
  });

  test("an unbound credential variable and a provider value are provider_unavailable", async () => {
    const f = fixture({
      config: summary({
        "boat-heavy": { apiKeyEnv: "BOAT_HEAVY_KEY" },
        "ithaca-host": { provider: null, byValue: true, apiKeyEnv: null },
      }),
    });
    await f.begin("t-1");
    const compute = f.host.forTurn(f.turn("t-1"));
    const unbound = await compute(run({ provider: "boat-heavy" }));
    expect(code(unbound), "UNBOUND_KEY_REFUSED").toBe("provider_unavailable");
    expect(JSON.stringify(unbound), "UNBOUND_KEY_REFUSED_BY_HOST_BINDING").toContain(
      "BRAIN_UI_COMPUTE_KEYS",
    );
    expect(code(await compute(run({ provider: "ithaca-host" }))), "PROVIDER_VALUE_REFUSED").toBe(
      "provider_unavailable",
    );
    expect({ cards: f.cards.length, created: f.fake.created() }).toEqual({ cards: 0, created: 0 });
  });

  test("a bound credential that would also reach workers turns hosted compute off, and readiness says so", async () => {
    const f = fixture({ workerEnvExtra: ["BOAT_CI_KEY"] });
    await f.host.recover();
    const status = f.host.status();
    expect(status, "LEAKED_KEY_DISABLES").toMatchObject({ enabled: false });
    expect(status.reason).toContain("BOAT_CI_KEY");
    expect(status.bindings[0]!.credentials.find((c) => c.name === "BOAT_CI_KEY")).toMatchObject({
      leakedToWorkers: true,
    });
    expect(code(await f.host.forTurn(f.turn("t-1"))(run())), "LEAKED_KEY_REFUSES_RUN").toBe(
      "compute_disabled",
    );
  });

  test("Boat's environment option is allowed on hosted runs (ruling R6)", async () => {
    const f = fixture({
      config: summary({ "boat-small": { options: { environment: "odysseus-ci" } } }),
    });
    await f.begin("t-1");
    ok(await f.host.forTurn(f.turn("t-1"))(run()));
    const create = f.fake.requests.find((request) => request.route === "create")!;
    expect(JSON.parse(create.body), "BOAT_ENVIRONMENT_ALLOWED").toMatchObject({
      environment: "odysseus-ci",
    });
  });
});

describe("budget and concurrency", () => {
  test("two concurrent runs racing for the last slot: exactly one starts", async () => {
    const f = fixture({ config: summary({ "boat-small": { maxConcurrent: 1 } }) });
    await f.begin("t-1");
    await f.begin("t-2");
    const results = await Promise.all([
      f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })),
      f.host.forTurn(f.turn("t-2"))(run({ argv: ["sleep", "600"] })),
    ]);
    expect(results.map(code).sort(), "LAST_SLOT_ONCE").toEqual(["concurrency_exhausted", "ok"]);
    expect(f.fake.created()).toBe(1);
  });

  test("two concurrent runs racing for the last budget: exactly one reserves", async () => {
    // A $1.20 reservation each against a $2 turn block in the same turn.
    const f = fixture({
      config: summary({ "boat-small": { hourlyCeilingUsd: 1.2, maxConcurrent: 5 } }),
    });
    await f.begin("t-1");
    const compute = f.host.forTurn(f.turn("t-1"));
    const results = await Promise.all([
      compute(run({ argv: ["sleep", "600"] })),
      compute(run({ argv: ["sleep", "600"] })),
    ]);
    expect(results.map(code).sort(), "LAST_BUDGET_ONCE").toEqual(["budget_exceeded", "ok"]);
    const reserved = f.db
      .query("SELECT COUNT(*) AS n, SUM(reserved_usd) AS usd FROM compute_budget_reservations")
      .get();
    expect(reserved).toEqual({ n: 1, usd: 1.2 });
    expect(f.budgets.receipt("t-1").scopes[0]!.costUsd, "RESERVATION_COUNTS").toBeCloseTo(1.2);
  });

  test("a ledger that throws refuses with accounting_unavailable; no ceiling admits with the cost unknown, never zero", async () => {
    const broken = fixture({
      host: {
        budgets: {
          compute: {
            reserve: async () => {
              throw new Error("ledger offline");
            },
            settle: async () => false,
          },
        } as never,
      },
    });
    await broken.begin("t-1");
    expect(code(await broken.host.forTurn(broken.turn("t-1"))(run())), "LEDGER_THROW_REFUSES").toBe(
      "accounting_unavailable",
    );
    expect(broken.fake.created()).toBe(0);
    const none = fixture({ budgets: false });
    expect(code(await none.host.forTurn(none.turn("t-1"))(run())), "NO_LEDGER_REFUSES").toBe(
      "accounting_unavailable",
    );

    const f = fixture();
    await f.begin("t-1");
    const admitted = await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] }));
    expect(code(admitted), "NO_CEILING_ADMITTED").toBe("ok");
    const started = ok(admitted);
    expect(started.job.cost.estimate.usd, "NO_CEILING_UNKNOWN_ESTIMATE").toBeNull();
    const turn = f.budgets.receipt("t-1").scopes[0]!;
    expect(
      { unknownRuns: turn.unknownRuns, blocked: turn.blocked },
      "UNKNOWN_COST_NOT_ZERO_NOT_BLOCKING",
    ).toEqual({ unknownRuns: 2, blocked: false });
    expect(f.db.query("SELECT reserved_usd FROM compute_budget_reservations").get()).toEqual({
      reserved_usd: null,
    });
  });

  test("a turn without a frozen budget admission is refused, not admitted unmetered", async () => {
    const f = fixture();
    expect(code(await f.host.forTurn(f.turn("t-unadmitted"))(run())), "NO_ADMISSION_REFUSES").toBe(
      "accounting_unavailable",
    );
  });
});

describe("lifecycle", () => {
  test("cancelling a turn cancels its jobs and records the cleanup; a normal end keeps them", async () => {
    const f = fixture();
    await f.begin("t-1");
    await f.begin("t-2");
    const kept = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })));
    const stopped = ok(await f.host.forTurn(f.turn("t-2"))(run({ argv: ["sleep", "600"] })));
    f.host.endTurn("t-1");
    await f.host.cancelTurn("t-2", "the turn was cancelled");
    await until(
      () => f.store.getSpan(`compute:${stopped.job.id}`)?.outcome != null,
      "the cancelled run to end",
    );
    const span = f.store.getSpan(`compute:${stopped.job.id}`)!;
    expect(
      { outcome: span.outcome, cleanup: span.attrs["brain.compute.cleanup"] },
      "ABORT_CANCELS_JOB",
    ).toEqual({ outcome: "cancelled", cleanup: "released" });
    expect(f.store.getSpan(`compute:${kept.job.id}`)!.outcome, "NORMAL_END_KEEPS_JOB").toBeNull();
    expect(f.fake.liveSandboxes()).toBe(1);
  });

  test("a restarted host reattaches an unsettled job, settles its ledger once and does not interrupt it", async () => {
    const first = fixture();
    await first.begin("t-1");
    const started = ok(await first.host.forTurn(first.turn("t-1"))(run({ argv: ["sleep", "30"] })));
    await first.host.close();
    // The job runs on while the host is away; Boat has its own remote expiry, so close cancelled nothing.
    expect(first.fake.liveSandboxes(), "CLOSE_KEEPS_REMOTE_EXPIRY_JOB").toBe(1);
    const second = computeFixture({
      db: first.db,
      dirs: { base: first.base, brain: first.brain, state: first.state },
      vendor: { fake: first.fake, clock: first.vendorClock },
    });
    fixtures.unshift(second);
    second.tick(60_000);
    await second.host.recover();
    await until(
      () => second.store.getSpan(`compute:${started.job.id}`)?.outcome != null,
      "the reattached run to settle",
    );
    expect(
      second.store.getSpan(`compute:${started.job.id}`)!.outcome,
      "REATTACHED_RUN_SUCCEEDS",
    ).toBe("success");
    const reservation = first.db
      .query("SELECT status FROM compute_budget_reservations WHERE job_id = ?")
      .get(started.job.id);
    expect(reservation, "LEDGER_SETTLED").toEqual({ status: "settled" });
    expect(await second.budgets.compute.settle(started.job.id, null), "LEDGER_SETTLES_ONCE").toBe(
      false,
    );
  });

  test("shutdown cancels the jobs whose provider has no remote expiry, and only those", async () => {
    const f = fixture();
    await f.begin("t-1");
    const started = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })));
    // The same Boat adapter, reported without remote expiry: nothing would bound it while the host is down.
    const options = f.host as unknown as { close(): Promise<void> };
    const plain = computeFixture({
      db: f.db,
      dirs: { base: f.base, brain: f.brain, state: f.state },
      vendor: { fake: f.fake, clock: f.vendorClock },
      host: {
        serviceOptions: {
          registry: {
            boat: {
              load: async () => {
                const { createBoatProvider } = await import("../../compute-boat/src/provider.js");
                const provider = createBoatProvider({
                  now: () => f.vendorClock.now,
                  sleep: async (ms) => {
                    f.vendorClock.now += ms;
                  },
                });
                return {
                  provider: {
                    ...provider,
                    capabilities: { ...provider.capabilities, remoteExpiry: false },
                  },
                  keyEnv: "BRAIN_COMPUTE_BOAT_API_KEY",
                };
              },
            },
          },
          fetch: f.fake.fetch,
          callTimeoutMs: 5_000,
          lockWaitMs: 2_000,
          clock: { now: () => f.vendorClock.now },
        },
      },
    });
    fixtures.unshift(plain);
    await options.close();
    expect(f.fake.liveSandboxes(), "REMOTE_EXPIRY_JOB_KEPT_ON_CLOSE").toBe(1);
    await plain.host.recover();
    await plain.host.close();
    expect(f.fake.liveSandboxes(), "NO_REMOTE_EXPIRY_CANCELLED_ON_CLOSE").toBe(0);
    expect(plain.store.getSpan(`compute:${started.job.id}`)!.outcome).toBe("cancelled");
  });

  test("an uncertain exec stays open and flagged stuck, and is never retried", async () => {
    const f = fixture();
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const started = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })));
    expect(started.job.state, "EXEC_UNCERTAIN").toBe("uncertain");
    await f.host.drive();
    const span = f.store.getSpan(`compute:${started.job.id}`)!;
    expect(
      { outcome: span.outcome, stuck: span.attrs["brain.compute.stuck"] },
      "UNCERTAIN_STAYS_OPEN",
    ).toEqual({ outcome: null, stuck: true });
    expect(
      f.fake.requests.filter((request) => request.route === "exec"),
      "UNCERTAIN_NOT_RETRIED",
    ).toHaveLength(1);
  });
});

describe("readiness", () => {
  test("names the state directory, its mask, each binding and the last configuration read, without a vendor call", async () => {
    const f = fixture({
      config: summary({
        "boat-small": {},
        "ithaca-host": { provider: null, byValue: true, apiKeyEnv: null },
      }),
    });
    await f.host.recover();
    await f.begin("t-1");
    await f.host.forTurn(f.turn("t-1"))({
      tool: "brain_compute_plan",
      input: { provider: "boat-small", argv: ["true"] },
    });
    const status = f.host.status();
    expect(status).toMatchObject({
      enabled: true,
      reason: null,
      core: "present",
      stateDir: f.state,
      stateMasked: true,
      bindings: [
        {
          provider: "boat",
          package: "present",
          remoteExpiry: true,
          defaultKeyEnv: "BRAIN_COMPUTE_BOAT_API_KEY",
          credentials: [
            { name: "BOAT_CI_KEY", implicit: false, present: true, leakedToWorkers: false },
            {
              name: "BRAIN_COMPUTE_BOAT_API_KEY",
              implicit: true,
              present: false,
              leakedToWorkers: false,
            },
          ],
        },
      ],
    });
    expect(status.instances, "READINESS_INSTANCES").toEqual([
      {
        id: "boat-small",
        provider: "boat",
        builtin: true,
        credential: "BOAT_CI_KEY",
        bound: true,
        present: true,
        refusal: null,
      },
      {
        id: "ithaca-host",
        provider: null,
        builtin: false,
        credential: null,
        bound: false,
        present: false,
        refusal: "provider value",
      },
    ]);
    expect(f.fake.requests, "NO_VENDOR_CALL_FOR_READINESS").toEqual([]);
  });

  test("no durable state turns hosted compute off", async () => {
    const f = fixture({ host: { stateDir: null } });
    expect(f.host.status()).toMatchObject({ enabled: false });
    expect(code(await f.host.forTurn(f.turn("t-1"))(run()))).toBe("compute_disabled");
  });
});

describe("cancellation racing admission (R7)", () => {
  test("a turn cancelled while its run reserves never allocates: the job is cancelled before any provider call", async () => {
    let f!: Fixture;
    let cancelling: Promise<void> | undefined;
    f = fixture({
      host: {
        budgets: {
          compute: {
            async reserve(
              jobId: string,
              turnId: string,
              sessionId: string | null,
              usd: number | null,
            ) {
              const reserved = await f.budgets.compute.reserve(jobId, turnId, sessionId, usd);
              // The turn is cancelled while core awaits the reservation, before the job's row exists.
              cancelling = f.host.cancelTurn("t-1", "the turn was cancelled");
              return reserved;
            },
            settle: (jobId: string, usd: number | null) => f.budgets.compute.settle(jobId, usd),
          },
        } as never,
      },
    });
    await f.begin("t-1");
    const result = await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] }));
    await cancelling;
    expect(f.fake.created(), "CANCELLED_TURN_NEVER_ALLOCATES").toBe(0);
    const started = ok(result);
    expect(started.job.state, "CANCELLED_TURN_JOB_CANCELLED").toBe("cancelled");
    expect(f.store.getSpan(`compute:${started.job.id}`)!.outcome, "CANCELLED_TURN_RUN_ENDS").toBe(
      "cancelled",
    );
    expect(
      f.db
        .query("SELECT status FROM compute_budget_reservations WHERE job_id = ?")
        .get(started.job.id),
      "CANCELLED_TURN_RESERVATION_SETTLED",
    ).toEqual({ status: "settled" });
  });

  test("a turn revoked while its run reserves never allocates either", async () => {
    let f!: Fixture;
    let current = true;
    f = fixture({
      host: {
        budgets: {
          compute: {
            async reserve(
              jobId: string,
              turnId: string,
              sessionId: string | null,
              usd: number | null,
            ) {
              const reserved = await f.budgets.compute.reserve(jobId, turnId, sessionId, usd);
              current = false;
              return reserved;
            },
            settle: (jobId: string, usd: number | null) => f.budgets.compute.settle(jobId, usd),
          },
        } as never,
      },
    });
    await f.begin("t-1");
    const result = await f.host.forTurn(f.turn("t-1", { isCurrent: () => current }))(
      run({ argv: ["sleep", "600"] }),
    );
    expect(f.fake.created(), "REVOKED_DURING_RESERVE_NEVER_ALLOCATES").toBe(0);
    expect(ok(result).job.state).toBe("cancelled");
  });

  test("cancelling a turn waits for its in-flight compute calls and cancels what they started", async () => {
    let f!: Fixture;
    let release!: () => void,
      reserving = false;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    f = fixture({
      host: {
        budgets: {
          compute: {
            async reserve(
              jobId: string,
              turnId: string,
              sessionId: string | null,
              usd: number | null,
            ) {
              reserving = true;
              await held;
              return f.budgets.compute.reserve(jobId, turnId, sessionId, usd);
            },
            settle: (jobId: string, usd: number | null) => f.budgets.compute.settle(jobId, usd),
          },
        } as never,
      },
    });
    await f.begin("t-1");
    const running = f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] }));
    await until(() => f.cards.length === 1 && reserving, "the held reservation");
    let cancelled = false;
    const cancelling = f.host.cancelTurn("t-1", "the turn was cancelled").then(() => {
      cancelled = true;
    });
    // The call is held inside its reservation, before its job row exists, so
    // cancelTurn's first sweep finds nothing and only the in-flight call can
    // keep it waiting. That sweep is in memory: one macrotask runs it out.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled, "CANCEL_WAITS_FOR_INFLIGHT_CALL").toBe(false);
    release();
    await Promise.all([running, cancelling]);
    expect(
      { created: f.fake.created(), open: f.host.status().openJobs },
      "INFLIGHT_RUN_CANCELLED",
    ).toEqual({ created: 0, open: 0 });
  });
});

describe("credential binding (R6)", () => {
  test("with BRAIN_UI_COMPUTE_KEYS unset nothing is bound, not even a built-in's default, and readiness does not change after a turn", async () => {
    const f = fixture({
      keys: {},
      config: summary({ "boat-small": { apiKeyEnv: null } }),
      credentials: { BRAIN_COMPUTE_BOAT_API_KEY: SENTINEL },
    });
    await f.host.recover();
    const before = f.host.status().bindings;
    await f.begin("t-1");
    expect(code(await f.host.forTurn(f.turn("t-1"))(run())), "UNSET_KEYS_DEFAULT_NOT_BOUND").toBe(
      "provider_unavailable",
    );
    expect({ before, after: f.host.status().bindings }, "READINESS_STABLE_FROM_BOOT").toEqual({
      before: [],
      after: [],
    });
    expect(f.fake.requests, "UNSET_KEYS_NO_VENDOR_CALL").toEqual([]);
  });

  test("BRAIN_UI_COMPUTE_KEYS lists a provider alone to bind only its default; unset binds nothing", () => {
    const keys = (value?: string) =>
      resolveComputeConfig(
        value === undefined ? {} : { BRAIN_UI_COMPUTE_KEYS: value },
        "/srv/ithaca/ui.db",
      ).keys;
    expect(keys(), "UNSET_KEYS_EMPTY").toEqual({});
    expect(keys("boat; ithaca=ITHACA_KEY,ITHACA_SPARE"), "PROVIDER_ALONE_LISTED").toEqual({
      boat: [],
      ithaca: ["ITHACA_KEY", "ITHACA_SPARE"],
    });
    expect(keys("boat="), "PROVIDER_EMPTY_NAMES_LISTED").toEqual({ boat: [] });
    for (const bad of ["=BOAT_CI_KEY", "Boat", "boat=1KEY"])
      expect(() => keys(bad), `MALFORMED_${bad}`).toThrow("BRAIN_UI_COMPUTE_KEYS");
  });

  test("listing a provider without names binds just its default variable, from boot", async () => {
    const f = fixture({
      keys: { boat: [] },
      config: summary({ "boat-small": { apiKeyEnv: null } }),
      credentials: { BRAIN_COMPUTE_BOAT_API_KEY: SENTINEL },
    });
    await f.host.recover();
    expect(f.host.status().bindings, "LISTED_PROVIDER_BINDS_DEFAULT").toEqual([
      {
        provider: "boat",
        package: "present",
        remoteExpiry: true,
        defaultKeyEnv: "BRAIN_COMPUTE_BOAT_API_KEY",
        credentials: [
          {
            name: "BRAIN_COMPUTE_BOAT_API_KEY",
            implicit: true,
            present: true,
            leakedToWorkers: false,
          },
        ],
      },
    ]);
    await f.begin("t-1");
    expect(code(await f.host.forTurn(f.turn("t-1"))(run())), "LISTED_DEFAULT_RUNS").toBe("ok");
  });

  test("a delayed package failure cannot erase a concurrent successful load", async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let first = true;
    const f = fixture({
      keys: { boat: [] },
      config: summary({ "boat-small": { apiKeyEnv: null } }),
      credentials: { BRAIN_COMPUTE_BOAT_API_KEY: SENTINEL },
      async beforeProviderLoad() {
        if (!first) return;
        first = false;
        entered.resolve();
        await resume.promise;
        throw new Error("Boat unavailable");
      },
    });
    const discovery = f.host.recover();
    try {
      await entered.promise;
      const call = f.host.forTurn(f.turn("t-1"));
      expect(code(await call({ ...run(), tool: "brain_compute_plan" }))).toBe("ok");
    } finally {
      resume.resolve();
      await discovery;
    }
    expect(f.host.status().bindings[0], "KEEP_SUCCESSFUL_PROVIDER_LOAD").toMatchObject({
      package: "present",
      defaultKeyEnv: "BRAIN_COMPUTE_BOAT_API_KEY",
    });
    expect(f.fake.requests).toHaveLength(0);
  });

  for (const leaked of [false, true])
    test(`reloading a provider rechecks its implicit credential on the same turn (forwarded=${leaked})`, async () => {
      let missing = true;
      const name = "BRAIN_COMPUTE_BOAT_API_KEY";
      const f = fixture({
        keys: { boat: [] },
        config: summary({ "boat-small": { apiKeyEnv: null } }),
        credentials: { [name]: SENTINEL },
        workerEnvExtra: leaked ? [name] : [],
        beforeProviderLoad() {
          if (missing) throw new Error("Boat unavailable");
        },
      });
      await f.host.recover();
      await f.begin("t-1");
      const call = f.host.forTurn(f.turn("t-1"));
      expect(code(await call(run()))).toBe("provider_unavailable");
      expect(f.host.status().bindings[0]?.package).toBe("missing");
      missing = false;
      const result = await call(run());
      expect(code(result), "RETRY_IMPLICIT_RUN").toBe(leaked ? "compute_disabled" : "ok");
      expect(f.host.status()).toMatchObject({
        enabled: !leaked,
        bindings: [
          {
            package: "present",
            defaultKeyEnv: name,
            credentials: [{ name, implicit: true, leakedToWorkers: leaked }],
          },
        ],
        instances: [{ credential: name, bound: true, present: true }],
      });
      expect(f.fake.created()).toBe(leaked ? 0 : 1);
      if (leaked) expect(f.fake.requests).toHaveLength(0);
    });

  test("health sends each instance only its own bound credential and never calls a refused instance", async () => {
    const OTHER = "ithaca_other_provider_secret_77";
    const f = fixture({
      keys: { boat: ["BOAT_CI_KEY"], ithaca: ["ITHACA_KEY"] },
      credentials: { BOAT_CI_KEY: SENTINEL, ITHACA_KEY: OTHER },
      config: summary({ "boat-small": {}, "boat-borrowed": { apiKeyEnv: "ITHACA_KEY" } }),
    });
    await f.host.recover();
    const report = ok(
      await f.host.forTurn(f.turn("t-1"))({ tool: "brain_compute_health", input: {} }),
    ) as unknown as { instances: Array<{ id: string; status: string }> };
    expect(JSON.stringify(f.fake.requests), "HEALTH_NO_FOREIGN_KEY").not.toContain(OTHER);
    expect(
      report.instances.map(({ id, status }) => ({ id, status })),
      "HEALTH_REFUSED_INSTANCE_UNAVAILABLE",
    ).toEqual([
      { id: "boat-borrowed", status: "provider_unavailable" },
      { id: "boat-small", status: "ready" },
    ]);
    expect(
      f.fake.requests.every((request) => request.headers.authorization === `Bearer ${SENTINEL}`),
      "HEALTH_OWN_KEY_ONLY",
    ).toBe(true);
  });
});

describe("ledger settlement", () => {
  const reservation = (f: Fixture, id: string) =>
    f.db
      .query("SELECT status, actual_usd FROM compute_budget_reservations WHERE job_id = ?")
      .get(id);
  const hostRow = (f: Fixture, id: string) =>
    (
      f.db.query("SELECT settled_at FROM compute_hosted_jobs WHERE job_id = ?").get(id) as {
        settled_at: number | null;
      }
    ).settled_at;

  for (const [failure, damage] of [
    ["missing", "DELETE FROM compute_budget_reservations"],
    [
      "priced",
      "UPDATE compute_budget_reservations SET status = 'settled', settled_at = reserved_at, actual_usd = 0",
    ],
    ["reduced before settlement", "UPDATE compute_budget_reservations SET reserved_usd = 0"],
    [
      "reduced on replay",
      "UPDATE compute_budget_reservations SET reserved_usd = 0, status = 'settled', settled_at = reserved_at",
    ],
    ["incomplete", "UPDATE compute_budget_reservations SET status = 'settled'"],
    ["wrong UTC day", "UPDATE compute_budget_reservations SET day_start = 0"],
    ["moved admission", "UPDATE compute_budget_reservations SET day_start = 0, reserved_at = 0"],
    ["wrong session", "UPDATE compute_budget_reservations SET session_id = 'sess-aeaea'"],
    ["wrong turn", "UPDATE compute_budget_reservations SET turn_id = 't-2'"],
  ] as const)
    test(`abandonment waits for the original reservation when the record is ${failure}`, async () => {
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: { driver: { initialDelayMs: 60_000 } },
      });
      await f.begin("t-1", "sess-ogygia", 1);
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      f.db.exec("CREATE TEMP TABLE saved AS SELECT * FROM compute_budget_reservations");
      f.db.exec(damage);
      const damaged = f.db.query("SELECT * FROM compute_budget_reservations").get();
      expect(
        await f.host.abandon(id, async () => true),
        "REQUIRE_MATCHING_RESERVATION",
      ).toMatchObject({
        state: "abandoned",
        cleanup: "released",
        settled: false,
      });
      expect(f.fake.liveSandboxes()).toBe(0);
      const requests = f.fake.requests.length;
      await f.host.drive();
      expect(hostRow(f, id)).toBeNull();
      expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
      const totals = () => f.budgets.receipt("t-1").scopes.map((o) => o.costUsd);
      expect(totals(), "RETAIN_ALL_BUDGET_SCOPES").toEqual([0.6, 0.6, 0.6]);
      expect(code(await f.host.forTurn(f.turn("t-1"))(run())), "REFUSE_SPENDING_LOST_CHARGE").toBe(
        "budget_exceeded",
      );
      expect(f.fake.created()).toBe(1);
      expect(f.db.query("SELECT * FROM compute_budget_reservations").get()).toEqual(damaged);
      f.db.exec(
        "DELETE FROM compute_budget_reservations; INSERT INTO compute_budget_reservations SELECT * FROM saved",
      );
      await f.host.drive();
      expect(hostRow(f, id)).toEqual(expect.any(Number));
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(totals(), "RESTORED_CHARGE_ONCE").toEqual([0.6, 0.6, 0.6]);
      expect(f.store.runRollup!(`compute:${id}`)?.outcome).toBe("error");
      expect(f.fake.requests.length).toBe(requests);
    });

  async function olderPeer(price: number | null, calls: string[]) {
    const core = await import("@schlessera/brain/host");
    return {
      core: async () => ({
        ...core,
        createHostedComputeOps(options: Parameters<typeof core.createHostedComputeOps>[0]) {
          // The previous peer called the budget with two arguments under
          // the job lock, before returning its provider-priced view.
          const budget = options.hosted!.budget;
          return core.createHostedComputeOps({
            ...options,
            hosted: {
              ...options.hosted!,
              budget: {
                ...budget,
                settle(jobId) {
                  calls.push(jobId);
                  return (
                    budget.settle as (id: string, usd: number | null) => void | Promise<void>
                  )(jobId, price);
                },
              },
            },
          });
        },
      }),
    };
  }

  for (const ceiling of [0.6, null])
    for (const reboot of [false, true])
      test(`older peer retries an unknown price after failed publication (ceiling=${ceiling}, restart=${reboot})`, async () => {
        let blocked = true;
        const calls: string[] = [];
        const peer = await olderPeer(null, calls);
        const f = fixture({
          config: summary({ "boat-small": { hourlyCeilingUsd: ceiling } }),
          host: { driver: { initialDelayMs: 60_000 }, ...peer },
          beforePublish() {
            if (
              blocked &&
              f.db.query("SELECT 1 FROM compute_budget_reservations WHERE status = 'settled'").get()
            )
              throw new Error("publication refused");
          },
        });
        await f.begin("t-1");
        f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
        const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
        await expect(f.host.abandon(id, async () => true)).rejects.toThrow("publication refused");
        const saved = () =>
          f.db.query("SELECT * FROM compute_budget_reservations WHERE job_id = ?").get(id);
        const first = saved();
        expect(first).toMatchObject({ status: "settled", actual_usd: null, reserved_usd: ceiling });
        expect(hostRow(f, id)).toBeNull();
        expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
        const requests = f.fake.requests.length;
        blocked = false;
        if (reboot) await f.host.close();
        const next = reboot ? restart(f, peer) : f;
        if (reboot) await next.host.recover();
        else await next.host.drive();
        expect(calls).toEqual([id, id]);
        expect(hostRow(f, id), "LEGACY_NULL_COST_REPLAY").toEqual(expect.any(Number));
        expect(saved()).toEqual(first);
        expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([
          ceiling,
          ceiling,
          ceiling,
        ]);
        expect(f.store.runRollup!(`compute:${id}`)).toMatchObject({
          outcome: "error",
          costUsd: null,
        });
        expect(f.fake.requests).toHaveLength(requests);
      });

  for (const price of [0, 0.1])
    test(`an older core cannot charge ${price} before the host observes abandonment`, async () => {
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: { driver: { initialDelayMs: 60_000 } },
      });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      f.fake.failNext("delete", { status: 403, code: "forbidden" });
      expect(await f.host.abandon(id, async () => true)).toMatchObject({
        cleanup: "release_failed",
        settled: false,
      });
      await f.host.close();
      const calls: string[] = [];
      const second = restart(f, await olderPeer(price, calls));
      second.tick(60_000);
      await second.host.recover();
      expect(calls).toEqual([id]);
      expect(reservation(f, id), "LEGACY_CALLBACK_UNKNOWN_PRICE").toEqual({
        status: "settled",
        actual_usd: null,
      });
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
      expect(hostRow(f, id)).toEqual(expect.any(Number));
      expect(f.store.runRollup!(`compute:${id}`)?.costUsd).toBeNull();
      expect(f.fake.liveSandboxes()).toBe(0);
    });

  for (const tool of [
    "brain_compute_status",
    "brain_compute_cancel",
    "brain_compute_collect",
  ] as const)
    test(`${tool} reports pending until CLI-reconciled abandonment commits on the host`, async () => {
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: { driver: { initialDelayMs: 60_000 } },
      });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const call = f.host.forTurn(f.turn("t-1"));
      const { id } = ok(await call(run())).job;
      f.db.exec(`CREATE TRIGGER blocked BEFORE UPDATE OF status ON compute_budget_reservations
        BEGIN SELECT RAISE(IGNORE); END`);
      expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
      // Reconcile through the real service without a hosted ledger.
      const { createComputeService } = await import("@schlessera/brain/internal");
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
              },
            },
          },
        } as never,
        env: { BOAT_CI_KEY: SENTINEL },
        clock: { now: () => f.vendorClock.now },
        fetch: f.fake.fetch,
      });
      await cli.reconcile();
      expect((await Bun.file(`${f.state}/jobs/${id}/job.json`).json()).reservation.settled).toBe(
        true,
      );
      const requests = f.fake.requests.length;
      const read = async () => ok(await call(job(tool, id))).job;
      expect(await read(), "CLI_HOST_SETTLEMENT_REQUIRED").toMatchObject({ settled: false });
      expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
      expect(hostRow(f, id)).toBeNull();
      f.db.exec(`DROP TRIGGER blocked;
        CREATE TRIGGER blocked BEFORE UPDATE OF settled_at ON compute_hosted_jobs
        BEGIN SELECT RAISE(IGNORE); END`);
      expect(await read(), "HOST_STAMP_REQUIRED").toMatchObject({ settled: false });
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(hostRow(f, id)).toBeNull();
      f.db.exec("DROP TRIGGER blocked");
      await f.host.drive();
      expect(await read()).toMatchObject({ settled: true, cost: { actual: { usd: null } } });
      expect(hostRow(f, id)).toEqual(expect.any(Number));
      expect(f.store.runRollup!(`compute:${id}`)?.outcome).toBe("error");
      expect(f.fake.requests).toHaveLength(requests);
    });

  test("a run returning a terminal job still needs the host stamp", async () => {
    let current = true;
    const f = fixture({
      host: { driver: { initialDelayMs: 60_000 } },
      beforePublish() {
        current = false;
      },
    });
    await f.begin("t-1");
    f.db.exec(`CREATE TRIGGER blocked BEFORE UPDATE OF settled_at ON compute_hosted_jobs
      BEGIN SELECT RAISE(IGNORE); END`);
    const call = f.host.forTurn(f.turn("t-1", { isCurrent: () => current }));
    const result = ok(await call(run()));
    expect(result.job.state).toBe("cancelled");
    expect(result.job, "RUN_HOST_STAMP_REQUIRED").toMatchObject({ settled: false });
    expect(reservation(f, result.job.id)).toMatchObject({ status: "settled" });
    f.db.exec("DROP TRIGGER blocked");
    await f.host.drive();
    expect(
      ok(await f.host.forTurn(f.turn("t-2"))(job("brain_compute_status", result.job.id))).job,
    ).toMatchObject({
      settled: true,
    });
  });

  for (const [coverage, usd, swept] of [
    ["complete", 0, false],
    ["complete", 0.1, true],
    ["partial", 0.2, false],
  ] as const)
    test(`replaying a legacy CLI abandonment keeps unknown spend (${coverage}, ${usd})`, async () => {
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: { driver: { initialDelayMs: 60_000 } },
      });
      await f.begin("t-1", "sess-ogygia", 1);
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      f.db.exec(`CREATE TRIGGER refuse_ledger BEFORE UPDATE OF status ON compute_budget_reservations
        BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
      expect(await f.host.abandon(id, async () => true)).toMatchObject({
        state: "abandoned",
        settled: false,
      });
      await f.host.close();
      f.db.exec("DROP TRIGGER refuse_ledger");
      // A shell sharing this pool can finish without a host ledger. Earlier
      // reconcilers wrote a provider price even after the owner gave up.
      const file = Bun.file(`${f.state}/jobs/${id}/job.json`);
      const record = await file.json();
      expect(record.terminal.state).toBe("abandoned");
      record.cost.actual = { usd, coverage, source: "provider" };
      delete record.reservation.settlementPending;
      record.reservation.settled = true;
      await Bun.write(file, JSON.stringify(record));
      const requests = f.fake.requests.length;
      const runId = `compute:${id}`;
      if (swept)
        expect(
          createActivityStore(f.db, { writer: "after-restart" }).sweepStale(
            60_000,
            Date.now() + 120_000,
          ),
        ).toBe(1);
      const second = restart(f);
      await second.host.recover();
      expect(reservation(f, id), "LEGACY_ABANDONMENT_UNPRICED").toEqual({
        status: "settled",
        actual_usd: null,
      });
      expect(second.host.status().openJobs).toBe(0);
      await second.begin("t-2");
      expect(second.budgets.receipt("t-2").scopes.map((o) => o.costUsd)).toEqual([null, 0.6, 0.6]);
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
      if (swept) {
        expect(
          second.store.snapshotRun(runId)?.events.find((e) => e.eventType === "compute_settlement")
            ?.payload,
        ).toMatchObject({ state: "abandoned", actualUsd: null });
      } else {
        expect(
          second.store.getSpan(runId)?.attrs["brain.compute.cost_coverage"],
          "LEGACY_ACTIVITY_UNKNOWN",
        ).toBe("unknown");
      }
      expect(second.store.runRollup!(runId)?.costUsd).toBeNull();
      const status = ok(
        await second.host.forTurn(second.turn("t-2"))(job("brain_compute_status", id)),
      );
      expect(status.job.cost, "LEGACY_STATUS_UNKNOWN").toMatchObject({
        actual: { usd: null, coverage: "unknown", source: "none" },
      });
      expect(f.fake.requests.length).toBe(requests);
    });

  for (const [damage, replay] of [
    ["none", false],
    ["unknown", true],
    ["missing", false],
    ["deleted cleanup", true],
    ["released", false],
    ["retained", true],
    ["missing reference", false],
    ["conflicting receipt", false],
  ] as const)
    test(`known sandbox needs release evidence before settlement (${damage}, replay=${replay})`, async () => {
      let now = Date.UTC(2026, 6, 12, 9);
      const host = {
        clock: () => now,
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
      };
      const f = fixture({ host });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      f.fake.failNext("delete", { status: 403, code: "forbidden" });
      expect(await f.host.abandon(id, async () => true)).toMatchObject({
        state: "abandoned",
        cleanup: "release_failed",
        settled: false,
      });
      const file = Bun.file(`${f.state}/jobs/${id}/job.json`);
      const saved = await file.text();
      const record = JSON.parse(saved);
      if (damage === "deleted cleanup") delete record.cleanup;
      else if (damage === "missing") delete record.cleanup.state;
      else if (damage === "missing reference") {
        record.allocation.sandbox = null;
        record.cleanup.state = "unknown";
      } else if (damage === "conflicting receipt") {
        Object.assign(record.cleanup, { state: "released", lastError: null, nextAttemptAt: null });
      } else record.cleanup.state = damage;
      record.reservation.settled = replay;
      await Bun.write(file, JSON.stringify(record));
      if (replay) await f.host.close();
      const next = replay ? restart(f, host) : f;
      next.tick(60_000);
      const requests = f.fake.requests.length;
      if (replay) await next.host.recover();
      else await next.host.drive();
      await next.host.drive();
      expect(reservation(f, id), "KNOWN_SANDBOX_STILL_HELD").toEqual({
        status: "active",
        actual_usd: null,
      });
      expect(hostRow(f, id)).toBeNull();
      expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
      expect(next.host.recoveryStatus()).toMatchObject({
        unresolvedJobs: 1,
        firstCause: { jobId: id, site: "visit" },
      });
      expect(f.fake.liveSandboxes()).toBe(1);
      expect(f.fake.requests).toHaveLength(requests);
      expect(await file.json(), "NO_INVENTED_CLEANUP").toEqual(record);
      await Bun.write(file, saved);
      now += 120_000;
      await next.host.drive();
      expect(next.host.recoveryStatus().unresolvedJobs).toBe(0);
      expect(f.fake.liveSandboxes()).toBe(0);
      expect(f.fake.routes().filter((r) => r === "delete")).toHaveLength(2);
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
        outcome: "error",
        attrs: { "brain.compute.cleanup": "released" },
      });
    });

  for (const fault of ["unreadable", "missing", "missing its binding"] as const)
    test(`a record that is ${fault} cannot hide a sandbox awaiting release`, async () => {
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: { driver: { initialDelayMs: 60_000 } },
      });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      f.fake.failNext("delete", { status: 403, code: "forbidden" });
      expect(await f.host.abandon(id, async () => true)).toMatchObject({
        state: "abandoned",
        cleanup: "release_failed",
        settled: false,
      });
      await f.host.close();
      const path = `${f.state}/jobs/${id}/job.json`;
      if (fault === "missing its binding") {
        f.db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM compute_hosted_jobs;
          UPDATE compute_hosted_jobs SET instance_config = '{'`);
      } else {
        renameSync(path, path + ".saved");
        // A directory in place of the file causes a real read failure even as root.
        if (fault === "unreadable") mkdirSync(path);
      }
      const second = restart(f, { driver: { initialDelayMs: 60_000, maxFailures: 1 } });
      second.tick(60_000);
      const before = f.fake.requests.length;
      await second.host.recover();
      expect(hostRow(f, id), "PENDING_RELEASE_SURVIVES_READ_FAILURE").toBeNull();
      expect(second.host.recoveryStatus()).toMatchObject({
        unresolvedJobs: 1,
        firstCause: { jobId: id, site: "visit" },
      });
      expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
      expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
      expect(f.fake.requests).toHaveLength(before);
      expect(f.fake.liveSandboxes()).toBe(1);
      await second.host.close();
      if (fault === "missing its binding") {
        f.db.exec(
          "UPDATE compute_hosted_jobs SET instance_config = (SELECT instance_config FROM saved)",
        );
      } else {
        if (fault === "unreadable") rmdirSync(path);
        renameSync(path + ".saved", path);
      }
      const third = restart(f);
      await third.host.recover();
      expect(third.host.status().openJobs).toBe(0);
      expect(third.host.recoveryStatus().unresolvedJobs).toBe(0);
      expect(f.fake.liveSandboxes()).toBe(0);
      expect(f.fake.routes().filter((r) => r === "delete")).toHaveLength(2);
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
        outcome: "error",
        attrs: { "brain.compute.cleanup": "released" },
      });
    });

  test("cancellation cannot drive a stale view after losing the locked job read", async () => {
    const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    const call = f.host.forTurn(f.turn("t-1"));
    const { id } = ok(await call(run({ argv: ["sleep", "600"] }))).job;
    const dir = `${f.state}/jobs/${id}`;
    const path = `${dir}/job.json`;
    const holder = new Database(`${dir}/owner.lock`);
    holder.exec("BEGIN IMMEDIATE");
    const before = f.fake.requests.length;
    const cancellation = call(job("brain_compute_cancel", id));
    try {
      await until(() => existsSync(`${dir}/cancel`), "cancel request before the locked read");
      renameSync(path, path + ".saved");
    } finally {
      holder.close();
    }
    const result = await cancellation;
    expect(f.fake.requests.length, "NO_STALE_DRIVE_AFTER_LOCK").toBe(before);
    expect(code(result)).toBe("provider_unavailable");
    expect(hostRow(f, id)).toBeNull();
    expect(reservation(f, id)).toMatchObject({ status: "active" });
    renameSync(path + ".saved", path);
    await f.host.drive();
    expect(f.fake.liveSandboxes()).toBe(0);
    expect(hostRow(f, id)).toEqual(expect.any(Number));
  });

  for (const action of ["abandon", "cancel"] as const)
    for (const fault of ["missing file", "damaged binding"] as const)
      for (const reboot of [false, true])
        test(`unobserved ${action} release survives ${fault} (restart=${reboot})`, async () => {
          let now = Date.UTC(2026, 6, 12, 9);
          const host = {
            clock: () => now,
            driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
          };
          const f = fixture({
            config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
            host,
          });
          await f.begin("t-1");
          if (action === "abandon") f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
          const call = f.host.forTurn(f.turn("t-1"));
          const { id } = ok(await call(run({ argv: ["sleep", "600"] }))).job;
          const observed = () => f.db.query("SELECT observed FROM compute_hosted_jobs").get();
          const before = observed();
          if (action === "abandon") expect(before).toEqual({ observed: "uncertain/pending" });
          f.db.exec(`CREATE TRIGGER blocked BEFORE UPDATE OF observed ON compute_hosted_jobs
            BEGIN SELECT RAISE(IGNORE); END`);
          f.fake.failNext("delete", { status: 403, code: "forbidden" });
          if (action === "abandon")
            expect(await f.host.abandon(id, async () => true)).toMatchObject({
              cleanup: "release_failed",
              settled: false,
            });
          else
            expect(ok(await call(job("brain_compute_cancel", id))).job.cleanup.state).toBe(
              "release_failed",
            );
          expect(observed()).toEqual(before);
          f.db.exec("DROP TRIGGER blocked");
          const path = `${f.state}/jobs/${id}/job.json`;
          if (fault === "missing file") renameSync(path, path + ".saved");
          else
            f.db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM compute_hosted_jobs;
            UPDATE compute_hosted_jobs SET instance_config = '{'`);
          if (reboot) await f.host.close();
          const next = reboot ? restart(f, host) : f;
          next.tick(60_000);
          const requests = f.fake.requests.length;
          if (reboot) await next.host.recover();
          else await next.host.drive();
          await next.host.drive();
          expect(hostRow(f, id), "UNOBSERVED_RELEASE_STAYS_OPEN").toBeNull();
          expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
          expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
          expect(f.fake.liveSandboxes()).toBe(1);
          expect(f.fake.requests).toHaveLength(requests);
          expect(next.host.recoveryStatus(), "UNOBSERVED_RELEASE_VISIBLE").toMatchObject({
            unresolvedJobs: 1,
            firstCause: { jobId: id, site: "visit" },
          });
          if (fault === "missing file") renameSync(path + ".saved", path);
          else
            f.db.exec(
              "UPDATE compute_hosted_jobs SET instance_config = (SELECT instance_config FROM saved)",
            );
          now += 120_000;
          await next.host.drive();
          expect(hostRow(f, id), "RETRY_UNOBSERVED_RELEASE").toBe(now);
          expect(next.host.recoveryStatus().unresolvedJobs).toBe(0);
          expect(f.fake.liveSandboxes()).toBe(0);
          expect(f.fake.routes().filter((r) => r === "delete")).toHaveLength(2);
          expect(reservation(f, id)).toMatchObject({ status: "settled" });
          if (action === "abandon") {
            expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
            expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
          }
          expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
            outcome: action === "abandon" ? "error" : "cancelled",
            attrs: { "brain.compute.cleanup": "released" },
          });
        });

  test("a temporary job_unknown before the first abandonment observation retries in place", async () => {
    const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    f.db.exec(`CREATE TRIGGER blocked BEFORE UPDATE OF observed ON compute_hosted_jobs
      BEGIN SELECT RAISE(IGNORE); END`);
    f.fake.failNext("delete", { status: 403, code: "forbidden" });
    expect(await f.host.abandon(id, async () => true)).toMatchObject({
      cleanup: "release_failed",
      settled: false,
    });
    f.db.exec("DROP TRIGGER blocked");
    const path = `${f.state}/jobs/${id}/job.json`;
    renameSync(path, path + ".saved");
    mkdirSync(path);
    f.tick(60_000);
    await f.host.drive();
    expect(hostRow(f, id), "UNREADABLE_IS_NOT_ABSENT").toBeNull();
    expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
    expect(f.fake.liveSandboxes()).toBe(1);
    rmdirSync(path);
    renameSync(path + ".saved", path);
    await f.host.drive();
    expect(f.fake.liveSandboxes()).toBe(0);
    expect(hostRow(f, id)).toEqual(expect.any(Number));
  });

  for (const [site, write] of [
    ["observation", "UPDATE OF observed ON compute_hosted_jobs"],
    ["activity", "INSERT ON activity_run_rollups"],
    ["host", "UPDATE OF settled_at ON compute_hosted_jobs"],
  ] as const)
    for (const reboot of [false, true])
      test(`losing the admission after budget commit settles from the terminal record (${site} failed, restart=${reboot})`, async () => {
        let now = Date.UTC(2026, 6, 12, 9);
        // Include a priced retained job without Activity evidence.
        const priced = site === "host";
        const host = {
          clock: () => now,
          driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
          ...(priced ? { activity: undefined } : {}),
        };
        const f = fixture({
          config: summary({ "boat-small": { hourlyCeilingUsd: 0.6, retainOnRelease: priced } }),
          host,
        });
        await f.begin("t-1");
        if (!priced) f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
        const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "30"] }))).job;
        const runId = `compute:${id}`;
        f.db.exec(`CREATE TRIGGER blocked BEFORE ${write} BEGIN SELECT RAISE(IGNORE); END`);
        if (priced) {
          f.tick(60_000);
          await f.host.drive();
        } else expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
        const charge = reservation(f, id);
        expect(charge).toEqual({
          status: "settled",
          actual_usd: priced ? expect.any(Number) : null,
        });
        expect(hostRow(f, id)).toBeNull();
        if (site === "observation") expect(f.store.getSpan(runId)?.outcome).toBeNull();
        const requests = f.fake.requests.length;
        const totals = () => f.budgets.receipt("t-1").scopes.map((o) => o.costUsd);
        const first = totals();
        f.db.exec(`DROP TRIGGER blocked;
          CREATE TEMP TABLE saved AS SELECT * FROM compute_hosted_jobs;
          DELETE FROM compute_hosted_jobs`);
        if (reboot) await f.host.close();
        const next = reboot ? restart(f, host) : f;
        if (reboot) await next.host.recover();
        else await next.host.drive();
        await next.host.drive();
        // The record already proves the release and the end, so nothing waits
        // for a binding that may never return (#3347).
        const finished = () => {
          expect(next.host.recoveryStatus()).toEqual({ unresolvedJobs: 0, firstCause: null });
          expect(next.host.status().openJobs).toBe(0);
          if (priced) expect(f.store.runRollup!(runId)).toBeNull();
          else expect(f.store.runRollup!(runId)).toMatchObject({ outcome: "error", costUsd: null });
          expect(reservation(f, id)).toEqual(charge);
          expect(totals()).toEqual(first);
          expect(f.fake.requests).toHaveLength(requests);
        };
        expect(
          f.db.query("SELECT COUNT(*) AS n FROM compute_pending_settlements").get(),
          "LOST_ADMISSION_AFTER_CHARGE",
        ).toEqual({ n: 0 });
        finished();
        // A row restored from a backup later reaches the same result.
        f.db.exec("INSERT INTO compute_hosted_jobs SELECT * FROM saved");
        now += 120_000;
        await next.host.recover();
        expect(hostRow(f, id), "REPAIRED_ADMISSION_AFTER_CHARGE").toBe(now);
        finished();
      });

  for (const evidence of ["job", "Activity", "both", "unfinished job only"] as const)
    test(`a missing hosting row stays pending until admission is restored (evidence: ${evidence})`, async () => {
      const activity = evidence === "Activity" || evidence === "both";
      const file = evidence === "job" || evidence === "both";
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: {
          driver: { initialDelayMs: 60_000 },
          ...(activity ? {} : { activity: undefined }),
        },
      });
      await f.begin("t-1");
      // Save the original binding for repair, then lose the insert before
      // any observation. A real uncertain command remains in the pool.
      f.db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM compute_hosted_jobs WHERE 0;
        CREATE TEMP TRIGGER lose_job AFTER INSERT ON compute_hosted_jobs BEGIN
          INSERT INTO saved SELECT * FROM compute_hosted_jobs WHERE job_id = NEW.job_id;
          DELETE FROM compute_hosted_jobs WHERE job_id = NEW.job_id;
        END`);
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id, state } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      expect(state).toBe("uncertain");
      expect(await f.host.abandon(id, async () => true)).toBe("unknown");
      await f.host.close();
      // Simulate a pre-upgrade loss with only the named evidence surviving.
      if (evidence !== "unfinished job only") f.db.exec("DELETE FROM compute_unfinished_jobs");
      const path = `${f.state}/jobs/${id}/job.json`;
      if (!file) renameSync(path, path + ".saved");
      let now = Date.UTC(2026, 6, 12, 9);
      const second = restart(f, {
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
        clock: () => now,
      });
      const requests = f.fake.requests.length;
      await second.host.recover();
      await second.host.drive();
      expect(reservation(f, id), "ORPHAN_NEEDS_PROOF_OF_NO_JOB").toEqual({
        status: "active",
        actual_usd: null,
      });
      expect(second.host.recoveryStatus(), "UNKNOWN_ORPHAN_VISIBLE").toMatchObject({
        unresolvedJobs: 1,
        firstCause: { site: "visit", jobId: id },
      });
      expect(f.fake.liveSandboxes()).toBe(1);
      expect(f.fake.requests).toHaveLength(requests);
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
      if (activity) expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
      f.db.exec("DROP TRIGGER lose_job; INSERT INTO compute_hosted_jobs SELECT * FROM saved");
      if (!file) renameSync(path + ".saved", path);
      now += 120_000;
      await second.host.drive();
      expect(hostRow(f, id)).toBeNull();
      expect(f.fake.liveSandboxes()).toBe(1);
      expect(await second.host.abandon(id, async () => true)).toMatchObject({
        state: "abandoned",
        cleanup: "released",
        settled: true,
      });
      expect(f.fake.liveSandboxes()).toBe(0);
      expect(second.host.recoveryStatus().unresolvedJobs).toBe(0);
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(f.store.runRollup!(`compute:${id}`)?.outcome).toBe("error");
    });

  for (const leaked of [false, true])
    test(`reloading a provider restores implicit release credentials only if safe (forwarded=${leaked})`, async () => {
      const name = "BRAIN_COMPUTE_BOAT_API_KEY";
      const options = {
        config: summary({ "boat-small": { apiKeyEnv: null, hourlyCeilingUsd: 0.6 } }),
        keys: { boat: [] },
        credentials: { [name]: SENTINEL },
        host: { driver: { initialDelayMs: 60_000 } },
      };
      const f = fixture(options);
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      f.fake.failNext("delete", { status: 403, code: "forbidden" });
      expect(await f.host.abandon(id, async () => true)).toMatchObject({
        cleanup: "release_failed",
        settled: false,
      });
      await f.host.close();
      let missing = true;
      const second = computeFixture({
        ...options,
        db: f.db,
        dirs: f,
        vendor: { fake: f.fake, clock: f.vendorClock },
        workerEnvExtra: leaked ? [name] : [],
        beforeProviderLoad() {
          if (missing) throw new Error("Boat unavailable");
        },
      });
      fixtures.unshift(second);
      const requests = f.fake.requests.length;
      second.tick(60_000);
      await second.host.recover();
      expect(second.host.status()).toMatchObject({
        core: "present",
        openJobs: 1,
        bindings: [{ package: "missing", defaultKeyEnv: null }],
      });
      expect(f.fake.requests).toHaveLength(requests);
      missing = false;
      await second.host.drive();
      expect(f.fake.liveSandboxes(), "RECOVER_IMPLICIT_RELEASE").toBe(leaked ? 1 : 0);
      expect(second.host.status(), "RESTORE_PROVIDER_METADATA").toMatchObject({
        enabled: !leaked,
        bindings: [{ package: "present", defaultKeyEnv: name }],
      });
      if (leaked) {
        expect(f.fake.requests).toHaveLength(requests);
        expect(reservation(f, id)).toMatchObject({ status: "active" });
        expect(hostRow(f, id)).toBeNull();
      } else {
        expect(f.fake.routes().filter((r) => r === "delete")).toHaveLength(2);
        expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
        expect(hostRow(f, id)).toEqual(expect.any(Number));
        expect(f.store.getSpan(`compute:${id}`)?.attrs["brain.compute.cleanup"]).toBe("released");
      }
    });

  for (const blocked of ["credential", "package", "release"] as const)
    test(`persistent ${blocked} failure during cleanup enters slow recovery and heals in place`, async () => {
      let now = Date.UTC(2026, 6, 12, 9);
      let unavailable = false;
      const host = {
        clock: () => now,
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
        credential: () => (unavailable && blocked === "credential" ? undefined : SENTINEL),
      };
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host,
        beforeProviderLoad() {
          if (unavailable && blocked === "package") throw new Error(SENTINEL);
        },
      });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      const runId = `compute:${id}`;
      const errors = () =>
        f.store
          .snapshotRun(runId)
          ?.events.filter((e) => e.eventType === "compute_settlement_failed");
      const refuse = () => {
        if (blocked === "release") f.fake.failNext("delete", { status: 403, code: "forbidden" });
      };
      let decisions = 0;
      unavailable = true;
      refuse();
      expect(await f.host.abandon(id, async () => ++decisions === 1)).toMatchObject({
        state: blocked === "release" ? "abandoned" : "releasing",
        settled: false,
      });
      for (let i = 0; i < 2; i++) {
        expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
        f.tick(60_000);
        refuse();
        await f.host.drive();
      }
      const cause = f.host.recoveryStatus();
      expect(cause, "BLOCKED_CLEANUP_VISIBLE").toMatchObject({
        unresolvedJobs: 1,
        firstCause: { jobId: id, site: "visit", at: now },
      });
      expect(errors()).toEqual([expect.objectContaining({ payload: cause.firstCause })]);
      expect(f.store.getSpan(runId)).toMatchObject({
        outcome: null,
        attrs: { "brain.compute.stuck": true },
      });
      expect(
        JSON.stringify([cause, f.store.snapshotRun(runId)]),
        "BLOCKED_DETAIL_PRIVATE",
      ).not.toContain(SENTINEL);
      expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
      expect(f.fake.liveSandboxes()).toBe(1);
      const requests = f.fake.requests.length;
      unavailable = false;
      f.tick(120_000);
      now += 119_999;
      await f.host.drive();
      expect(hostRow(f, id), "BLOCKED_CLEANUP_BACKOFF").toBeNull();
      expect(f.fake.requests).toHaveLength(requests);
      expect(f.host.recoveryStatus()).toEqual(cause);
      now++;
      await f.host.drive();
      expect(hostRow(f, id), "BLOCKED_CLEANUP_RESUMES").toBe(now);
      expect(f.host.recoveryStatus()).toEqual({ unresolvedJobs: 0, firstCause: null });
      expect(f.fake.liveSandboxes()).toBe(0);
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(f.store.getSpan(runId)).toMatchObject({
        outcome: "error",
        attrs: { "brain.compute.stuck": false, "brain.compute.cleanup": "released" },
      });
      expect(errors()).toHaveLength(1);
      expect(decisions).toBe(1);
    });

  describe("a healthy visit after a reported outage", () => {
    async function outage(
      state: "running" | "uncertain",
      site: "credential" | "package" | "observation" = "credential",
      retain = false,
    ) {
      let now = Date.UTC(2026, 6, 12, 9);
      const down = { value: false };
      const host = {
        clock: () => now,
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
        credential: () => (down.value && site === "credential" ? undefined : SENTINEL),
      };
      const beforeProviderLoad = () => {
        if (down.value && site === "package") throw new Error(SENTINEL);
      };
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6, retainOnRelease: retain } }),
        host,
        beforeProviderLoad,
      });
      await f.begin("t-1");
      if (state === "uncertain") f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] }))).job;
      const runId = `compute:${id}`;
      let current: Fixture = f;
      // An earlier good poll must not stand in for a later one.
      await f.host.drive();
      const fail = async () => {
        down.value = true;
        if (site === "observation")
          f.db.exec(`UPDATE compute_hosted_jobs SET observed = 'staging/pending';
            CREATE TRIGGER outage BEFORE UPDATE OF observed ON compute_hosted_jobs
            BEGIN SELECT RAISE(IGNORE); END`);
        for (let i = 0; i < 2; i++) await current.host.drive();
      };
      const repair = () => {
        down.value = false;
        if (site === "observation") f.db.exec("DROP TRIGGER outage");
      };
      await fail();
      const first = f.host.recoveryStatus();
      expect(first).toMatchObject({
        unresolvedJobs: 1,
        firstCause: { jobId: id, at: now, site: site === "observation" ? site : "visit" },
      });
      expect(f.store.getSpan(runId)?.attrs).toMatchObject({
        "brain.compute.stuck": true,
        "brain.compute.uncertain": first.firstCause!.message,
      });
      return {
        f,
        id,
        runId,
        first,
        fail,
        repair,
        attrs: () => f.store.getSpan(runId)!.attrs,
        causes: () =>
          f.store
            .snapshotRun(runId)!
            .events.filter((e) => e.eventType === "compute_settlement_failed")
            .map((e) => e.payload),
        status: () => current.host.recoveryStatus(),
        drive: () => current.host.drive(),
        /** Past the slow deadline; the job's own clock stands still unless `job` moves it. */
        async retry(jobMs = 0) {
          now += 120_000;
          if (jobMs) f.tick(jobMs);
          await current.host.drive();
        },
        async reboot(serviceOptions?: Record<string, unknown>) {
          await current.host.close();
          current = restart(f, { ...host, ...(serviceOptions ? { serviceOptions } : {}) });
          await current.host.recover();
        },
      };
    }

    for (const site of ["credential", "package", "observation"] as const)
      test(`clears a running job's ${site} failure and reports a later one afresh`, async () => {
        const h = await outage("running", site);
        h.repair();
        await h.drive();
        expect(h.status(), "SLOW_RETRY_BEFORE_CLEAR").toEqual(h.first);
        await h.retry();
        expect(h.status(), "HEALTHY_RUNNING_JOB_RECOVERED").toEqual({
          unresolvedJobs: 0,
          firstCause: null,
        });
        expect(h.attrs(), "HEALTHY_RUNNING_JOB_NOT_STUCK").toMatchObject({
          "brain.compute.stuck": false,
          "brain.compute.uncertain": null,
        });
        expect(hostRow(h.f, h.id)).toBeNull();
        expect(reservation(h.f, h.id)).toEqual({ status: "active", actual_usd: null });
        expect(h.causes(), "RETAIN_RECOVERY_HISTORY").toEqual([h.first.firstCause]);

        const polls = h.f.fake.requests.length;
        await h.drive();
        expect(h.f.fake.requests.length, "RECOVERED_JOB_FAST_CADENCE").toBeGreaterThan(polls);
        await h.fail();
        const second = h.status();
        expect(second, "LATER_FAILURE_REPORTED").toMatchObject({
          unresolvedJobs: 1,
          firstCause: { jobId: h.id, at: h.first.firstCause!.at + 120_000 },
        });
        expect(h.attrs()["brain.compute.stuck"]).toBe(true);
        expect(h.causes()).toEqual([h.first.firstCause, second.firstCause]);
        h.repair();
        await h.retry(700_000);
        await h.drive();
        expect(hostRow(h.f, h.id)).toEqual(expect.any(Number));
        expect(h.status()).toEqual({ unresolvedJobs: 0, firstCause: null });
        expect(h.f.store.getSpan(h.runId)).toMatchObject({ outcome: "success" });
        expect(h.f.fake.liveSandboxes()).toBe(0);
      });

    for (const state of ["running", "uncertain"] as const)
      test(`recovers a ${state} job on the first visit after a restart`, async () => {
        const h = await outage(state);
        await h.reboot();
        expect(h.status(), "CAUSE_SURVIVES_RESTART").toEqual(h.first);
        h.repair();
        await h.drive();
        expect(h.status(), "RECOVER_AFTER_RESTART").toEqual({
          unresolvedJobs: 0,
          firstCause: null,
        });
        expect(h.attrs()["brain.compute.stuck"]).toBe(state === "uncertain");
        await h.reboot();
        expect(h.status(), "RECOVERY_SURVIVES_RESTART").toEqual({
          unresolvedJobs: 0,
          firstCause: null,
        });
      });

    test("an uncertain job leaves recovery but stays stuck for its owner", async () => {
      const h = await outage("uncertain");
      h.repair();
      await h.retry();
      expect(h.status(), "UNCERTAIN_VISIT_RECOVERED").toEqual({
        unresolvedJobs: 0,
        firstCause: null,
      });
      expect(h.attrs(), "UNCERTAIN_JOB_STAYS_STUCK").toMatchObject({
        "brain.compute.stuck": true,
        "brain.compute.uncertain": expect.stringContaining("HTTP 502"),
      });
      expect(reservation(h.f, h.id)).toEqual({ status: "active", actual_usd: null });
      expect(h.f.fake.liveSandboxes()).toBe(1);
      expect(await h.f.host.abandon(h.id, async () => true)).toMatchObject({ settled: true });
      expect(h.causes()).toEqual([h.first.firstCause]);
    });

    test("an interrupted run keeps its history when the job recovers", async () => {
      const h = await outage("running");
      expect(
        createActivityStore(h.f.db, { writer: "after-restart" }).sweepStale(
          60_000,
          Date.now() + 120_000,
        ),
      ).toBe(1);
      const span = h.f.store.getSpan(h.runId);
      h.repair();
      await h.retry();
      expect(h.status(), "INTERRUPTED_RUN_RECOVERED").toEqual({
        unresolvedJobs: 0,
        firstCause: null,
      });
      expect(h.f.store.getSpan(h.runId), "INTERRUPTED_RUN_IMMUTABLE").toEqual(span);
    });

    for (const state of ["running", "uncertain"] as const)
      test(`a visit that could not take a ${state} job's lock proves nothing`, async () => {
        const h = await outage(state);
        const lock = new Database(`${h.f.state}/jobs/${h.id}/owner.lock`);
        lock.exec("BEGIN IMMEDIATE");
        try {
          await h.retry();
          expect(h.status(), "CONTENDED_VISIT_KEEPS_CAUSE").toEqual(h.first);
          h.repair();
          await h.retry();
          expect(h.status(), "CONTENDED_VISIT_KEEPS_CAUSE").toEqual(h.first);
          expect(h.attrs()["brain.compute.stuck"]).toBe(true);
        } finally {
          lock.exec("ROLLBACK");
          lock.close();
        }
        await h.drive();
        expect(h.status(), "INCONCLUSIVE_VISIT_STAYS_SLOW").toEqual(h.first);
        await h.retry();
        expect(h.status()).toEqual({ unresolvedJobs: 0, firstCause: null });
      });

    test("a restored credential the provider refuses keeps the cause", async () => {
      const h = await outage("running");
      h.repair();
      h.f.fake.failNext("command-status", { status: 403, code: "forbidden" });
      await h.retry();
      expect(h.f.fake.routes().at(-1)).toBe("command-status");
      expect(h.status(), "REFUSED_POLL_KEEPS_CAUSE").toEqual(h.first);
      await h.retry();
      expect(h.status()).toEqual({ unresolvedJobs: 0, firstCause: null });
    });

    for (const [fault, on] of [
      ["cause", "UPDATE OF resolved_at ON compute_settlement_failures"],
      ["stuck flag", "UPDATE OF attrs ON activity_spans"],
    ] as const)
      for (const action of ["IGNORE", `ABORT, '${SENTINEL}'`])
        test(`a refused ${fault} write (${action.split(",")[0]}) changes neither and retries`, async () => {
          const h = await outage("running");
          h.repair();
          h.f.db.exec(`CREATE TRIGGER refused BEFORE ${on} BEGIN SELECT RAISE(${action}); END`);
          await h.retry();
          await h.retry();
          expect(h.status(), "RECOVERY_WRITES_ARE_ATOMIC").toEqual(h.first);
          expect(h.attrs(), "RECOVERY_WRITES_ARE_ATOMIC").toMatchObject({
            "brain.compute.stuck": true,
            "brain.compute.uncertain": h.first.firstCause!.message,
          });
          h.f.db.exec("DROP TRIGGER refused");
          await h.retry();
          expect(h.status(), "RETRY_RECOVERY_WRITE").toEqual({
            unresolvedJobs: 0,
            firstCause: null,
          });
          expect(h.attrs()["brain.compute.stuck"]).toBe(false);
          expect(h.causes()).toEqual([h.first.firstCause]);
        });

    test("a visit another call overtook does not clear the cause", async () => {
      const h = await outage("running");
      h.repair();
      h.f.db.exec(`CREATE TRIGGER overtake AFTER UPDATE OF last_heartbeat_at ON activity_spans
        BEGIN UPDATE compute_hosted_jobs SET observed = 'uncertain/pending'; END`);
      await h.retry();
      expect(h.status(), "OVERTAKEN_VISIT_KEEPS_CAUSE").toEqual(h.first);
      expect(h.attrs()["brain.compute.stuck"]).toBe(true);
      h.f.db.exec("DROP TRIGGER overtake");
      await h.retry();
      expect(h.status()).toEqual({ unresolvedJobs: 0, firstCause: null });
    });

    test("a lost allocation clears only on an answered search, and its stuck flag once it runs", async () => {
      let now = Date.UTC(2026, 6, 12, 9);
      let key: string | undefined = SENTINEL;
      const f = fixture({
        host: {
          clock: () => now,
          driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 1 },
          credential: () => key,
        },
      });
      await f.begin("t-1");
      f.fake.failNext("create", { status: 409, code: "idempotency_key_reused" });
      const { id, state } = ok(
        await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })),
      ).job;
      expect(state).toBe("uncertain");
      const attrs = () => f.store.getSpan(`compute:${id}`)!.attrs;
      expect(attrs()["brain.compute.stuck"]).toBe(true);
      key = undefined;
      await f.host.drive();
      const first = f.host.recoveryStatus();
      expect(first.unresolvedJobs).toBe(1);
      key = SENTINEL;
      now += 120_000;
      f.fake.failNext("list", { status: 403, code: "forbidden" });
      await f.host.drive();
      expect(f.fake.routes().at(-1)).toBe("list");
      expect(f.host.recoveryStatus(), "REFUSED_SEARCH_KEEPS_CAUSE").toEqual(first);
      now += 120_000;
      await f.host.drive();
      expect(f.host.recoveryStatus()).toEqual({ unresolvedJobs: 0, firstCause: null });
      expect(f.db.query("SELECT observed FROM compute_hosted_jobs").get()).toEqual({
        observed: "running/pending",
      });
      expect(attrs(), "RESOLVED_UNCERTAINTY_NOT_STUCK").toMatchObject({
        "brain.compute.stuck": false,
        "brain.compute.uncertain": null,
      });
    });

    test("an uncertainty that resolves without an outage stops being stuck", async () => {
      const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
      await f.begin("t-1");
      f.fake.failNext("create", { status: 409, code: "idempotency_key_reused" });
      const { id, state } = ok(
        await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })),
      ).job;
      expect(state).toBe("uncertain");
      const attrs = () => f.store.getSpan(`compute:${id}`)!.attrs;
      expect(attrs()["brain.compute.stuck"]).toBe(true);
      await f.host.drive();
      expect(f.db.query("SELECT observed FROM compute_hosted_jobs").get()).toEqual({
        observed: "running/pending",
      });
      expect(attrs(), "RESOLVED_UNCERTAINTY_NOT_STUCK").toMatchObject({
        "brain.compute.stuck": false,
        "brain.compute.uncertain": null,
      });
    });

    test("a later outage whose cause is not saved is retried until it is", async () => {
      const h = await outage("running");
      h.repair();
      await h.retry();
      h.f.db.exec(`CREATE TRIGGER unsaved BEFORE INSERT ON compute_settlement_failures
        BEGIN SELECT RAISE(IGNORE); END`);
      await h.fail();
      expect(h.status()).toEqual({ unresolvedJobs: 0, firstCause: null });
      h.f.db.exec("DROP TRIGGER unsaved");
      await h.retry();
      expect(h.status(), "LATER_CAUSE_RETRIED").toMatchObject({
        unresolvedJobs: 1,
        firstCause: { jobId: h.id, site: "visit" },
      });
      expect(h.causes()).toEqual([h.first.firstCause, h.status().firstCause]);
      expect(
        h.f.db.query("SELECT failed_at, resolved_at FROM compute_settlement_failures").all(),
        "RESOLVED_CAUSE_RETAINED",
      ).toEqual([
        { failed_at: h.first.firstCause!.at, resolved_at: expect.any(Number) },
        { failed_at: h.status().firstCause!.at, resolved_at: null },
      ]);
    });

    for (const waiting of ["ledger", "usage"] as const)
      test(`a finished job awaiting its ${waiting} stays in recovery until it settles`, async () => {
        const h = await outage("running", "credential", true);
        let partial = true;
        if (waiting === "ledger")
          h.f.db.exec(`CREATE TRIGGER unpaid BEFORE UPDATE OF status ON compute_budget_reservations
            BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
        else {
          const { createBoatProvider } = await import("../../compute-boat/src/provider.js");
          const provider = createBoatProvider({
            now: () => h.f.vendorClock.now,
            sleep: async (ms) => {
              h.f.vendorClock.now += ms;
            },
          });
          await h.reboot({
            registry: {
              boat: {
                load: async () => ({
                  provider: {
                    ...provider,
                    // The provider can still be adding up a kept sandbox's cost.
                    usage: async (...args: Parameters<NonNullable<typeof provider.usage>>) => {
                      const cost = await provider.usage!(...args);
                      return partial ? { ...cost, coverage: "partial" } : cost;
                    },
                  },
                  keyEnv: "BRAIN_COMPUTE_BOAT_API_KEY",
                }),
              },
            },
            fetch: h.f.fake.fetch,
            callTimeoutMs: 5_000,
            lockWaitMs: 2_000,
            clock: { now: () => h.f.vendorClock.now },
          });
        }
        h.repair();
        await h.retry(700_000);
        expect(h.f.db.query("SELECT observed FROM compute_hosted_jobs").get()).toEqual({
          observed: "succeeded/retained",
        });
        expect(hostRow(h.f, h.id)).toBeNull();
        expect(h.status(), "AWAITING_SETTLEMENT_KEEPS_CAUSE").toEqual(h.first);
        expect(h.attrs()["brain.compute.stuck"]).toBe(true);
        partial = false;
        if (waiting === "ledger") h.f.db.exec("DROP TRIGGER unpaid");
        await h.retry();
        expect(hostRow(h.f, h.id)).toEqual(expect.any(Number));
        expect(h.status()).toEqual({ unresolvedJobs: 0, firstCause: null });
      });
  });

  test("normal running and uncertain jobs stay on the fast path while a sibling is blocked", async () => {
    let now = Date.UTC(2026, 6, 12, 9);
    let available = true;
    const host = {
      driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
      clock: () => now,
      credential(name: string) {
        return name === "BOAT_HEAVY_KEY" || available ? SENTINEL : undefined;
      },
    };
    const f = fixture({
      config: summary({ "boat-small": {}, "boat-heavy": { apiKeyEnv: "BOAT_HEAVY_KEY" } }),
      keys: { boat: ["BOAT_CI_KEY", "BOAT_HEAVY_KEY"] },
      host,
    });
    await f.begin("t-1");
    const call = f.host.forTurn(f.turn("t-1"));
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const stuck = ok(await call(run())).job;
    available = false;
    expect(await f.host.abandon(stuck.id, async () => true)).toMatchObject({ state: "releasing" });
    const running = ok(await call(run({ provider: "boat-heavy", argv: ["sleep", "30"] }))).job;
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const uncertain = ok(await call(run({ provider: "boat-heavy" }))).job;
    expect(uncertain.state).toBe("uncertain");
    for (let i = 0; i < 4; i++) await f.host.drive();
    const cause = f.host.recoveryStatus();
    expect(cause, "ONLY_BLOCKED_VISITS_BACK_OFF").toMatchObject({
      unresolvedJobs: 1,
      firstCause: { jobId: stuck.id, site: "visit" },
    });
    f.tick(60_000);
    await f.host.drive();
    expect(hostRow(f, running.id)).toBe(now);
    expect(hostRow(f, uncertain.id)).toBeNull();
    expect(await f.host.abandon(uncertain.id, async () => true)).toMatchObject({ settled: true });
    await f.host.close();
    const second = restart(f, host);
    await second.host.recover();
    await second.host.drive();
    expect(second.host.recoveryStatus(), "BLOCKED_CAUSE_SURVIVES_BOOT").toEqual(cause);
    available = true;
    now += 120_000;
    await second.host.drive();
    expect(second.host.recoveryStatus().unresolvedJobs).toBe(0);
    expect(f.fake.liveSandboxes()).toBe(0);
    expect(
      f.store
        .snapshotRun(`compute:${stuck.id}`)
        ?.events.filter((e) => e.eventType === "compute_settlement_failed"),
    ).toHaveLength(1);
  });

  test("missing core during restart defers cleanup and retries the admitted sandbox when restored", async () => {
    const f = fixture({
      config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
      host: { driver: { initialDelayMs: 60_000 } },
    });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    f.fake.failNext("delete", { status: 403, code: "forbidden" });
    expect(await f.host.abandon(id, async () => true)).toMatchObject({
      state: "abandoned",
      cleanup: "release_failed",
      settled: false,
    });
    await f.host.close();
    const requests = f.fake.requests.length;
    let available = false;
    let now = Date.UTC(2026, 6, 12, 9);
    const second = restart(f, {
      driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
      clock: () => now,
      core: async () => {
        if (!available) throw new Error("optional core unavailable");
        return import("@schlessera/brain/host");
      },
    });
    second.tick(60_000);
    await second.host.recover();
    expect(second.host.status(), "WAIT_FOR_CORE_BEFORE_CLEANUP").toMatchObject({
      core: "missing",
      openJobs: 1,
    });
    await second.host.drive();
    expect(second.host.recoveryStatus()).toMatchObject({
      unresolvedJobs: 1,
      firstCause: { site: "visit", jobId: id },
    });
    expect(f.fake.requests.length).toBe(requests);
    expect(f.fake.liveSandboxes()).toBe(1);
    expect(hostRow(f, id)).toBeNull();
    expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
    expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
    available = true;
    now += 120_000;
    await second.host.drive();
    expect(second.host.status(), "RELOAD_CORE_RETRY_CLEANUP").toMatchObject({
      core: "present",
      openJobs: 0,
      bindings: [{ package: "present" }],
    });
    expect(second.host.recoveryStatus().unresolvedJobs).toBe(0);
    expect(f.fake.liveSandboxes()).toBe(0);
    expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
    expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
      outcome: "error",
      attrs: { "brain.compute.cleanup": "released" },
    });
    expect(f.fake.routes().filter((r) => r === "delete")).toHaveLength(2);
  });

  test("a missing reservation still blocks overspend after restart but leaves unrelated scopes usable", async () => {
    const f = fixture({
      config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
      host: { driver: { initialDelayMs: 60_000 } },
    });
    await f.begin("t-1", "sess-ogygia", 1);
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const call = f.host.forTurn(f.turn("t-1"));
    const { id } = ok(await call(run())).job;
    f.db.exec(
      "CREATE TEMP TABLE saved AS SELECT * FROM compute_budget_reservations; DELETE FROM compute_budget_reservations",
    );
    expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
    expect(code(await call(run())), "MISSING_RESERVATION_STILL_BLOCKS").toBe("budget_exceeded");
    await f.host.close();
    const second = restart(f);
    await second.host.recover();
    await second.begin("t-2");
    expect(second.budgets.receipt("t-2").scopes.map((o) => o.costUsd)).toEqual([null, 0.6, 0.6]);
    await second.begin("t-3", "sess-aeaea");
    expect(second.budgets.receipt("t-3").scopes.map((o) => o.costUsd)).toEqual([null, null, 0.6]);
    expect(
      (await second.budgets.compute.reserve("loom-1", "t-3", "sess-aeaea", 0.25)).verdict,
    ).toBe("ok");
    f.db.exec("INSERT INTO compute_budget_reservations SELECT * FROM saved");
    await second.host.drive();
    expect(second.budgets.receipt("t-3").scopes.map((o) => o.costUsd)).toEqual([0.25, 0.25, 0.85]);
    expect(hostRow(f, id)).toEqual(expect.any(Number));
    second.tick(86_400_000);
    expect(second.budgets.receipt("t-2").scopes.map((o) => o.costUsd)).toEqual([null, 0.6, 0]);
  });

  test("settlement cannot move the admitted charge to another UTC day", async () => {
    const f = fixture({
      config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
      host: { driver: { initialDelayMs: 60_000 } },
    });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    f.db.exec(`CREATE TRIGGER damage_day AFTER UPDATE OF status ON compute_budget_reservations
      BEGIN UPDATE compute_budget_reservations SET day_start = 0 WHERE job_id = NEW.job_id; END`);
    expect(await f.host.abandon(id, async () => true), "ADMISSION_DAY_REQUIRED").toMatchObject({
      settled: false,
    });
    expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
    expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
    f.db.exec("DROP TRIGGER damage_day");
    await f.host.drive();
    expect(hostRow(f, id)).toEqual(expect.any(Number));
    expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
  });

  test("upgrading preserves active, unpriced and priced charges in each budget scope", async () => {
    const f = fixture();
    await f.begin("t-1");
    for (const id of ["loom-1", "loom-2", "loom-3"])
      await f.budgets.compute.reserve(id, "t-1", "sess-ogygia", 0.5);
    await f.budgets.compute.settle("loom-2", null);
    await f.budgets.compute.settle("loom-3", 0.25);
    f.db.exec(`DROP VIEW compute_pending_settlements;
      DROP INDEX compute_budget_reservations_active;
      DROP TABLE compute_budget_charges;
      DROP TRIGGER compute_track_job;
      DROP TABLE compute_unfinished_jobs;
      INSERT INTO compute_hosted_jobs
        (job_id, principal_id, session_id, turn_id, instance, instance_config, run_id, created_at, settled_at)
      SELECT job_id, 'odysseus', session_id, turn_id, 'boat-small', '{}', 'compute:' || job_id,
        reserved_at, CASE WHEN job_id = 'loom-3' THEN settled_at END FROM compute_budget_reservations`);
    f.db.exec(
      await Bun.file(
        new URL("../migrations/138_compute_budget_charges.sql", import.meta.url),
      ).text(),
    );
    const totals = () => f.budgets.receipt("t-1").scopes.map((o) => o.costUsd);
    expect(totals(), "BACKFILL_ADMITTED_CHARGES").toEqual([1.25, 1.25, 1.25]);
    f.db.exec("DELETE FROM compute_hosted_jobs");
    expect(
      f.db.query("SELECT job_id, orphan FROM compute_pending_settlements ORDER BY job_id").all(),
      "BACKFILL_UNFINISHED_JOBS",
    ).toEqual([
      { job_id: "loom-1", orphan: 0 },
      { job_id: "loom-2", orphan: 0 },
    ]);
    expect(await f.budgets.compute.settle("loom-1", 0.25)).toBe(true);
    expect(await f.budgets.compute.settle("loom-3", null)).toBe(false);
    f.db.exec("DELETE FROM compute_budget_reservations");
    expect(totals(), "SURVIVING_UPGRADED_CHARGES").toEqual([1, 1, 1]);
  });

  test("a changed settlement time rolls back the charge and retries the original reservation", async () => {
    const f = fixture();
    await f.begin("t-1");
    await f.budgets.compute.reserve("loom-1", "t-1", "sess-ogygia", 0.6);
    f.db.exec(`CREATE TRIGGER damage_stamp AFTER UPDATE OF status ON compute_budget_reservations
      BEGIN UPDATE compute_budget_reservations SET settled_at = NEW.settled_at + 1 WHERE job_id = NEW.job_id; END`);
    await expect(
      f.budgets.compute.settle("loom-1", 0.35),
      "VERIFY_CHARGE_TIMESTAMP",
    ).rejects.toThrow();
    expect(reservation(f, "loom-1")).toEqual({ status: "active", actual_usd: null });
    expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
    f.db.exec("DROP TRIGGER damage_stamp");
    expect(await f.budgets.compute.settle("loom-1", 0.35)).toBe(true);
    expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.35, 0.35, 0.35]);
  });

  test("a second writer cannot reduce the admitted charge or replace its verified price", async () => {
    const f = fixture();
    await f.begin("t-1");
    await f.budgets.compute.reserve("loom-1", "t-1", "sess-ogygia", 0.6);
    const change = (sql: string) => () => f.db.exec(`UPDATE compute_budget_charges SET ${sql}`);
    expect(change("reserved_usd = 0"), "PROTECT_ADMISSION_AMOUNT").toThrow();
    expect(change("actual_usd = 0, settled_at = reserved_at")).toThrow();
    expect(await f.budgets.compute.settle("loom-1", 0.35)).toBe(true);
    expect(change("actual_usd = 0")).toThrow();
    f.db.exec("DELETE FROM compute_budget_reservations");
    expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.35, 0.35, 0.35]);
  });

  test("a damaged admission is refused before a sandbox is allocated", async () => {
    const f = fixture({ config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }) });
    await f.begin("t-1");
    f.db.exec(`CREATE TRIGGER wrong_admission AFTER INSERT ON compute_budget_reservations
      BEGIN UPDATE compute_budget_reservations SET reserved_usd = 0 WHERE job_id = NEW.job_id; END`);
    expect(code(await f.host.forTurn(f.turn("t-1"))(run())), "VERIFY_ADMISSION_WRITE").toBe(
      "accounting_unavailable",
    );
    expect(f.fake.created()).toBe(0);
    expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([null, null, null]);
  });

  test("an unknown charge keeps the admitted amount through a damaged write and restart", async () => {
    const f = fixture({
      config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
      host: { driver: { initialDelayMs: 60_000 } },
    });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    f.db.exec(`CREATE TRIGGER damage_charge AFTER UPDATE OF status ON compute_budget_reservations
      BEGIN UPDATE compute_budget_reservations SET reserved_usd = 0 WHERE job_id = NEW.job_id; END`);
    expect(await f.host.abandon(id, async () => true), "ADMITTED_CHARGE_REQUIRED").toMatchObject({
      settled: false,
    });
    const requests = f.fake.requests.length;
    expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
    expect(f.budgets.receipt("t-1").scopes[0]!.costUsd, "RESERVATION_ROLLED_BACK").toBeCloseTo(0.6);
    expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
    expect(hostRow(f, id)).toBeNull();
    await f.host.close();
    f.db.exec("DROP TRIGGER damage_charge");
    await restart(f).host.recover();
    expect(hostRow(f, id)).toEqual(expect.any(Number));
    expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
    expect(f.budgets.receipt("t-1").scopes[0]!.costUsd).toBeCloseTo(0.6);
    expect(f.fake.requests.length).toBe(requests);
  });

  test("orphan recovery rolls back a write that loses the surviving charge", async () => {
    const f = fixture();
    await f.begin("t-1");
    await f.budgets.compute.reserve("loom-1", "t-1", "sess-ogygia", 0.6);
    f.db.exec(`CREATE TRIGGER damage_orphan AFTER UPDATE OF status ON compute_budget_reservations
      BEGIN UPDATE compute_budget_reservations SET reserved_usd = NULL WHERE job_id = NEW.job_id; END`);
    await f.host.recover();
    expect(reservation(f, "loom-1"), "ORPHAN_CHARGE_REQUIRED").toEqual({
      status: "active",
      actual_usd: null,
    });
    f.db.exec("DROP TRIGGER damage_orphan");
    await f.host.drive();
    expect(reservation(f, "loom-1"), "AUTOMATIC_ORPHAN_RETRY").toEqual({
      status: "settled",
      actual_usd: null,
    });
    expect(f.budgets.receipt("t-1").scopes[0]!.costUsd).toBeCloseTo(0.6);
  });

  for (const missing of [false, true])
    test(`an orphan keeps its charge and one owner cause until automatic repair (missing=${missing})`, async () => {
      let now = Date.UTC(2026, 6, 12, 9);
      const host = {
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
        clock: () => now,
      };
      const f = fixture({ host });
      await f.begin("t-1", "sess-ogygia", 1);
      const id = "loom-1";
      await f.budgets.compute.reserve(id, "t-1", "sess-ogygia", 0.6);
      if (missing)
        f.db.exec(
          "CREATE TEMP TABLE saved AS SELECT * FROM compute_budget_reservations; DELETE FROM compute_budget_reservations",
        );
      else
        f.db
          .exec(`CREATE TRIGGER reject_orphan BEFORE UPDATE OF status ON compute_budget_reservations
          WHEN NEW.job_id='loom-1' BEGIN SELECT RAISE(IGNORE); END`);
      await f.host.recover();
      expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
      await f.host.drive();
      const cause = f.host.recoveryStatus();
      expect(cause, "ORPHAN_RECOVERY_VISIBLE").toMatchObject({
        unresolvedJobs: 1,
        firstCause: { site: "budget", jobId: id, at: now },
      });
      expect(f.host.status().openJobs).toBe(0);
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
      expect((await f.budgets.compute.reserve("loom-2", "t-1", "sess-ogygia", 0.6)).verdict).toBe(
        "exceeded",
      );
      expect(f.fake.requests).toHaveLength(0);
      await f.host.close();
      now += 120_000;
      const second = restart(f, host);
      await second.host.recover();
      await second.host.drive();
      expect(second.host.recoveryStatus(), "ORPHAN_CAUSE_SURVIVES_RESTART").toEqual(cause);
      if (missing) f.db.exec("INSERT INTO compute_budget_reservations SELECT * FROM saved");
      else f.db.exec("DROP TRIGGER reject_orphan");
      await second.host.drive();
      expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
      await second.begin("t-2", "sess-aeaea");
      const other = ok(
        await second.host.forTurn(second.turn("t-2", { sessionId: () => "sess-aeaea" }))(run()),
      );
      await second.host.drive();
      expect(hostRow(f, other.job.id)).toEqual(expect.any(Number));
      expect(second.host.recoveryStatus()).toEqual(cause);
      const requests = f.fake.requests.length;
      now += 120_000;
      await second.host.drive();
      expect(reservation(f, id), "ORPHAN_REPAIR_CLEARS_CAUSE").toEqual({
        status: "settled",
        actual_usd: null,
      });
      expect(second.host.recoveryStatus()).toEqual({ unresolvedJobs: 0, firstCause: null });
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
      expect(f.fake.requests.length).toBe(requests);
    });

  for (const [evidence, restore] of [
    [
      "Activity",
      `INSERT INTO activity_run_rollups (run_id, origin, name, started_at, detail_pruned)
        VALUES ('compute:' || NEW.job_id, 'compute', 'compute_job', 1, 1)`,
    ],
    ["unfinished job", "INSERT INTO compute_unfinished_jobs (job_id) VALUES (NEW.job_id)"],
  ] as const)
    test(`an orphan cannot settle over ${evidence} restored during the ledger write`, async () => {
      const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
      await f.begin("t-1");
      await f.budgets.compute.reserve("loom-1", "t-1", "sess-ogygia", 0.6);
      f.db
        .exec(`CREATE TRIGGER restore_activity AFTER UPDATE OF status ON compute_budget_reservations
      BEGIN ${restore}; END`);
      await f.host.recover();
      expect(reservation(f, "loom-1"), "ORPHAN_ACTIVITY_RACE").toEqual({
        status: "active",
        actual_usd: null,
      });
      expect(f.store.runRollup!("compute:loom-1")).toBeNull();
      f.db.exec("DROP TRIGGER restore_activity");
      await f.host.drive();
      expect(reservation(f, "loom-1")).toEqual({ status: "settled", actual_usd: null });
    });

  test("an orphan write rolls back if the host admission arrives during the ledger transaction", async () => {
    const f = fixture({ host: { driver: { initialDelayMs: 60_000 }, activity: undefined } });
    await f.begin("t-1");
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] }))).job;
    await f.host.close();
    // Withhold all admission evidence and the file so the retry gets as
    // far as the writer. Its trigger restores the binding during commit.
    const path = `${f.state}/jobs/${id}/job.json`;
    renameSync(path, path + ".saved");
    f.db.exec(`CREATE TEMP TABLE saved_job AS SELECT * FROM compute_hosted_jobs;
      DELETE FROM compute_hosted_jobs;
      DELETE FROM compute_unfinished_jobs;
      CREATE TEMP TRIGGER restore_admission AFTER UPDATE OF status ON compute_budget_reservations
        BEGIN INSERT INTO compute_hosted_jobs SELECT * FROM saved_job; END`);
    const second = restart(f);
    await second.host.recover();
    expect(reservation(f, id), "ORPHAN_ADMISSION_RACE").toEqual({
      status: "active",
      actual_usd: null,
    });
    expect(f.db.query("SELECT * FROM compute_hosted_jobs").all()).toEqual([]);
    f.db.exec(
      "DROP TRIGGER restore_admission; INSERT INTO compute_hosted_jobs SELECT * FROM saved_job",
    );
    renameSync(path + ".saved", path);
    second.tick(700_000);
    await second.host.drive();
    expect(hostRow(f, id)).toEqual(expect.any(Number));
    expect(f.fake.liveSandboxes()).toBe(0);
  });

  test("orphan recovery rechecks a restored host record before retrying the budget", async () => {
    const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] }))).job;
    await f.host.close();
    f.db.exec(`CREATE TEMP TABLE saved_job AS SELECT * FROM compute_hosted_jobs;
      DELETE FROM compute_hosted_jobs;`);
    const second = restart(f);
    await second.host.recover();
    f.db.exec("INSERT INTO compute_hosted_jobs SELECT * FROM saved_job");
    await second.host.drive();
    expect(reservation(f, id), "NEVER_ORPHAN_A_LIVE_JOB").toEqual({
      status: "active",
      actual_usd: null,
    });
    expect(f.fake.liveSandboxes()).toBe(1);
    second.tick(700_000);
    await second.host.drive();
    expect(hostRow(f, id), "RESTORED_HOST_RESUMES_DRIVER").toEqual(expect.any(Number));
    expect(f.fake.liveSandboxes()).toBe(0);
  });

  for (const [site, write] of [
    ["budget", "UPDATE OF status ON compute_budget_reservations"],
    ["activity", "INSERT ON activity_run_rollups"],
    ["host", "UPDATE OF settled_at ON compute_hosted_jobs"],
    ["host", "DELETE ON compute_unfinished_jobs"],
  ] as const)
    test(`persistent ${site} failure records one cause and retries after a restart (${write})`, async () => {
      let now = Date.UTC(2026, 6, 12, 9);
      const logs: unknown[] = [];
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: {
          clock: () => now,
          driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
          log: { enabled: () => true, emit: (record: unknown) => logs.push(record) },
        },
      });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      const runId = `compute:${id}`;
      const events = () =>
        f.store
          .snapshotRun(runId)
          ?.events.filter((e) => e.eventType === "compute_settlement_failed");
      f.db.exec(`CREATE TRIGGER refuse_settlement BEFORE ${write} BEGIN SELECT RAISE(IGNORE); END`);
      expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
      const requests = f.fake.requests.length;
      await f.host.drive();
      expect(events()).toEqual([]);
      now += 1;
      await f.host.drive();
      const cause = {
        jobId: id,
        site,
        at: now,
        errorClass: "ComputeVerificationError",
        errorCode: null,
        message: expect.any(String),
      };
      expect(events(), "SETTLEMENT_FAILURE_VISIBLE").toEqual([
        expect.objectContaining({ payload: cause }),
      ]);
      // Ignoring the rollup insert leaves a closed, immutable span with no rollup.
      expect(f.store.getSpan(runId)?.attrs["brain.compute.stuck"]).toBe(site === "budget");
      expect(f.store.getSpan(runId)?.outcome).toBe(site === "budget" ? null : "error");
      expect(f.store.runRollup!(runId)?.outcome ?? null).toBe(site === "host" ? "error" : null);
      expect(f.budgets.receipt("t-1").scopes[0]!.costUsd).toBeCloseTo(0.6);
      for (let i = 0; i < 5; i++) {
        now += 120_000;
        await f.host.drive();
      }
      expect(events()).toHaveLength(1);
      const { errorCode: _absent, ...logged } = cause;
      expect(logs.filter((l) => JSON.stringify(l).includes("slow reconciliation"))).toEqual([
        expect.objectContaining({ attributes: { ...logged, retrying: true } }),
      ]);
      expect(hostRow(f, id)).toBeNull();
      await f.host.close();
      const second = restart(f);
      await second.host.recover();
      const status = () => second.host.recoveryStatus();
      expect(status(), "DURABLE_SETTLEMENT_FAILURE").toEqual({
        unresolvedJobs: 1,
        firstCause: cause,
      });
      expect(events()).toHaveLength(1);
      f.db.exec("DROP TRIGGER refuse_settlement");
      await second.host.drive();
      expect(hostRow(f, id)).toEqual(expect.any(Number));
      expect(status()).toEqual({ unresolvedJobs: 0, firstCause: null });
      expect(f.store.getSpan(runId)?.outcome).toBe("error");
      expect(f.fake.requests.length).toBe(requests);
    });

  for (const [site, damage] of [
    ["publication", null],
    ["observation", "RAISE(ABORT, 'observation refused')"],
    ["observation", "RAISE(IGNORE)"],
  ] as const)
    for (const swept of [false, true])
      test(`repeated ${site} interruption (${damage ?? "after ledger"}, swept=${swept}) reaches owner status`, async () => {
        let now = Date.UTC(2026, 6, 12, 9);
        let blocked = true;
        const f = fixture({
          config: summary({ "boat-small": { retainOnRelease: true, hourlyCeilingUsd: 0.6 } }),
          host: {
            clock: () => now,
            driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
          },
          beforePublish() {
            if (
              site === "publication" &&
              blocked &&
              f.db.query("SELECT 1 FROM compute_budget_reservations WHERE status = 'settled'").get()
            )
              throw new Error(SENTINEL);
          },
        });
        await f.begin("t-1");
        const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "30"] }))).job;
        const runId = `compute:${id}`;
        if (swept) {
          const sweep = createActivityStore(f.db, { writer: "after-restart" });
          expect(sweep.sweepStale(60_000, Date.now() + 120_000)).toBe(1);
        }
        if (damage)
          f.db.exec(
            `CREATE TRIGGER interrupt_observed BEFORE UPDATE OF observed ON compute_hosted_jobs BEGIN SELECT ${damage}; END`,
          );
        f.tick(60_000);
        await f.host.drive();
        expect(reservation(f, id)).toMatchObject({
          status: "settled",
          actual_usd: expect.any(Number),
        });
        const requests = f.fake.requests.length;
        const totals = () => f.budgets.receipt("t-1").scopes.map((o) => o.costUsd);
        const first = totals();
        await f.host.drive();
        const cause = f.host.recoveryStatus();
        expect(cause, "PUBLISH_FAILURE_REPORTED").toMatchObject({
          unresolvedJobs: 1,
          firstCause: { site, jobId: id, at: now },
        });
        expect(hostRow(f, id)).toBeNull();
        now += 120_000;
        await f.host.drive();
        expect(f.host.recoveryStatus()).toEqual(cause);
        const events = f.store
          .snapshotRun(runId)
          ?.events.filter((e) => e.eventType === "compute_settlement_failed");
        expect(events, "PUBLISH_FAILURE_EVENT").toEqual([
          expect.objectContaining({ payload: cause.firstCause }),
        ]);
        expect(JSON.stringify(f.store.snapshotRun(runId))).not.toContain(SENTINEL);
        expect(f.store.getSpan(runId)?.outcome).toBe(swept ? "interrupted" : null);
        blocked = false;
        if (damage) f.db.exec("DROP TRIGGER interrupt_observed");
        now += 120_000;
        await f.host.drive();
        expect(hostRow(f, id)).toBe(now);
        expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
        expect(f.store.getSpan(runId)?.outcome).toBe(swept ? "interrupted" : "success");
        expect(f.fake.requests.length).toBe(requests);
        expect(totals()).toEqual(first);
      });

  for (const site of ["visit", "budget", "publication"] as const)
    test(`recovery keeps unexpected ${site} errors out of hosted diagnostics`, async () => {
      let now = Date.UTC(2026, 6, 12, 9);
      let blocked = true;
      const logs: unknown[] = [];
      const f = fixture({
        host: {
          clock: () => now,
          driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
          log: { enabled: () => true, emit: (record: unknown) => logs.push(record) },
        },
        beforePublish(path) {
          if (!blocked || site === "budget" || !existsSync(path)) return;
          // The previous publish shows whether this is the ledger intent
          // or the terminal job after the ledger has committed.
          const prior = JSON.parse(readFileSync(path, "utf8"));
          if (
            prior.state === "abandoned" &&
            Boolean(prior.reservation.settlementPending) === (site === "publication")
          )
            throw new Error(SENTINEL);
        },
      });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      const runId = `compute:${id}`;
      const file = Bun.file(`${f.state}/jobs/${id}/job.json`);
      if (site === "budget") {
        f.db.exec(`CREATE TRIGGER refused BEFORE UPDATE OF status ON compute_budget_reservations
          BEGIN SELECT RAISE(ABORT, '${SENTINEL}'); END`);
        expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
      } else {
        await expect(f.host.abandon(id, async () => true)).rejects.toThrow(SENTINEL);
      }
      const requests = f.fake.requests.length;
      await f.host.drive();
      expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
      await f.host.drive();
      const cause = f.host.recoveryStatus().firstCause;
      expect(cause, "PRIVATE_VISIT_CATEGORY").toMatchObject({
        jobId: id,
        site,
        ...(site === "budget"
          ? { errorClass: "SQLiteError", errorCode: "SQLITE_CONSTRAINT" }
          : { errorClass: "Error", errorCode: null }),
      });
      expect(reservation(f, id)).toEqual({
        status: site === "publication" ? "settled" : "active",
        actual_usd: null,
      });
      expect(JSON.stringify(f.store.snapshotRun(runId)), "PRIVATE_VISIT_ACTIVITY").not.toContain(
        SENTINEL,
      );
      expect(f.store.getSpan(runId)).toMatchObject({
        outcome: null,
        attrs: { "brain.compute.uncertain": cause!.message },
      });
      expect(await file.text(), "PRIVATE_VISIT_RECEIPT").not.toContain(SENTINEL);
      const status = await f.host.forTurn(f.turn("t-1"))(job("brain_compute_status", id));
      expect(
        JSON.stringify([cause, logs, status, f.host.status(), f.governance]),
        "PRIVATE_VISIT_DIAGNOSTICS",
      ).not.toContain(SENTINEL);
      blocked = false;
      if (site === "budget") f.db.exec("DROP TRIGGER refused");
      now += 120_000;
      await f.host.drive();
      expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
      expect(hostRow(f, id)).toBe(now);
      expect(f.fake.requests).toHaveLength(requests);
      expect(f.store.getSpan(runId)).toMatchObject({
        outcome: "error",
        attrs: { "brain.compute.stuck": false },
      });
      expect(JSON.stringify(f.store.snapshotRun(runId))).not.toContain(SENTINEL);
    });

  test("the owner cause retries a suppressed diagnostic write without Activity detail", async () => {
    let now = Date.UTC(2026, 6, 12, 9);
    const f = fixture({
      host: {
        clock: () => now,
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
      },
    });
    await f.begin("t-1");
    f.db
      .exec(`CREATE TRIGGER refuse_detail BEFORE INSERT ON activity_spans BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER refuse_diagnostic BEFORE INSERT ON compute_settlement_failures BEGIN SELECT RAISE(IGNORE); END`);
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
    await f.host.drive();
    await f.host.drive();
    expect(hostRow(f, id)).toBeNull();
    f.db.exec("DROP TRIGGER refuse_diagnostic");
    now += 120_000;
    await f.host.drive();
    expect(f.host.recoveryStatus(), "RETRY_SETTLEMENT_DIAGNOSTIC").toMatchObject({
      unresolvedJobs: 1,
      firstCause: { jobId: id, site: "activity" },
    });
    expect(f.store.getSpan(`compute:${id}`)).toBeNull();
    f.db.exec("DROP TRIGGER refuse_detail");
    now += 120_000;
    await f.host.drive();
    expect(hostRow(f, id)).toBe(now);
    expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
  });

  test("a missing job's failed settlement backs off without delaying a sibling", async () => {
    let now = Date.UTC(2026, 6, 12, 9);
    const f = fixture({
      host: {
        clock: () => now,
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
      },
    });
    await f.begin("t-1");
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    f.db.query("UPDATE compute_hosted_jobs SET instance_config = '{' WHERE job_id = ?").run(id);
    f.db.exec(`CREATE TRIGGER refuse_missing BEFORE UPDATE OF status ON compute_budget_reservations
      WHEN NEW.turn_id = 't-1' BEGIN SELECT RAISE(ABORT, '${SENTINEL}'); END`);
    await f.host.drive();
    await f.host.drive();
    const events = f.store.snapshotRun(`compute:${id}`)?.events;
    expect(
      events?.some((e) => e.eventType === "compute_settlement_failed"),
      "MISSING_JOB_CAUSE",
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain(SENTINEL);
    expect(JSON.stringify(f.host.recoveryStatus())).not.toContain(SENTINEL);
    f.db.exec("DROP TRIGGER refuse_missing");
    await f.begin("t-2");
    const other = ok(await f.host.forTurn(f.turn("t-2"))(run())).job;
    now += 119_999;
    for (let i = 0; i < 4; i++) await f.host.drive();
    expect(hostRow(f, other.id)).toEqual(expect.any(Number));
    expect(hostRow(f, id), "PENDING_SETTLEMENT_BACKOFF").toBeNull();
    now += 1;
    await f.host.drive();
    expect(hostRow(f, id)).toBe(now);
    expect(f.host.recoveryStatus()).toEqual({ unresolvedJobs: 0, firstCause: null });
  });

  test("a ledger write that persisted the wrong price rolls back for retry without blocking another job", async () => {
    let now = Date.UTC(2026, 6, 12, 9);
    const f = fixture({
      host: { clock: () => now, driver: { initialDelayMs: 60_000, maxDelayMs: 120_000 } },
    });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const call = f.host.forTurn(f.turn("t-1"));
    const { id } = ok(await call(run())).job;
    f.db.exec(`CREATE TRIGGER wrong_price AFTER UPDATE OF status ON compute_budget_reservations
      WHEN NEW.turn_id = 't-1' BEGIN
        UPDATE compute_budget_reservations SET actual_usd = 0 WHERE job_id = NEW.job_id;
      END`);
    expect(await f.host.abandon(id, async () => true), "WRONG_PRICE_ROLLED_BACK").toMatchObject({
      settled: false,
    });
    expect(reservation(f, id), "PRESERVE_ACTIVE_RESERVATION").toEqual({
      status: "active",
      actual_usd: null,
    });
    await f.begin("t-2");
    const other = ok(await f.host.forTurn(f.turn("t-2"))(run())).job;
    for (let i = 0; i < 5; i++) await f.host.drive();
    expect(hostRow(f, other.id)).toEqual(expect.any(Number));
    expect(f.store.runRollup!(`compute:${other.id}`)?.outcome).toBe("success");
    expect(hostRow(f, id)).toBeNull();
    f.db.exec("DROP TRIGGER wrong_price");
    now += 120_000;
    await f.host.drive();
    expect(hostRow(f, id)).toEqual(expect.any(Number));
    expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
  });

  test("recovery accepts the existing unknown settlement and preserves its first timestamp", async () => {
    const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    expect(await f.budgets.compute.settle(id, null)).toBe(true);
    const record = () =>
      f.db.query("SELECT * FROM compute_budget_reservations WHERE job_id = ?").get(id);
    const first = record();
    f.tick(60_000);
    expect(await f.host.abandon(id, async () => true), "MATCHING_RESERVATION_REPLAY").toMatchObject(
      { settled: true },
    );
    expect(record()).toEqual(first);
    expect(f.store.runRollup!(`compute:${id}`)?.outcome).toBe("error");
  });

  for (const [failure, write] of [
    [
      "zero instead of unpriced",
      "UPDATE compute_budget_reservations SET reserved_usd = 0 WHERE job_id = NEW.job_id",
    ],
    [
      "shifted day",
      "UPDATE compute_budget_reservations SET day_start = 0 WHERE job_id = NEW.job_id",
    ],
    [
      "span reason",
      "UPDATE activity_spans SET outcome_reason = 'release_failed' WHERE span_id = NEW.run_id",
    ],
    ["span cost", "UPDATE activity_spans SET cost_usd = 0 WHERE span_id = NEW.run_id"],
    [
      "false digest gap",
      "UPDATE activity_run_rollups SET failure_reason = 'digest coverage gap' WHERE run_id = NEW.run_id",
    ],
    [
      "rollup reason",
      "UPDATE activity_run_rollups SET failure_reason = 'release_failed' WHERE run_id = NEW.run_id",
    ],
    ["rollup price", "UPDATE activity_run_rollups SET cost_usd = 0 WHERE run_id = NEW.run_id"],
    ...[0, 0.3].map(
      (price) =>
        [
          `effective price ${price}`,
          `UPDATE activity_run_rollups SET effective_cost_usd = ${price} WHERE run_id = NEW.run_id`,
        ] as const,
    ),
    [
      "billing mode",
      "UPDATE activity_run_rollups SET billing_mode = 'subscription' WHERE run_id = NEW.run_id",
    ],
    [
      "pricing estimate",
      "UPDATE activity_run_rollups SET pricing_estimate = 0 WHERE run_id = NEW.run_id",
    ],
    [
      "span billing",
      `UPDATE activity_spans SET attrs = json_set(attrs, '$."brain.billing_mode"', 'subscription') WHERE span_id = NEW.run_id`,
    ],
    ...[
      ["cleanup", "'release_failed'"],
      ["stuck", "json('true')"],
      ["cost_coverage", "'complete'"],
      ["retained_until", "1"],
      ["job", "'another-job'"],
    ].map(
      ([attr, value]) =>
        [
          `span ${attr}`,
          `UPDATE activity_spans SET attrs = json_set(attrs, '$."brain.compute.${attr}"', ${value}) WHERE span_id = NEW.run_id`,
        ] as const,
    ),
    [
      "wrong observation",
      "UPDATE compute_hosted_jobs SET observed = 'succeeded/retained' WHERE job_id = NEW.job_id",
    ],
    ["disappearing", "DELETE FROM compute_hosted_jobs WHERE job_id = NEW.job_id"],
    ["mismatched", "UPDATE compute_hosted_jobs SET turn_id = 't-2' WHERE job_id = NEW.job_id"],
    ["uncommitted", "UPDATE compute_hosted_jobs SET settled_at = NULL WHERE job_id = NEW.job_id"],
    [
      "inconsistent ledger",
      "UPDATE compute_budget_reservations SET actual_usd = 0 WHERE job_id = NEW.job_id",
    ],
  ] as const)
    test(`host settlement rolls back and recovers after restart (${failure})`, async () => {
      const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      f.db.exec(`CREATE TRIGGER damage_host AFTER UPDATE OF settled_at ON compute_hosted_jobs
        WHEN NEW.settled_at IS NOT NULL BEGIN ${write}; END`);
      expect(await f.host.abandon(id, async () => true), "DURABLE_HOST_SETTLEMENT").toMatchObject({
        state: "abandoned",
        cleanup: "released",
        settled: false,
      });
      const before = f.store.getSpan(`compute:${id}`);
      expect(before?.outcome).toBe("error");
      const requests = f.fake.requests.length;
      await f.host.drive();
      expect(hostRow(f, id)).toBeNull();
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      await f.host.close();
      f.db.exec("DROP TRIGGER damage_host");
      const second = restart(f);
      await second.host.recover();
      expect(hostRow(f, id)).toEqual(expect.any(Number));
      expect(second.store.getSpan(`compute:${id}`)).toEqual(before);
      expect(f.fake.requests.length).toBe(requests);
    });

  test("a concurrent host settlement preserves the original stamp and needs no retry", async () => {
    const created = Date.UTC(2026, 6, 12, 9);
    let now = created;
    const f = fixture({ host: { clock: () => now, driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    f.db.exec(`CREATE TRIGGER concurrent_host BEFORE UPDATE OF settled_at ON compute_hosted_jobs
      WHEN NEW.settled_at = NEW.created_at + 2 BEGIN
        UPDATE compute_hosted_jobs SET settled_at = NEW.created_at + 1 WHERE job_id = NEW.job_id;
        SELECT RAISE(IGNORE);
      END`);
    now += 2;
    expect(await f.host.abandon(id, async () => true), "CONCURRENT_HOST_SETTLED").toMatchObject({
      settled: true,
    });
    expect(hostRow(f, id), "FIRST_HOST_STAMP").toBe(created + 1);
    expect(f.host.status().openJobs).toBe(0);
  });

  test("a concurrent budget settlement preserves the first charge and reports no direct write", async () => {
    const f = fixture();
    await f.begin("t-1");
    const id = "loom-1";
    await f.budgets.compute.reserve(id, "t-1", "sess-ogygia", 0.6);
    f.tick(2);
    f.db
      .exec(`CREATE TRIGGER concurrent_budget BEFORE UPDATE OF settled_at ON compute_budget_reservations
      WHEN NEW.settled_at = NEW.reserved_at + 2 BEGIN
        UPDATE compute_budget_reservations SET settled_at = NEW.reserved_at + 1,
          status = 'settled', actual_usd = NEW.actual_usd WHERE job_id = NEW.job_id;
        SELECT RAISE(IGNORE);
      END`);
    expect(await f.budgets.compute.settle(id, 0.35), "CONCURRENT_BUDGET_SETTLED").toBe(false);
    expect(await f.budgets.compute.settle(id, null)).toBe(false);
    expect(
      f.db
        .query(
          "SELECT actual_usd, settled_at - reserved_at AS delta FROM compute_budget_reservations WHERE job_id = ?",
        )
        .get(id),
    ).toEqual({ actual_usd: 0.35, delta: 1 });
  });

  for (const priced of [false, true])
    test(`restart replays the ${priced ? "known" : "unknown"} price after the ledger commits but the job save fails`, async () => {
      let failed = false;
      const f = fixture({
        config: summary({ "boat-small": { retainOnRelease: true, hourlyCeilingUsd: 0.6 } }),
        host: { driver: { initialDelayMs: 60_000 } },
        beforePublish() {
          if (
            !failed &&
            f.db.query("SELECT 1 FROM compute_budget_reservations WHERE status = 'settled'").get()
          ) {
            failed = true;
            throw new Error("interrupted after the budget commit");
          }
        },
      });
      await f.begin("t-1");
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "30"] }))).job;
      if (!priced) f.fake.failNext("usage", { status: 403, code: "forbidden" });
      f.tick(60_000);
      await f.host.drive();
      expect(failed, "INTERRUPTED_AFTER_LEDGER_COMMIT").toBe(true);
      const original = reservation(f, id) as { status: string; actual_usd: number | null };
      expect(original.status).toBe("settled");
      if (priced) expect(original.actual_usd).toBeGreaterThan(0);
      else expect(original.actual_usd).toBeNull();
      expect(hostRow(f, id)).toBeNull();
      expect(f.fake.routes().filter((r) => r === "usage")).toHaveLength(1);
      const requests = f.fake.requests.length;
      await f.host.close();
      // A fresh read could now return a price for the unknown charge, or lose a real one.
      if (priced) f.fake.failNext("usage", { status: 403, code: "forbidden" });
      const second = restart(f);
      await second.host.recover();
      for (let i = 0; i < 10; i++) await second.host.drive();
      expect(second.host.status().openJobs, "REPLAY_ORIGINAL_SETTLEMENT").toBe(0);
      expect(reservation(f, id)).toEqual(original);
      expect(f.fake.requests.length, "NO_USAGE_AFTER_SETTLEMENT_INTENT").toBe(requests);
      expect(second.store.runRollup!(`compute:${id}`)).toMatchObject({
        outcome: "success",
        costUsd: original.actual_usd,
      });
      expect(f.budgets.receipt("t-1").scopes[0]!.costUsd).toBeCloseTo(original.actual_usd ?? 0.6);
    });

  test("a ledger settle that fails keeps the job open and is retried until it commits", async () => {
    let f!: Fixture;
    let failing = true;
    let now = Date.UTC(2026, 6, 12, 9);
    f = fixture({
      host: {
        clock: () => now,
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000 },
        budgets: {
          compute: {
            reserve: (
              jobId: string,
              turnId: string,
              sessionId: string | null,
              usd: number | null,
            ) => f.budgets.compute.reserve(jobId, turnId, sessionId, usd),
            async settle(jobId: string, usd: number | null) {
              if (failing) throw new Error("ledger write failed");
              return f.budgets.compute.settle(jobId, usd);
            },
          },
        } as never,
      },
    });
    await f.begin("t-1");
    const started = ok(await f.host.forTurn(f.turn("t-1"))(run()));
    for (let i = 0; i < 8; i++) await f.host.drive();
    expect(
      {
        released: f.fake.liveSandboxes(),
        reservation: reservation(f, started.job.id),
        row: hostRow(f, started.job.id),
        outcome: f.store.getSpan(`compute:${started.job.id}`)!.outcome,
      },
      "FAILED_SETTLE_KEEPS_JOB_OPEN",
    ).toEqual({
      released: 0,
      reservation: { status: "active", actual_usd: null },
      row: null,
      outcome: null,
    });
    failing = false;
    now += 120_000;
    for (let i = 0; i < 3; i++) await f.host.drive();
    expect(reservation(f, started.job.id), "HOST_SETTLE_RETRIED").toEqual({
      status: "settled",
      actual_usd: null,
    });
    expect(
      {
        row: hostRow(f, started.job.id) !== null,
        outcome: f.store.getSpan(`compute:${started.job.id}`)!.outcome,
      },
      "SETTLED_AFTER_LEDGER_COMMITS",
    ).toEqual({ row: true, outcome: "success" });
  });

  for (const step of ["exec", "allocate"] as const)
    test(`a damaged admission cannot accept an uncertain ${step} outcome`, async () => {
      let now = Date.UTC(2026, 6, 12, 9);
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: {
          clock: () => now,
          driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
        },
      });
      await f.begin("t-1");
      if (step === "exec") f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      else f.fake.failNext("create", { status: 409, code: "idempotency_key_reused" });
      const { id, state } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      expect(state).toBe("uncertain");
      const requests = f.fake.requests.length;
      f.db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM compute_hosted_jobs;
        UPDATE compute_hosted_jobs SET instance_config = '{'`);
      let decisions = 0;
      const accept = async () => ++decisions === 1;
      await f.host.drive();
      await f.host.drive();
      expect(hostRow(f, id), "NEVER_AUTO_ABANDON_UNCERTAIN").toBeNull();
      expect(await f.host.abandon(id, accept)).toBe("unavailable");
      expect(decisions).toBe(0);
      expect(f.host.recoveryStatus()).toMatchObject({
        unresolvedJobs: 1,
        firstCause: { jobId: id, site: "visit" },
      });
      expect(reservation(f, id)).toEqual({ status: "active", actual_usd: null });
      expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
        outcome: null,
        attrs: { "brain.compute.stuck": true },
      });
      expect(f.fake.requests).toHaveLength(requests);
      expect(f.fake.liveSandboxes()).toBe(step === "exec" ? 1 : 0);
      f.db.exec(
        "UPDATE compute_hosted_jobs SET instance_config = (SELECT instance_config FROM saved)",
      );
      now += 120_000;
      if (step === "exec") await f.host.drive();
      expect(await f.host.abandon(id, accept)).toMatchObject({ state: "abandoned", settled: true });
      expect(decisions).toBe(1);
      expect(hostRow(f, id)).toBe(now);
      expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
      expect(f.fake.liveSandboxes()).toBe(0);
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      expect(f.store.runRollup!(`compute:${id}`)).toMatchObject({
        outcome: "error",
        costUsd: null,
      });
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
    });

  test("a job the host can no longer read settles its reservation as unknown when its run is abandoned", async () => {
    const f = fixture({ config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }) });
    await f.begin("t-1");
    const started = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] })));
    f.db
      .query("UPDATE compute_hosted_jobs SET instance_config = '{' WHERE job_id = ?")
      .run(started.job.id);
    await f.host.drive();
    expect(f.store.getSpan(`compute:${started.job.id}`)!.outcome).toBe("error");
    expect(reservation(f, started.job.id), "ABANDONED_RUN_SETTLES_RESERVATION").toEqual({
      status: "settled",
      actual_usd: null,
    });
    // Unknown is never zero: the reservation still counts at its reserved amount.
    expect(f.budgets.receipt("t-1").scopes[0]!.costUsd, "ABANDONED_STILL_COUNTS").toBeCloseTo(0.6);
  });

  test("boot settles a reservation whose job was never recorded, as unknown and never zero", async () => {
    const f = fixture();
    await f.begin("t-1");
    await f.budgets.compute.reserve("cj_lostattheseaaaaaaaaaaaaa", "t-1", "sess-ogygia", 0.6);
    await f.host.recover();
    expect(reservation(f, "cj_lostattheseaaaaaaaaaaaaa"), "ORPHAN_RESERVATION_SWEPT").toEqual({
      status: "settled",
      actual_usd: null,
    });
    expect(
      f.budgets.receipt("t-1").scopes[0]!.costUsd,
      "SWEPT_RESERVATION_STILL_COUNTS",
    ).toBeCloseTo(0.6);
  });

  test("a later visit to a settled job rewrites neither its row nor its run", async () => {
    // The host's own clock, so a rewrite would carry a later stamp.
    let hostNow = Date.UTC(2026, 6, 12, 9);
    const f = fixture({ host: { clock: () => hostNow } as never });
    await f.begin("t-1");
    const compute = f.host.forTurn(f.turn("t-1"));
    const started = ok(await compute(run()));
    await awaitComputeStatus(async () => {
      await compute(job("brain_compute_status", started.job.id));
      return hostRow(f, started.job.id) !== null;
    }, "the job to settle");
    const snapshot = () => ({
      row: hostRow(f, started.job.id),
      endedAt: f.store.getSpan(`compute:${started.job.id}`)!.endedAt,
      events: f.store.snapshotRun(`compute:${started.job.id}`)!.events.length,
    });
    const before = snapshot();
    hostNow += 60_000;
    ok(await compute(job("brain_compute_status", started.job.id)));
    ok(await compute(job("brain_compute_collect", started.job.id)));
    expect(snapshot(), "SETTLED_ROW_NOT_REWRITTEN").toEqual(before);
  });
});

describe("boot", () => {
  const recorder = () => {
    const warnings: string[] = [];
    return {
      warnings,
      log: {
        emit: (record: { severityText?: string; body?: unknown }) => {
          if (record.severityText === "WARN") warnings.push(String(record.body));
        },
      },
    };
  };

  test("an unconfigured host boots silently: no bound credential, no warning (UNCONFIGURED_BOOT_SILENT)", async () => {
    const { warnings, log } = recorder();
    const f = fixture({ keys: {}, host: { stateMasked: false, log } as never });
    await f.host.recover();
    expect(warnings, "UNCONFIGURED_BOOT_SILENT").toEqual([]);
    expect(f.host.status()).toMatchObject({
      enabled: false,
      reason: "no compute credential is bound (BRAIN_UI_COMPUTE_KEYS)",
    });
  });

  test("a host with a bound credential that is still off says why at boot", async () => {
    const { warnings, log } = recorder();
    const f = fixture({ host: { stateMasked: false, log } as never });
    await f.host.recover();
    expect(warnings).toEqual([
      expect.stringContaining(
        "hosted external compute is off: the host compute state directory is not masked from workers",
      ),
    ]);
  });
});

test("failed compute visits reconcile beyond maxFailures without a restart or new turn", async () => {
  let failing = false,
    visits = 0;
  const f = fixture({
    config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
    host: {
      driver: { initialDelayMs: 2, maxDelayMs: 10, maxFailures: 2 },
      credential() {
        if (failing) {
          visits++;
          throw new Error(SENTINEL);
        }
        return SENTINEL;
      },
    },
  });
  await f.begin("t-1");
  const started = ok(await f.host.forTurn(f.turn("t-1"))(run()));
  failing = true;
  try {
    await until(() => visits >= 8, "COMPUTE_RETRIES_BEYOND_FOREGROUND_LIMIT", 1000);
    expect(
      f.db
        .query("SELECT status FROM compute_budget_reservations WHERE job_id=?")
        .get(started.job.id),
      "COMPUTE_UNCERTAIN_RESERVATION_HELD",
    ).toEqual({ status: "active" });
    expect(
      f.budgets.receipt("t-1").scopes[0]!.costUsd,
      "COMPUTE_UNCERTAIN_CHARGE_RETAINED",
    ).toBeCloseTo(0.6);
    const span = f.store.getSpan(`compute:${started.job.id}`)!;
    expect(span.attrs["brain.compute.stuck"]).toBe(true);
    expect(
      JSON.stringify(f.store.snapshotRun(`compute:${started.job.id}`)),
      "PRIVATE_CREDENTIAL_ERROR",
    ).not.toContain(SENTINEL);
    expect(span.attrs["brain.compute.uncertain"]).toBe("Could not complete the hosted job visit");
    expect(f.host.status(), "CREDENTIAL_FAILURE_KEEPS_STATUS_READABLE").toMatchObject({
      openJobs: 1,
      instances: [{ present: false }],
    });
    failing = false;
    await until(
      () => f.store.getSpan(`compute:${started.job.id}`)!.outcome === "success",
      "COMPUTE_AUTOMATIC_LATE_SETTLEMENT",
    );
    expect(
      f.db
        .query("SELECT status FROM compute_budget_reservations WHERE job_id=?")
        .get(started.job.id),
    ).toEqual({ status: "settled" });
    expect(f.store.getSpan(`compute:${started.job.id}`)!.attrs["brain.compute.stuck"]).toBe(false);
  } finally {
    failing = false;
  }
});

test("failed compute visits keep their slow cadence while other jobs make progress", async () => {
  let hostNow = Date.UTC(2026, 6, 12, 9),
    failing = false,
    visits = 0;
  const f = fixture({
    config: summary({
      "boat-small": { hourlyCeilingUsd: 0.6 },
      "boat-heavy": { apiKeyEnv: "BOAT_HEAVY_KEY" },
    }),
    keys: { boat: ["BOAT_CI_KEY", "BOAT_HEAVY_KEY"] },
    host: {
      clock: () => hostNow,
      driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
      credential(name) {
        if (failing && name === "BOAT_CI_KEY") {
          visits++;
          throw new Error("Odysseus credential store unavailable");
        }
        return SENTINEL;
      },
    },
  });
  await f.begin("t-1");
  const stuck = ok(await f.host.forTurn(f.turn("t-1"))(run()));
  failing = true;
  try {
    await f.host.drive();
    await f.host.drive();
    expect(visits).toBe(2);
    failing = false;
    await f.begin("t-2");
    const healthy = ok(await f.host.forTurn(f.turn("t-2"))(run({ provider: "boat-heavy" })));
    failing = true;
    for (let pass = 0; pass < 4; pass++) {
      hostNow += 2_000;
      await f.host.drive();
    }
    expect(visits, "COMPUTE_SLOW_RETRY_SKIPS_BUSY_PASSES").toBe(2);
    expect(
      f.store.getSpan(`compute:${healthy.job.id}`)!.outcome,
      "COMPUTE_SLOW_JOB_LEAVES_OTHER_JOB_USABLE",
    ).toBe("success");
    expect(
      f.db.query("SELECT status FROM compute_budget_reservations WHERE job_id=?").get(stuck.job.id),
    ).toEqual({ status: "active" });
    hostNow += 112_000;
    await f.host.drive();
    expect(visits, "COMPUTE_SLOW_RETRY_RESUMES_AT_DEADLINE").toBe(3);
    failing = false;
    hostNow += 120_000;
    await f.host.drive();
    expect(f.store.getSpan(`compute:${stuck.job.id}`)!.outcome).toBe("success");
  } finally {
    failing = false;
  }
});

test("concurrent compute driver passes join the active pass without overlapping visits", async () => {
  const core = await import("@schlessera/brain/host");
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const visits: string[] = [];
  let active = 0,
    maximum = 0;
  const f = fixture({
    host: {
      driver: { initialDelayMs: 60_000, maxDelayMs: 120_000 },
      core: async () => ({
        ...core,
        createHostedComputeOps(...args: Parameters<typeof core.createHostedComputeOps>) {
          const ops = core.createHostedComputeOps(...args);
          return {
            ...ops,
            async status(input: Parameters<typeof ops.status>[0]) {
              visits.push(input.job);
              maximum = Math.max(maximum, ++active);
              entered.resolve();
              try {
                await resume.promise;
                return await ops.status(input);
              } finally {
                active--;
              }
            },
          };
        },
      }),
    },
  });
  await f.begin("t-1");
  const first = ok(await f.host.forTurn(f.turn("t-1"))(run()));
  const second = ok(await f.host.forTurn(f.turn("t-1"))(run()));
  // Both drive calls pass their initial await before either pass has started.
  const one = f.host.drive(),
    two = f.host.drive();
  try {
    await entered.promise;
    resume.resolve();
    await Promise.all([one, two]);
    expect(maximum, "COMPUTE_DRIVER_REENTRY_NEVER_OVERLAPS_VISITS").toBe(1);
    expect(visits, "COMPUTE_DRIVER_REENTRY_VISITS_EACH_JOB_ONCE").toEqual([
      first.job.id,
      second.job.id,
    ]);
  } finally {
    resume.resolve();
    await Promise.allSettled([one, two]);
  }
});

describe("a private-state refusal (#4973 r4 F47)", () => {
  test("is neither compute_disabled nor cached: the turn sees the typed refusal and the next call reads again", async () => {
    let reads = 0;
    const f = fixture({
      host: {
        readConfig: async () => {
          if (++reads === 1)
            throw new WorkerPrivateStateError(
              "private_state_exposed",
              "WorkerPrivateStateError: turn journal is reachable in the worker's namespace at /opt/aeolus",
            );
          return { ok: true, config: summary() };
        },
      },
    });
    const call = f.host.forTurn(f.turn("t-1"));
    const refused = await call({ tool: "brain_compute_health", input: {} }).catch((error) => error);
    expect(
      privateStateRefusalOf(refused)?.reason,
      `F47_TYPED_REFUSAL: ${JSON.stringify(refused)}`,
    ).toBe("private_state_exposed");
    expect(
      code(await call({ tool: "brain_compute_health", input: {} })),
      "F47_RETRIED_AFTER_REFUSAL",
    ).toBe("ok");
    expect(reads).toBe(2);
  });
});

test("the turn bridge refuses an invented abandon tool even for the job's session", async () => {
  const f = fixture();
  await f.begin("t-1");
  f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
  const call = f.host.forTurn(f.turn("t-1"));
  const started = ok(await call(run()));
  expect(started.job.state).toBe("uncertain");
  expect(
    code(await call({ tool: "brain_compute_abandon", input: { job: started.job.id } } as never)),
  ).toBe("policy_denied");
  expect(ok(await call(job("brain_compute_status", started.job.id))).job.state).toBe("uncertain");
});

test("failed abandonment cleanup stays tracked, keeps its reservation and leaves other jobs usable", async () => {
  const f = fixture({ config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }) });
  await f.begin("t-1");
  f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
  const call = f.host.forTurn(f.turn("t-1"));
  const { id } = ok(await call(run())).job;
  f.fake.failNext("delete", { status: 403, code: "forbidden" });
  expect(await f.host.abandon(id, async () => true)).toEqual({
    jobId: id,
    state: "abandoned",
    cleanup: "release_failed",
    settled: false,
  });
  expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
  const reservation = () =>
    f.db
      .query(
        "SELECT status, reserved_usd, actual_usd FROM compute_budget_reservations WHERE job_id = ?",
      )
      .get(id);
  expect(reservation()).toEqual({ status: "active", reserved_usd: 0.6, actual_usd: null });
  const other = ok(await call(run({ argv: ["sleep", "600"] })));
  expect(other.job.state).toBe("running");
  f.tick(60_000);
  await f.host.drive();
  expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
    outcome: "error",
    attrs: { "brain.compute.cleanup": "released" },
  });
  expect(reservation()).toEqual({ status: "settled", reserved_usd: 0.6, actual_usd: null });
  expect(ok(await call(job("brain_compute_status", other.job.id))).job.state).toBe("running");
});

describe("compute recovery after an Activity sweep", () => {
  async function sweptJob() {
    const f = fixture({
      config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
      host: { driver: { initialDelayMs: 60_000 } },
    });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    await f.host.close();
    const runId = `compute:${id}`;
    const sweep = createActivityStore(f.db, { writer: "after-restart" });
    expect(sweep.sweepOwnOrphans()).toBe(0);
    expect(sweep.sweepStale(60_000, Date.now() + 120_000)).toBe(1);
    const span = sweep.getSpan(runId);
    const rollup = sweep.runRollup!(runId);
    expect(span).toMatchObject({ outcome: "interrupted", outcomeReason: "writer went silent" });
    expect(rollup).toMatchObject({ outcome: "interrupted", costUsd: null });
    const settlements = () =>
      sweep.snapshotRun(runId)?.events.filter((e) => e.eventType === "compute_settlement");
    return { f, id, runId, span, rollup, sweep, settlements };
  }

  test("abandonment after a stale writer sweep keeps the interruption and records the terminal result once", async () => {
    const { f, id, runId, span, rollup, settlements } = await sweptJob();
    const second = restart(f);
    await second.host.recover();
    expect(second.host.status().openJobs).toBe(1);
    expect(f.fake.liveSandboxes()).toBe(1);
    let decisions = 0;
    const result = await second.host.abandon(id, async () => ++decisions === 1);
    expect(result, "SWEPT_JOB_CAN_SETTLE").toMatchObject({
      state: "abandoned",
      cleanup: "released",
      settled: true,
    });
    expect(f.fake.liveSandboxes()).toBe(0);
    const requests = f.fake.requests.length;
    await second.host.drive();
    await second.host.close();
    const third = restart(f);
    await third.host.recover();
    expect(third.host.status().openJobs).toBe(0);
    expect(third.store.getSpan(runId)).toEqual(span);
    expect(third.store.runRollup!(runId)).toEqual(rollup);
    expect(settlements(), "RETAIN_INTERRUPTED_JOB_RESULT").toEqual([
      expect.objectContaining({
        payload: { outcome: "error", state: "abandoned", cleanup: "released", actualUsd: null },
      }),
    ]);
    expect(
      f.db
        .query(
          "SELECT status, actual_usd, reserved_usd FROM compute_budget_reservations WHERE job_id = ?",
        )
        .get(id),
    ).toEqual({
      status: "settled",
      actual_usd: null,
      reserved_usd: 0.6,
    });
    expect([decisions, f.fake.requests.length]).toEqual([1, requests]);
  });

  test("an interrupted job retries a suppressed recovery event across restart without a second release", async () => {
    const { f, id, runId, span, rollup, settlements } = await sweptJob();
    const second = restart(f);
    f.db.exec(`CREATE TRIGGER suppress_recovery BEFORE INSERT ON activity_events
      WHEN NEW.event_type = 'compute_settlement' BEGIN SELECT RAISE(IGNORE); END`);
    expect(await second.host.abandon(id, async () => true)).toMatchObject({ settled: false });
    expect(f.fake.liveSandboxes()).toBe(0);
    const requests = f.fake.requests.length;
    await second.host.drive();
    expect(second.host.status().openJobs, "REQUIRE_INTERRUPTED_JOB_RESULT").toBe(1);
    expect(settlements()).toEqual([]);
    await second.host.close();
    f.db.exec("DROP TRIGGER suppress_recovery");
    const third = restart(f);
    await third.host.recover();
    expect(third.host.status().openJobs, "RECOVER_INTERRUPTED_JOB_RESULT").toBe(0);
    expect(third.store.getSpan(runId)).toEqual(span);
    expect(third.store.runRollup!(runId)).toEqual(rollup);
    expect(settlements()).toHaveLength(1);
    expect(f.fake.requests.length).toBe(requests);
  });

  const abandonment = {
    state: "abandoned",
    outcome: "error",
    cleanup: "released",
    actualUsd: null,
  };
  for (const [damage, expression] of [
    [
      "success",
      "json_set(NEW.payload, '$.v.state', 'succeeded', '$.v.outcome', 'success', '$.v.actualUsd', 0)",
    ],
    ["state", "json_set(NEW.payload, '$.v.state', 'succeeded')"],
    ["outcome", "json_set(NEW.payload, '$.v.outcome', 'success')"],
    ["cleanup", "json_set(NEW.payload, '$.v.cleanup', 'release_failed')"],
    ["free", "json_set(NEW.payload, '$.v.actualUsd', 0)"],
    ["missing price", "json_remove(NEW.payload, '$.v.actualUsd')"],
    ["truncated", "json_set(NEW.payload, '$.truncated', json('true'))"],
    ["malformed", "'{'"],
  ] as const)
    test(`interrupted recovery rolls back a changed event (${damage}) and retries once`, async () => {
      const { f, id, runId, span, rollup, settlements } = await sweptJob();
      const second = restart(f);
      f.db.exec(`CREATE TRIGGER damage_result AFTER INSERT ON activity_events
        WHEN NEW.event_type = 'compute_settlement' BEGIN
          UPDATE activity_events SET payload = ${expression}
          WHERE span_id = NEW.span_id AND event_index = NEW.event_index;
        END`);
      expect(
        await second.host.abandon(id, async () => true),
        "VERIFY_INTERRUPTED_JOB_RESULT",
      ).toMatchObject({ settled: false });
      const requests = f.fake.requests.length;
      await second.host.drive();
      expect(second.host.status().openJobs).toBe(1);
      expect(settlements()).toEqual([]);
      await second.host.close();
      f.db.exec("DROP TRIGGER damage_result");
      const third = restart(f);
      await third.host.recover();
      expect(third.host.status().openJobs).toBe(0);
      expect(third.store.getSpan(runId)).toEqual(span);
      expect(third.store.runRollup!(runId)).toEqual(rollup);
      expect(settlements()?.map((e) => e.payload)).toEqual([abandonment]);
      expect(f.fake.requests.length).toBe(requests);
    });

  for (const prior of [
    [abandonment],
    [{ ...abandonment, actualUsd: 0 }],
    [abandonment, abandonment],
  ])
    test(`interrupted recovery requires exactly one consistent prior result (${prior.length}, price=${prior[0]!.actualUsd})`, async () => {
      const { f, id, runId, sweep, settlements } = await sweptJob();
      for (const result of prior) sweep.appendEvent(runId, "compute_settlement", result);
      const second = restart(f);
      const valid = prior.length === 1 && prior[0]!.actualUsd === null;
      expect(
        await second.host.abandon(id, async () => true),
        "CHECK_EXISTING_SETTLEMENT",
      ).toMatchObject({ settled: valid });
      await second.host.drive();
      expect(
        settlements()?.map((e) => e.payload),
        "PRESERVE_EXISTING_SETTLEMENT",
      ).toEqual(prior);
      expect(second.host.status().openJobs).toBe(valid ? 0 : 1);
    });

  for (const [table, column, price] of [
    ["activity_spans", "cost_usd", 0],
    ["activity_spans", "cost_usd", 0.1],
    ["activity_run_rollups", "cost_usd", 0.3],
    ["activity_run_rollups", "effective_cost_usd", 0],
    ["activity_run_rollups", "effective_cost_usd", 0.3],
  ] as const)
    test(`an interrupted run cannot gain a price during recovery (${table} ${column} ${price})`, async () => {
      const { f, id, runId, span, rollup, settlements } = await sweptJob();
      const second = restart(f);
      f.db.exec(`CREATE TRIGGER damage_swept_cost AFTER INSERT ON activity_events
        WHEN NEW.event_type = 'compute_settlement' BEGIN
          UPDATE ${table} SET ${column} = ${price} WHERE run_id = NEW.span_id;
        END`);
      expect(
        await second.host.abandon(id, async () => true),
        "SWEPT_SPAN_MUST_REMAIN_UNPRICED",
      ).toMatchObject({ settled: false });
      const requests = f.fake.requests.length;
      await second.host.drive();
      expect(second.host.status().openJobs).toBe(1);
      expect(settlements()).toEqual([]);
      expect(f.store.getSpan(runId)).toEqual(span);
      expect(f.store.runRollup!(runId)).toEqual(rollup);
      f.db.exec("DROP TRIGGER damage_swept_cost");
      await second.host.drive();
      expect(second.host.status().openJobs).toBe(0);
      expect(settlements()?.map((e) => e.payload)).toEqual([abandonment]);
      expect(f.store.getSpan(runId)).toEqual(span);
      expect(f.fake.requests.length).toBe(requests);
    });

  for (const outcome of ["success", "cancelled"] as const)
    test(`recovery accepts the hard retention ceiling's digest marker after ${outcome}`, async () => {
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6, retainOnRelease: true } }),
        host: { driver: { initialDelayMs: 60_000 } },
      });
      await f.begin("t-1");
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "30"] }))).job;
      const runId = `compute:${id}`;
      f.db.exec(`CREATE TRIGGER refuse_stamp BEFORE UPDATE OF settled_at ON compute_hosted_jobs
        BEGIN SELECT RAISE(IGNORE); END`);
      if (outcome === "cancelled") await f.host.cancelTurn("t-1", "The ship is leaving");
      else f.tick(60_000);
      await f.host.drive();
      const rollup = f.store.runRollup!(runId)!;
      expect(rollup).toMatchObject({ outcome, failureReason: null, detailPruned: false });
      expect(f.host.status().openJobs).toBe(1);
      await f.host.close();
      const requests = f.fake.requests.length;
      const day = 86_400_000;
      const pruned = f.store.prune({
        digestFloorAt: 0,
        detailRetentionMs: 7 * day,
        hardCeilingMs: 90 * day,
        now: rollup.endedAt! + 91 * day,
      });
      expect(pruned.runsPruned).toBe(1);
      const saved = f.store.runRollup!(runId);
      expect(saved).toEqual({
        ...rollup,
        detailPruned: true,
        failureReason: "digest coverage gap",
      });
      f.db.exec("DROP TRIGGER refuse_stamp");
      const second = restart(f);
      await second.host.recover();
      expect(second.host.status().openJobs, "RECOVER_DIGEST_GAP_ROLLUP").toBe(0);
      expect(second.store.snapshotRun(runId)).toBeNull();
      expect(second.store.runRollup!(runId)).toEqual(saved);
      expect(f.fake.requests.length).toBe(requests);
    });

  test("a pruned interrupted run settles from its retained rollup without recreating detail", async () => {
    const { f, id, runId, sweep, rollup } = await sweptJob();
    const now = Date.now() + 120_000;
    expect(
      sweep.prune({ digestFloorAt: now, detailRetentionMs: 0, hardCeilingMs: 0, now }).runsPruned,
    ).toBe(1);
    const second = restart(f);
    await second.host.recover();
    expect(
      await second.host.abandon(id, async () => true),
      "PRUNED_INTERRUPTION_SETTLES",
    ).toMatchObject({ settled: true });
    expect(second.store.snapshotRun(runId)).toBeNull();
    expect(second.store.runRollup!(runId)).toEqual({ ...rollup!, detailPruned: true });
  });

  test("a damaged admission after a sweep preserves the uncertain job for the owner", async () => {
    const { f, id, runId, span, rollup, settlements } = await sweptJob();
    f.db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM compute_hosted_jobs;
      UPDATE compute_hosted_jobs SET instance_config = '{'`);
    const second = restart(f);
    await second.host.recover();
    expect(second.host.status().openJobs, "UNCERTAIN_AFTER_SWEEP").toBe(1);
    expect(second.store.getSpan(runId)).toEqual(span);
    expect(second.store.runRollup!(runId)).toEqual(rollup);
    expect(settlements()).toEqual([]);
    expect(f.fake.liveSandboxes()).toBe(1);
    f.db.exec(
      "UPDATE compute_hosted_jobs SET instance_config = (SELECT instance_config FROM saved)",
    );
    await second.host.drive();
    expect(await second.host.abandon(id, async () => true)).toMatchObject({ settled: true });
    expect(f.fake.liveSandboxes()).toBe(0);
    expect(second.store.getSpan(runId)).toEqual(span);
    expect(second.store.runRollup!(runId)).toEqual(rollup);
    expect(settlements()?.map((event) => event.payload)).toEqual([
      { state: "abandoned", outcome: "error", cleanup: "released", actualUsd: null },
    ]);
  });

  test("a successful retained job after a sweep still charges its complete provider price", async () => {
    const f = fixture({
      config: summary({ "boat-small": { retainOnRelease: true, hourlyCeilingUsd: 0.6 } }),
      host: { driver: { initialDelayMs: 60_000 } },
    });
    await f.begin("t-1");
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "30"] }))).job;
    await f.host.close();
    const sweep = createActivityStore(f.db, { writer: "after-restart" });
    expect(sweep.sweepStale(60_000, Date.now() + 120_000)).toBe(1);
    const second = restart(f);
    second.tick(60_000);
    await second.host.recover();
    for (let i = 0; i < 5; i++) await second.host.drive();
    expect(second.host.status().openJobs, "SWEPT_SUCCESS_SETTLES").toBe(0);
    const record = () =>
      f.db
        .query("SELECT actual_usd, status FROM compute_budget_reservations WHERE job_id = ?")
        .get(id) as { actual_usd: number; status: string };
    const price = record();
    expect(price.status).toBe("settled");
    expect(price.actual_usd).toBeGreaterThan(0);
    const runId = `compute:${id}`;
    expect(sweep.runRollup!(runId)?.outcome).toBe("interrupted");
    const event = sweep
      .snapshotRun(runId)
      ?.events.find((e) => e.eventType === "compute_settlement");
    expect(event?.payload, "SWEPT_SUCCESS_ACTUAL_PRICE").toEqual({
      state: "succeeded",
      cleanup: "retained",
      outcome: "success",
      actualUsd: price.actual_usd,
    });
    expect(await second.budgets.compute.settle(id, null)).toBe(false);
    expect(record()).toEqual(price);
  });

  for (const phase of ["incomplete", "abandoned", "priced", "interrupted", "pruned"] as const)
    test(`replay preserves conflicting effective cost until repair (${phase})`, async () => {
      const priced = phase === "priced";
      const swept = phase === "interrupted" || phase === "pruned";
      const f = fixture({
        host: { driver: { initialDelayMs: 60_000 } },
        config: summary({ "boat-small": { retainOnRelease: priced, hourlyCeilingUsd: 0.6 } }),
      });
      await f.begin("t-1");
      if (!priced) f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "30"] }))).job;
      const runId = `compute:${id}`;
      const store = createActivityStore(f.db, { writer: "after-restart" });
      if (swept) expect(store.sweepStale(60_000, Date.now() + 120_000)).toBe(1);
      const block =
        phase === "incomplete" ? "outcome ON activity_spans" : "settled_at ON compute_hosted_jobs";
      f.db.exec(`CREATE TRIGGER blocked BEFORE UPDATE OF ${block} BEGIN SELECT RAISE(IGNORE); END`);
      if (priced) {
        f.tick(60_000);
        await f.host.drive();
      } else expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
      await f.host.close();
      f.db.exec("DROP TRIGGER blocked");
      if (phase === "pruned") {
        const now = Date.now() + 120_000;
        expect(
          store.prune({ digestFloorAt: now, detailRetentionMs: 0, hardCeilingMs: 0, now })
            .runsPruned,
        ).toBe(1);
      }
      const requests = f.fake.requests.length;
      const clean = store.runRollup!(runId)!;
      expect(clean.effectiveCostUsd).toBeNull();
      if (priced) expect(clean.costUsd).toBeGreaterThan(0);
      else expect(clean.costUsd).toBeNull();
      const setPrice = (price: number | null) =>
        f.db
          .query("UPDATE activity_run_rollups SET effective_cost_usd=? WHERE run_id=?")
          .run(price, runId);
      setPrice(swept ? 0.3 : 0);
      const damaged = store.runRollup!(runId)!;
      const before = store.getSpan(runId);
      const second = restart(f);
      await second.host.recover();
      expect(second.host.status().openJobs, "REJECT_EFFECTIVE_COST_REPLAY").toBe(1);
      expect(store.runRollup!(runId)).toEqual(damaged);
      expect(store.getSpan(runId)?.outcome).toBe(before?.outcome);
      expect(
        store.snapshotRun(runId)?.events.some((e) => e.eventType === "compute_settlement"),
      ).toBeFalsy();
      setPrice(null);
      await second.host.drive();
      expect(second.host.status().openJobs).toBe(0);
      const final = store.runRollup!(runId)!;
      expect(final).toMatchObject({
        costUsd: clean.costUsd,
        effectiveCostUsd: null,
        outcome: swept ? "interrupted" : priced ? "success" : "error",
      });
      expect(summarizeRollups([final])).toMatchObject({
        unpricedRuns: 1,
        unpricedListCostRuns: priced ? 0 : 1,
      });
      expect(f.fake.requests).toHaveLength(requests);
    });

  test("a suppressed Activity end can finish the incomplete rollup on retry", async () => {
    const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    const runId = `compute:${id}`;
    f.db.exec(`CREATE TRIGGER suppress_end BEFORE UPDATE OF outcome ON activity_spans
      WHEN NEW.outcome = 'error' BEGIN SELECT RAISE(IGNORE); END`);
    expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: false });
    expect(f.store.getSpan(runId)?.outcome).toBeNull();
    expect(f.store.runRollup!(runId)?.outcome).toBeNull();
    const requests = f.fake.requests.length;
    f.db.exec("DROP TRIGGER suppress_end");
    await f.host.drive();
    expect(f.host.status().openJobs, "RETRY_INCOMPLETE_ROLLUP").toBe(0);
    expect(f.store.getSpan(runId)?.outcome).toBe("error");
    expect(f.store.runRollup!(runId)?.outcome).toBe("error");
    expect(f.fake.requests.length).toBe(requests);
  });

  for (const rolledUp of [false, true])
    test(`an earlier error with conflicting cleanup cannot prove abandonment (rollup=${rolledUp})`, async () => {
      const f = fixture({
        config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
        host: { driver: { initialDelayMs: 60_000, maxFailures: 1 } },
      });
      await f.begin("t-1");
      f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
      const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
      const runId = `compute:${id}`;
      f.store.endSpan(runId, {
        outcome: "error",
        reason: "abandoned: cleanup release_failed",
        attrs: { "brain.compute.stuck": true, "brain.compute.cleanup": "release_failed" },
      });
      if (rolledUp) f.store.rollupRun(runId);
      const span = f.store.getSpan(runId);
      const rollup = f.store.runRollup!(runId);
      expect(await f.host.abandon(id, async () => true), "REJECT_STALE_ABANDONMENT").toMatchObject({
        state: "abandoned",
        cleanup: "released",
        settled: false,
      });
      const requests = f.fake.requests.length;
      await f.host.drive();
      expect(f.host.status().openJobs).toBe(1);
      expect(f.host.recoveryStatus()).toMatchObject({
        unresolvedJobs: 1,
        firstCause: { site: "activity" },
      });
      expect(f.store.getSpan(runId)).toEqual(span);
      expect(f.store.runRollup!(runId)).toEqual(rollup);
      expect(f.budgets.receipt("t-1").scopes.map((o) => o.costUsd)).toEqual([0.6, 0.6, 0.6]);
      expect(f.fake.requests.length).toBe(requests);
    });

  test("a contradictory success cannot prove abandonment", async () => {
    const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    const runId = `compute:${id}`;
    f.store.endSpan(runId, { outcome: "success" });
    f.store.rollupRun(runId);
    expect(await f.host.abandon(id, async () => true), "REFUSE_CONFLICTING_ACTIVITY").toMatchObject(
      { settled: false },
    );
    expect(f.host.status().openJobs).toBe(1);
    expect(f.store.runRollup!(runId)?.outcome).toBe("success");
  });
});

test("recovery finishes a missing job's Activity after a failed rollup", async () => {
  const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
  await f.begin("t-1");
  const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run({ argv: ["sleep", "600"] }))).job;
  const runId = `compute:${id}`;
  f.db.query("UPDATE compute_hosted_jobs SET instance_config = '{' WHERE job_id = ?").run(id);
  f.db.exec(
    "CREATE TRIGGER refuse_rollup BEFORE INSERT ON activity_run_rollups BEGIN SELECT RAISE(ABORT, 'rollup unavailable'); END",
  );
  await f.host.drive();
  expect(f.host.status().openJobs, "RECOVERABLE_ACTIVITY_ROW").toBe(1);
  expect(f.store.getSpan(runId)?.outcome).toBeNull();
  await f.host.close();
  f.db.exec("DROP TRIGGER refuse_rollup");
  const restarted = restart(f);
  await restarted.host.recover();
  expect(restarted.host.status().openJobs).toBe(0);
  expect(restarted.store.getSpan(runId)?.outcome).toBe("error");
  expect(restarted.store.runRollup!(runId)?.outcome).toBe("error");
});

test("abandonment recovers an Activity root whose initial write failed", async () => {
  const f = fixture({ host: { driver: { initialDelayMs: 60_000 } } });
  await f.begin("t-1");
  f.db.exec(
    "CREATE TRIGGER refuse_start BEFORE INSERT ON activity_spans BEGIN SELECT RAISE(ABORT, 'start unavailable'); END",
  );
  f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
  const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
  expect(f.store.getSpan(`compute:${id}`)).toBeNull();
  f.db.exec("DROP TRIGGER refuse_start");
  expect(await f.host.abandon(id, async () => true)).toMatchObject({ settled: true });
  expect(f.store.getSpan(`compute:${id}`), "RESTORE_MISSING_COMPUTE_ROOT").toMatchObject({
    outcome: "error",
    origin: "compute",
    principalId: "odysseus",
    sessionId: "sess-ogygia",
    jobName: "boat-small",
    attrs: { "brain.compute.job": id, "brain.compute.stuck": false },
  });
  expect(f.store.runRollup!(`compute:${id}`)?.outcome).toBe("error");
});

describe("hosted abandonment without credentials", () => {
  const reservation = (f: Fixture, id: string) =>
    f.db
      .query(
        "SELECT status, reserved_usd, actual_usd FROM compute_budget_reservations WHERE job_id = ?",
      )
      .get(id);
  async function lostAllocation() {
    const credentials: Record<string, string> = { BOAT_CI_KEY: SENTINEL };
    const f = fixture({
      config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
      credentials,
      host: { driver: { initialDelayMs: 60_000 } },
    });
    await f.begin("t-1");
    f.fake.failNext("create", { status: 409, code: "idempotency_key_reused" });
    const { id, state } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    expect(state).toBe("uncertain");
    expect(f.fake.liveSandboxes()).toBe(0);
    delete credentials.BOAT_CI_KEY;
    return { f, id, requests: f.fake.requests.length };
  }

  test("a lost allocation settles locally at unknown cost without a sandbox or key", async () => {
    const { f, id, requests } = await lostAllocation();
    expect(await f.host.abandon(id, async () => false)).toBe("conflict");
    expect(reservation(f, id)).toMatchObject({ status: "active" });
    expect(await f.host.abandon(id, async () => true), "LOCAL_ABANDON_SETTLED").toEqual({
      jobId: id,
      state: "abandoned",
      cleanup: "unknown",
      settled: true,
    });
    expect(reservation(f, id)).toEqual({ status: "settled", reserved_usd: 0.6, actual_usd: null });
    expect(f.budgets.receipt("t-1").scopes[0]!.costUsd).toBeCloseTo(0.6);
    expect(f.store.getSpan(`compute:${id}`)).toMatchObject({
      outcome: "error",
      attrs: {
        "brain.compute.stuck": false,
        "brain.compute.cleanup": "unknown",
        "brain.compute.cost_coverage": "unknown",
      },
    });
    expect(f.store.runRollup!(`compute:${id}`)?.costUsd).toBeNull();
    expect(await f.host.abandon(id, async () => true)).toBe("conflict");
    await f.host.drive();
    expect(f.fake.requests.length).toBe(requests);
  });

  test("restart retries a failed local settlement without looking up a credential or calling Boat", async () => {
    const { f, id, requests } = await lostAllocation();
    f.db.exec(
      "CREATE TRIGGER refuse_settlement BEFORE UPDATE ON compute_budget_reservations BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END",
    );
    expect(await f.host.abandon(id, async () => true)).toMatchObject({
      state: "abandoned",
      settled: false,
    });
    expect(reservation(f, id)).toMatchObject({ status: "active" });
    expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
    await f.host.close();
    f.db.exec("DROP TRIGGER refuse_settlement");
    const shared = {
      db: f.db,
      dirs: { base: f.base, brain: f.brain, state: f.state },
      vendor: { fake: f.fake, clock: f.vendorClock },
    };
    // A recovering host without the ledger cannot declare the job settled.
    const unavailable = computeFixture({ ...shared, budgets: false, credentials: {} });
    fixtures.unshift(unavailable);
    await unavailable.host.recover();
    expect(unavailable.host.status().openJobs, "MISSING_LEDGER_REMAINS_OPEN").toBe(1);
    expect(reservation(f, id)).toMatchObject({ status: "active" });
    await unavailable.host.close();

    let reads = 0;
    const second = computeFixture({
      ...shared,
      host: {
        credential() {
          reads++;
          throw new Error("credential store unavailable");
        },
      },
    });
    fixtures.unshift(second);
    await second.host.recover();
    expect(reservation(f, id), "RESTART_SETTLES_WITHOUT_PROVIDER").toEqual({
      status: "settled",
      reserved_usd: 0.6,
      actual_usd: null,
    });
    expect(second.store.runRollup!(`compute:${id}`)?.outcome).toBe("error");
    expect(await second.budgets.compute.settle(id, null)).toBe(false);
    expect([reads, f.fake.requests.length]).toEqual([0, requests]);
  });

  test("a known sandbox still waits for its credential and confirmed release", async () => {
    const credentials: Record<string, string> = { BOAT_CI_KEY: SENTINEL };
    const f = fixture({ credentials, host: { driver: { initialDelayMs: 60_000 } } });
    await f.begin("t-1");
    f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id } = ok(await f.host.forTurn(f.turn("t-1"))(run())).job;
    delete credentials.BOAT_CI_KEY;
    expect(await f.host.abandon(id, async () => true)).toMatchObject({
      state: "releasing",
      settled: false,
    });
    await f.host.drive();
    expect(f.fake.liveSandboxes()).toBe(1);
    expect(reservation(f, id)).toMatchObject({ status: "active" });
    expect(f.store.getSpan(`compute:${id}`)?.outcome).toBeNull();
    credentials.BOAT_CI_KEY = SENTINEL;
    await f.host.drive();
    expect(f.fake.liveSandboxes()).toBe(0);
    expect(reservation(f, id)).toMatchObject({ status: "settled", actual_usd: null });
    expect(f.store.getSpan(`compute:${id}`)?.attrs["brain.compute.cleanup"]).toBe("released");
  });
});

/**
 * A forwarded credential name is withheld by itself (#3347). It still stops
 * every new admission, but a job already admitted under another bound name
 * keeps its recovery, cancellation, release and owner decision.
 */
describe("a forwarded credential leaves other admitted jobs usable", () => {
  const IMPLICIT = "BRAIN_COMPUTE_BOAT_API_KEY";
  const reservation = (f: Fixture, id: string) =>
    f.db
      .query("SELECT status, actual_usd FROM compute_budget_reservations WHERE job_id = ?")
      .get(id);
  // Each job reads BOAT_CI_KEY. The forwarded name belongs to another
  // provider, to a sibling instance or to the provider's implicit default.
  const bindings = {
    provider: { keys: { boat: ["BOAT_CI_KEY"], ithaca: ["ITHACA_KEY"] }, forwarded: "ITHACA_KEY" },
    sibling: { keys: { boat: ["BOAT_CI_KEY", "BOAT_HEAVY_KEY"] }, forwarded: "BOAT_HEAVY_KEY" },
    default: { keys: { boat: ["BOAT_CI_KEY"] }, forwarded: IMPLICIT },
  };
  const shared = {
    config: summary({ "boat-small": { hourlyCeilingUsd: 0.6 } }),
    credentials: {
      BOAT_CI_KEY: SENTINEL,
      BOAT_HEAVY_KEY: "boat_penelope_heavy_31",
      ITHACA_KEY: "ithaca_telemachus_key_77",
      [IMPLICIT]: "boat_eumaeus_default_52",
    },
    host: { driver: { initialDelayMs: 60_000 } },
  };

  /** One admitted job, then the same state under a host that forwards one name. */
  async function admitted(
    keys: Record<string, string[]>,
    forwarded: string,
    options: { argv?: string[]; uncertain?: boolean; host?: Partial<ComputeHostOptions> } = {},
  ) {
    const f = fixture({ ...shared, keys });
    await f.begin("t-1");
    if (options.uncertain) f.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    const { id, state } = ok(
      await f.host.forTurn(f.turn("t-1"))(run({ argv: options.argv ?? ["sleep", "600"] })),
    ).job;
    expect(state).toBe(options.uncertain ? "uncertain" : "running");
    expect(f.fake.liveSandboxes()).toBe(1);
    await f.host.close();
    const second = computeFixture({
      ...shared,
      keys,
      db: f.db,
      dirs: f,
      vendor: { fake: f.fake, clock: f.vendorClock },
      workerEnvExtra: [forwarded],
      host: { ...shared.host, ...options.host },
    });
    fixtures.unshift(second);
    const before = f.fake.requests.length;
    await second.host.recover();
    await second.begin("t-2");
    return { f: second, id, before };
  }

  /** New work stays refused, and every vendor call carried the job's own key. */
  async function expectContained(f: Fixture, forwarded: string) {
    expect(f.host.status(), "FORWARDED_KEY_STILL_REPORTED").toMatchObject({ enabled: false });
    expect(f.host.status().reason).toContain(forwarded);
    const created = f.fake.created();
    expect(code(await f.host.forTurn(f.turn("t-2"))(run())), "FORWARDED_KEY_STOPS_NEW_RUNS").toBe(
      "compute_disabled",
    );
    expect(f.fake.created()).toBe(created);
    expect(
      f.fake.requests.every((r) => r.headers.authorization === `Bearer ${SENTINEL}`),
      "OWN_KEY_ONLY",
    ).toBe(true);
  }

  for (const [kind, { keys, forwarded }] of Object.entries(bindings)) {
    test(`the driver polls and settles a job while another ${kind} name is forwarded`, async () => {
      const { f, id, before } = await admitted(keys, forwarded);
      expect(f.fake.requests.length, "SAFE_JOB_STILL_POLLED").toBeGreaterThan(before);
      f.tick(700_000);
      for (let i = 0; i < 3; i++) await f.host.drive();
      expect(f.fake.liveSandboxes(), "SAFE_JOB_RELEASED").toBe(0);
      expect(reservation(f, id)).toMatchObject({ status: "settled" });
      expect(f.store.getSpan(`compute:${id}`)?.outcome).toBe("success");
      expect(f.host.recoveryStatus().unresolvedJobs).toBe(0);
      await expectContained(f, forwarded);
    });

    test(`cancelling a turn releases its job while another ${kind} name is forwarded`, async () => {
      const { f, id } = await admitted(keys, forwarded);
      await f.host.cancelTurn("t-1", "the user cancelled");
      expect(f.fake.liveSandboxes(), "SAFE_JOB_CANCELLED").toBe(0);
      expect(f.store.getSpan(`compute:${id}`)?.outcome).toBe("cancelled");
      expect(reservation(f, id)).toMatchObject({ status: "settled" });
      await expectContained(f, forwarded);
    });

    test(`the owner can end uncertainty while another ${kind} name is forwarded`, async () => {
      const { f, id } = await admitted(keys, forwarded, { uncertain: true });
      expect(await f.host.abandon(id, async () => false), "SAFE_JOB_DECIDABLE").toBe("conflict");
      expect(await f.host.abandon(id, async () => true), "SAFE_JOB_ABANDONED").toEqual({
        jobId: id,
        state: "abandoned",
        cleanup: "released",
        settled: true,
      });
      expect(f.fake.liveSandboxes()).toBe(0);
      expect(reservation(f, id)).toEqual({ status: "settled", actual_usd: null });
      await expectContained(f, forwarded);
    });
  }

  test("deleting the conversation releases its job while another name is forwarded", async () => {
    const { keys, forwarded } = bindings.provider;
    const { f, id } = await admitted(keys, forwarded);
    await f.host.cancelSession("sess-ogygia");
    expect(f.fake.liveSandboxes(), "SAFE_SESSION_CANCELLED").toBe(0);
    expect(f.store.getSpan(`compute:${id}`)?.outcome).toBe("cancelled");
  });

  test("the conversation can check, collect and cancel its job while another name is forwarded", async () => {
    const { keys, forwarded } = bindings.provider;
    const { f, id } = await admitted(keys, forwarded);
    const call = f.host.forTurn(f.turn("t-2"));
    const status = await call(job("brain_compute_status", id));
    expect(code(status), "SAFE_JOB_STATUS").toBe("ok");
    expect(ok(status).job.state).toBe("running");
    expect(code(await call(job("brain_compute_collect", id))), "SAFE_JOB_COLLECT").toBe("ok");
    const foreign = f.host.forTurn(f.turn("t-2", { sessionId: () => "sess-ithaca" }));
    expect(code(await foreign(job("brain_compute_cancel", id))), "FOREIGN_JOB_UNKNOWN").toBe(
      "job_unknown",
    );
    expect(f.fake.liveSandboxes()).toBe(1);
    expect(ok(await call(job("brain_compute_cancel", id))).job.state, "SAFE_JOB_TOOL_CANCEL").toBe(
      "cancelled",
    );
    expect(f.fake.liveSandboxes()).toBe(0);
    for (const tool of ["brain_compute_plan", "brain_compute_run"] as const)
      expect(code(await call({ ...run(), tool } as never)), "NEW_WORK_REFUSED").toBe(
        "compute_disabled",
      );
    await expectContained(f, forwarded);
  });

  test("a job whose own name is forwarded stays held, reported and restricted", async () => {
    let now = Date.UTC(2026, 6, 12, 9);
    const keys = { boat: ["BOAT_CI_KEY"] };
    const { f, id, before } = await admitted(keys, "BOAT_CI_KEY", {
      uncertain: true,
      host: {
        clock: () => now,
        driver: { initialDelayMs: 60_000, maxDelayMs: 120_000, maxFailures: 2 },
      },
    });
    let decisions = 0;
    expect(await f.host.abandon(id, async () => ++decisions === 1), "OWN_KEY_NO_ABANDON").toBe(
      "unavailable",
    );
    expect(decisions).toBe(0);
    const call = f.host.forTurn(f.turn("t-2"));
    for (const tool of [
      "brain_compute_status",
      "brain_compute_cancel",
      "brain_compute_collect",
    ] as const)
      expect(code(await call(job(tool, id))), "OWN_KEY_NO_TOOLS").toBe("compute_disabled");
    await f.host.cancelTurn("t-1", "the user cancelled");
    for (let i = 0; i < 3; i++) {
      now += 130_000;
      await f.host.drive();
    }
    expect(f.fake.requests.length, "OWN_KEY_WITHHELD").toBe(before);
    expect(f.fake.liveSandboxes()).toBe(1);
    expect(reservation(f, id)).toMatchObject({ status: "active" });
    expect(f.host.recoveryStatus().unresolvedJobs, "OWN_KEY_REPORTED").toBe(1);
  });

  test("one host withholds the forwarded name and releases the job beside it", async () => {
    const keys = { boat: ["BOAT_CI_KEY", "BOAT_HEAVY_KEY"] };
    const options = {
      ...shared,
      keys,
      // One vendor account behind both names, so only the name separates the jobs.
      credentials: { BOAT_CI_KEY: SENTINEL, BOAT_HEAVY_KEY: SENTINEL },
      config: summary({
        "boat-small": { hourlyCeilingUsd: 0.6 },
        "boat-heavy": { apiKeyEnv: "BOAT_HEAVY_KEY", hourlyCeilingUsd: 0.6 },
      }),
    };
    const f = fixture(options);
    await f.begin("t-1");
    const start = async (provider: string) =>
      ok(await f.host.forTurn(f.turn("t-1"))(run({ provider, argv: ["sleep", "600"] }))).job.id;
    const held = await start("boat-heavy");
    const safe = await start("boat-small");
    await f.host.close();
    const second = computeFixture({
      ...options,
      db: f.db,
      dirs: f,
      vendor: { fake: f.fake, clock: f.vendorClock },
      workerEnvExtra: ["BOAT_HEAVY_KEY"],
    });
    fixtures.unshift(second);
    await second.host.recover();
    await second.host.cancelTurn("t-1", "the user cancelled");
    expect(second.store.getSpan(`compute:${safe}`)?.outcome, "SAFE_NAME_RELEASED").toBe(
      "cancelled",
    );
    expect(second.store.getSpan(`compute:${held}`)?.outcome, "FORWARDED_NAME_HELD").toBeNull();
    expect(f.fake.liveSandboxes()).toBe(1);
    expect([reservation(f, safe), reservation(f, held)]).toMatchObject([
      { status: "settled" },
      { status: "active" },
    ]);
  });

  test("an unmasked state directory still stops every job", async () => {
    const { keys } = bindings.provider;
    const { f, id, before } = await admitted(keys, "HOMER_UNBOUND", {
      uncertain: true,
      host: { stateMasked: false },
    });
    expect(await f.host.abandon(id, async () => true), "UNMASKED_STATE_NO_ABANDON").toBe(
      "unavailable",
    );
    expect(code(await f.host.forTurn(f.turn("t-2"))(job("brain_compute_status", id)))).toBe(
      "compute_disabled",
    );
    await f.host.cancelTurn("t-1", "the user cancelled");
    expect(f.fake.requests.length, "UNMASKED_STATE_WITHHOLDS").toBe(before);
  });

  test("a forwarded name found while the card is open stops the run before allocation", async () => {
    let missing = true;
    const f = fixture({
      ...shared,
      keys: { boat: ["BOAT_CI_KEY"], ithaca: [] },
      workerEnvExtra: ["ITHACA_DEFAULT_KEY"],
      host: {
        ...shared.host,
        serviceOptions: {
          registry: {
            boat: {
              load: async () => ({
                provider: createBoatProvider({ now: () => f.vendorClock.now }),
                keyEnv: IMPLICIT,
              }),
            },
            ithaca: {
              load: async () => {
                if (missing) throw new Error("Ithaca unavailable");
                return {
                  provider: createBoatProvider({ now: () => f.vendorClock.now }),
                  keyEnv: "ITHACA_DEFAULT_KEY",
                };
              },
            },
          },
          fetch: ((...args: Parameters<typeof fetch>) => f.fake.fetch(...args)) as never,
          callTimeoutMs: 5_000,
          lockWaitMs: 2_000,
          clock: { now: () => f.vendorClock.now },
        },
      },
    });
    await f.host.recover();
    await f.begin("t-1");
    expect(f.host.status().enabled).toBe(true);
    const turn = f.turn("t-1");
    const result = await f.host.forTurn({
      ...turn,
      requestPermission: async () => {
        missing = false;
        await f.host.recover();
        expect(f.host.status().enabled).toBe(false);
        return { behavior: "allow" };
      },
    })(run());
    expect(code(result), "LATE_FORWARDED_KEY_STOPS_RUN").toBe("compute_disabled");
    expect(f.host.status().openJobs).toBe(0);
    expect(f.fake.created(), "LATE_FORWARDED_KEY_NO_ALLOCATION").toBe(0);
    expect(f.fake.requests).toHaveLength(0);
  });
});
