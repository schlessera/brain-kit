import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
/**
 * Hosted external compute through the real host route (#3108), for both
 * first-party backend ids: a governed turn's bridge reaches the compute host,
 * which binds the turn's identity, shows a per-use command card to the
 * connected client, reserves against the turn's frozen budget, and records an
 * Activity run. A normal turn end keeps the job for the next turn of the
 * conversation; a cancelled turn cancels it. Fake Boat transport, keyless.
 */
import { expect, spyOn, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import { lstatSync, renameSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";
import type { ServerMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import type { ComputeToolResult } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { expectRanGoverned } from "./helpers/governed-turn.js";
import { createBoatProvider } from "../../compute-boat/src/provider.js";
import { fakeBoat } from "../../compute-boat/tests/helpers/fake-boat.js";
import { createApp } from "../src/app.js";
import * as attachmentSweep from "../src/attachments/sweep.js";
import { createAppAttachmentRoot } from "./helpers/native-app-fixture.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createWsHandlers } from "../src/ws/connection.js";
import type { AuthMode } from "../src/middleware/auth.js";
import type { WSContext } from "../src/ws/clients.js";
import { createPrincipal, resolveAmbientPrincipal } from "../src/db/principals.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { SENTINEL, summary } from "./helpers/compute-host-fixture.js";
import { until } from "../../../tests/helpers/until";
import { createActivityStore } from "../src/activity/store.js";
import { seedServingDb, writableTestConnection } from "./helpers/serving-seed.js";

const SECRET = "odysseus-compute-cookie-secret-0123456789";

type Script = (
  bridge: Parameters<AgentBackend["startTurn"]>[0]["bridge"],
  signal: AbortSignal,
  turn: number,
) => Promise<void>;

async function hosted(backendId: "claude" | "pi", scripts: Script[], mode: AuthMode = "password") {
  const identity =
    mode === "tailscale" ? "100.101.102.103" : mode === "proxy" ? "Penelope" : "No authentication";
  const root = await mkdtemp(resolve(tmpdir(), `odysseus-hosted-compute-${backendId}-`)),
    brain = resolve(root, "brain");
  // Governed needs a brain with no dependency link (#6216); these turns run no brain CLI.
  await createFixtureBrain(resolve(import.meta.dir, "../../.."), brain, {
    linkDependencies: false,
  });
  const session = `sess-ithaca-${backendId}`;
  let turn = 0;
  const requests: StartTurnRequest[] = [];
  const history: SessionHistoryMessage[] = [];
  const backend = makeFakeBackend({
    getHistory: async () => history,
    id: backendId,
    capabilities: { historyRemoval: true },
    startTurn: async (request) => {
      const { bridge, signal } = request;
      requests.push(request);
      const index = turn++;
      bridge.emit({ type: "session_info", sessionId: session, isNew: index === 0 });
      await scripts[index]!(bridge, signal, index);
      bridge.emit({
        type: "result",
        sessionId: session,
        outcome: signal.aborted ? "cancelled" : "success",
        durationMs: 1,
        numTurns: 1,
        isError: false,
      });
    },
  });
  backend.removeSessionHistory = async () => ({ outcome: "removed" });
  const vendor = { now: Date.now() };
  const fake = fakeBoat({ apiKey: SENTINEL, now: () => vendor.now });
  const provider = createBoatProvider({
    now: () => vendor.now,
    sleep: async (ms) => {
      vendor.now += ms;
    },
  });
  const native = createNativeJournalFixture(brain, root),
    broker = native.serve();
  // Boot reconciliation must not create this directory while the first turn copies the brain (#6044, #6876).
  createAppAttachmentRoot(brain);
  const app = await createApp({
    config: testServerConfig(
      { brain, db: resolve(root, "ui.db") },
      {
        BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
        AUTH_MODE: mode,
        TRUST_PROXY: mode === "proxy" || mode === "tailscale" ? "1" : undefined,
        PROXY_AUTH_HEADER: "x-fixture-user",
        BRAIN_UI_PASSWORD_HASH: await Bun.password.hash("the bow only Odysseus can string"),
        COOKIE_SECRET: SECRET,
        BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
        BRAIN_UI_COMPUTE_KEYS: "boat=BOAT_CI_KEY",
      },
    ),
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    computeOverrides: {
      readConfig: async () => ({ ok: true, config: summary() }),
      credential: (name) => (name === "BOAT_CI_KEY" ? SENTINEL : undefined),
      serviceOptions: {
        registry: {
          boat: { load: async () => ({ provider, keyEnv: "BRAIN_COMPUTE_BOAT_API_KEY" }) },
        },
        fetch: fake.fetch,
        callTimeoutMs: 5_000,
        lockWaitMs: 2_000,
        clock: { now: () => vendor.now },
      },
      driver: { initialDelayMs: 5, maxDelayMs: 20 },
    },
  });
  const principal = seedServingDb(app.db, (seeding) =>
    mode !== "password"
      ? resolveAmbientPrincipal(seeding, mode, identity, identity)
      : createPrincipal(seeding, {
          authMethod: "password",
          label: `Odysseus compute ${backendId}`,
          ttlSeconds: 60,
        }),
  );
  const handlers = createWsHandlers(app.wsHost, principal),
    sent: string[] = [];
  const ws = { send: (text: string) => sent.push(text), close() {}, readyState: 1 } as WSContext;
  await handlers.onOpen(undefined as never, ws);
  const frames = (): ServerMessage[] =>
    sent.flatMap((text) => {
      const parsed = parseServerMessage(text);
      return parsed.ok ? [parsed.message] : [];
    });
  const send = (message: unknown) =>
    handlers.onMessage({ data: JSON.stringify(message) } as MessageEvent, ws);
  return {
    app,
    principal,
    /** A job's own durable record, in the state directory beside the database. */
    record: (id: string) => resolve(root, "ui.db.compute", "jobs", id, "job.json"),
    history,
    async post(path: string, body: unknown, as: string | null = principal.id) {
      const cookie =
        mode === "password" && as
          ? (await generateSignedCookie("brain_ui_session", as, SECRET)).split(";")[0]!
          : "";
      return app.fetch(
        new Request("http://localhost" + path, {
          method: "POST",
          headers: {
            cookie,
            ...(mode === "tailscale" && as ? { "x-forwarded-for": identity } : {}),
            ...(mode === "proxy" && as ? { "x-fixture-user": identity } : {}),
            origin: "http://localhost",
            host: "localhost",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
    },
    fake,
    /** Every turn so far ran governed, as this file's turns claim. */
    expectGoverned: () => {
      expect(requests.length, "COMPUTE_TURNS_STARTED").toBeGreaterThan(0);
      for (const request of requests) expectRanGoverned(request, "COMPUTE_TURN_GOVERNED");
    },
    vendor,
    session,
    frames,
    send,
    sent,
    until: (check: () => boolean, what: string) =>
      until(
        check,
        () =>
          `${what}: ${JSON.stringify(frames().map((f) => (f.type === "error" ? `error ${f.code}: ${f.message}` : f.type)))}`,
        15_000,
      ),
    async close() {
      await app.close();
      broker.close();
      await native.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

for (const backendId of ["claude", "pi"] as const) {
  const runTool = backendId === "claude" ? "mcp__brain-ui__brain_compute_run" : "brain_compute_run";

  test(`${backendId}: a governed turn runs a job behind a per-use card under the turn's identity; a later turn collects it`, async () => {
    const results: ComputeToolResult[] = [];
    let jobId = "";
    const h = await hosted(backendId, [
      async (bridge) => {
        results.push(
          await bridge.compute!({
            tool: "brain_compute_run",
            input: {
              provider: "boat-small",
              argv: ["write", "out/log.txt", "Ithaca in sight"],
              artifacts: [{ path: "out/log.txt" }],
            },
            toolUseId: "toolu_ithaca_run",
          }),
        );
        if (results[0]!.ok) jobId = (results[0] as unknown as { job: { id: string } }).job.id;
      },
      async (bridge) => {
        results.push(
          await bridge.compute!({
            tool: "brain_compute_collect",
            input: { job: jobId },
            toolUseId: "toolu_ithaca_collect",
          }),
        );
      },
    ]);
    try {
      h.send({ type: "chat_message", text: "Build the charts remotely", requestId: "compute-run" });
      await h.until(
        () => h.frames().some((f) => f.type === "tool_approval_request"),
        "the approval card",
      );
      const card = h.frames().find((f) => f.type === "tool_approval_request") as Extract<
        ServerMessage,
        { type: "tool_approval_request" }
      >;
      expect(card, `${backendId.toUpperCase()}_COMPUTE_CARD_PER_USE`).toMatchObject({
        toolName: runTool,
        toolUseId: "toolu_ithaca_run",
        kind: "command",
      });
      expect(JSON.stringify(card)).not.toContain(SENTINEL);
      h.send({ type: "tool_approval", toolUseId: card.toolUseId, always: true });
      await h.until(
        () => results.length === 1 && !h.app.wsHost.coordinator.isTurnActive(),
        "the first turn to end",
      );
      expect(results[0], `${backendId.toUpperCase()}_COMPUTE_RUN_STARTS`).toMatchObject({
        ok: true,
        job: { instance: "boat-small" },
      });
      const row = h.app.db
        .query(
          "SELECT principal_id, session_id, turn_id, tool_use_id FROM compute_hosted_jobs WHERE job_id = ?",
        )
        .get(jobId) as Record<string, string>;
      expect(
        { session: row.session_id, toolUse: row.tool_use_id },
        `${backendId.toUpperCase()}_COMPUTE_HOST_IDENTITY`,
      ).toEqual({ session: h.session, toolUse: "toolu_ithaca_run" });
      expect(
        h.app.db
          .query("SELECT COUNT(*) AS n FROM compute_budget_reservations WHERE job_id = ?")
          .get(jobId),
        "RESERVED_AGAINST_TURN",
      ).toEqual({ n: 1 });
      const span = h.app.wsHost.activity!.store.getSpan(`compute:${jobId}`)!;
      expect(span, "COMPUTE_ACTIVITY_ROOT_RUN").toMatchObject({
        origin: "compute",
        sessionId: h.session,
        jobName: "boat-small",
      });
      expect(span.attrs["brain.compute.turn"]).toBe(row.turn_id);
      // An "always" answer to a command card is never remembered: the next run asks again.
      expect(
        h.app.wsHost.toolPermissions?.isAutoAllowed(runTool) ?? false,
        "COMPUTE_CARD_NEVER_REMEMBERED",
      ).toBe(false);

      h.send({
        type: "chat_message",
        text: "Collect the charts",
        requestId: "compute-collect",
        sessionId: h.session,
      });
      await h.until(
        () => results.length === 2 && !h.app.wsHost.coordinator.isTurnActive(),
        "the second turn to end",
      );
      expect(results[1], `${backendId.toUpperCase()}_LATER_TURN_COLLECTS`).toMatchObject({
        ok: true,
        artifacts: [{ path: "out/log.txt", status: "collected" }],
      });
      expect(JSON.stringify(results)).not.toContain(SENTINEL);
      const events = h.app.db
        .query(
          "SELECT kind, payload FROM governance_events WHERE kind IN ('outward_action', 'taint')",
        )
        .all() as Array<{ kind: string; payload: string }>;
      expect(
        events.find((event) => event.kind === "outward_action")!.payload,
        "COMPUTE_OUTWARD_ACTION",
      ).toContain('"action":"compute_run"');
      h.expectGoverned();
    } finally {
      await h.close();
    }
  }, 60_000);

  test(`${backendId}: cancelling a turn cancels the job it started and records the release`, async () => {
    let jobId = "";
    const h = await hosted(backendId, [
      async (bridge, signal) => {
        const result = await bridge.compute!({
          tool: "brain_compute_run",
          input: { provider: "boat-small", argv: ["sleep", "600"] },
          toolUseId: "toolu_ithaca_sleep",
        });
        if (result.ok) jobId = (result as unknown as { job: { id: string } }).job.id;
        await new Promise<void>((done) => {
          if (signal.aborted) done();
          else signal.addEventListener("abort", () => done(), { once: true });
        });
      },
    ]);
    try {
      h.send({ type: "chat_message", text: "Run the long survey", requestId: "compute-cancel" });
      await h.until(
        () => h.frames().some((f) => f.type === "tool_approval_request"),
        "the approval card",
      );
      const card = h.frames().find((f) => f.type === "tool_approval_request") as {
        toolUseId: string;
      };
      h.send({ type: "tool_approval", toolUseId: card.toolUseId });
      await h.until(() => jobId !== "", "the job to start");
      expect(h.fake.liveSandboxes()).toBe(1);
      h.send({ type: "cancel", sessionId: h.session });
      await h.until(
        () => h.app.wsHost.activity!.store.getSpan(`compute:${jobId}`)?.outcome != null,
        "the job's run to end",
      );
      const span = h.app.wsHost.activity!.store.getSpan(`compute:${jobId}`)!;
      expect(
        { outcome: span.outcome, cleanup: span.attrs["brain.compute.cleanup"] },
        `${backendId.toUpperCase()}_ABORT_CANCELS_JOB`,
      ).toEqual({ outcome: "cancelled", cleanup: "released" });
      expect(h.fake.liveSandboxes()).toBe(0);
      h.expectGoverned();
    } finally {
      await h.close();
    }
  }, 60_000);
}

test("the compute brain already has its attachment root when boot reconciliation starts", async () => {
  const reconcile = attachmentSweep.reconcileAttachments;
  const roots: boolean[] = [];
  const boot = spyOn(attachmentSweep, "reconcileAttachments").mockImplementation(
    (brain, ...rest) => {
      const root = lstatSync(resolve(brain, ATTACHMENT_DIR), { throwIfNoEntry: false });
      roots.push(root?.isDirectory() ?? false);
      return reconcile(brain, ...rest);
    },
  );
  try {
    const h = await hosted("pi", []);
    await h.close();
    expect(roots, "ATTACHMENT_ROOT_BEFORE_BOOT_RECONCILIATION").toEqual([true]);
  } finally {
    boot.mockRestore();
  }
}, 60_000);

test("readiness reports hosted compute on /api/status runtime", async () => {
  const h = await hosted("claude", []);
  try {
    const status = h.app.wsHost.computeTools!.status();
    expect(status, "READINESS_ON_HOST").toMatchObject({
      enabled: true,
      stateMasked: true,
      core: "present",
    });
    expect(status.stateDir).toEndWith("ui.db.compute");
  } finally {
    await h.close();
  }
}, 60_000);

/** One normal turn leaves these jobs to the host driver. */
async function longJobs(count: number, uncertain = false, mode: AuthMode = "password") {
  const jobs: string[] = [];
  const h = await hosted(
    "pi",
    [
      async (bridge) => {
        for (let i = 0; i < count; i++) {
          const result = await bridge.compute!({
            tool: "brain_compute_run",
            input: { provider: "boat-small", argv: ["sleep", "600"] },
            toolUseId: `toolu_ithaca_${i}`,
          });
          if (!result.ok) throw new Error(JSON.stringify(result));
          const { job } = result as unknown as { job: { id: string; state: string } };
          expect(job.state).toBe(uncertain ? "uncertain" : "running");
          jobs.push(job.id);
        }
      },
    ],
    mode,
  );
  try {
    if (uncertain) h.fake.failNext("exec", { status: 502, code: "bad_gateway" });
    h.send({ type: "chat_message", text: "Survey the coast", requestId: "survey" });
    for (let i = 0; i < count; i++) {
      const toolUseId = `toolu_ithaca_${i}`;
      await h.until(
        () =>
          h.frames().some((f) => f.type === "tool_approval_request" && f.toolUseId === toolUseId),
        "the survey card",
      );
      h.send({ type: "tool_approval", toolUseId });
    }
    await h.until(
      () => jobs.length === count && !h.app.wsHost.coordinator.isTurnActive(),
      "the survey turn to end",
    );
    h.expectGoverned();
    expect(h.fake.liveSandboxes()).toBe(count);
    const reservation = (id: string) =>
      h.app.db
        .query("SELECT status, actual_usd FROM compute_budget_reservations WHERE job_id = ?")
        .get(id);
    const span = (id: string) => h.app.wsHost.activity!.store.getSpan(`compute:${id}`);
    await h.until(() => jobs.every((id) => !!span(id)), "the open survey runs");
    for (const id of jobs) {
      expect(reservation(id)).toEqual({ status: "active", actual_usd: null });
      expect(span(id)?.outcome).toBeNull();
    }
    return { ...h, jobs, reservation, span };
  } catch (error) {
    await h.close();
    throw error;
  }
}

test("only an authenticated owner can abandon an uncertain hosted job, with a durable decision and unknown cost", async () => {
  const h = await longJobs(1, true);
  try {
    const id = h.jobs[0]!;
    const path = `/api/compute/jobs/${id}/abandon`;
    const reason = "The ship has left the island";
    const agent = seedServingDb(h.app.db, (db) =>
      createPrincipal(db, {
        authMethod: "delegated",
        createdBy: h.principal.id,
        label: "Mentor",
        ttlSeconds: 60,
      }),
    );
    const events = () =>
      h.app.db
        .query("SELECT actor, payload FROM governance_events WHERE kind = 'compute_abandon'")
        .all() as { actor: string; payload: string }[];
    await h.until(() => h.span(id)?.attrs["brain.compute.stuck"] === true, "stuck flag");
    expect((await h.post(path, { reason }, null)).status).toBe(401);
    expect((await h.post(path, { reason }, agent.id)).status, "DELEGATED_OWNER_REFUSED").toBe(403);
    expect((await h.post(path, { reason: "  " })).status).toBe(400);
    expect((await h.post(path, { reason, principalId: agent.id })).status).toBe(400);
    expect(events()).toEqual([]);
    expect(h.fake.liveSandboxes()).toBe(1);

    // Refuse the decision if governance cannot commit it, then retry in place.
    seedServingDb(h.app.db, (db) =>
      db.exec(
        "CREATE TRIGGER refuse_abandon BEFORE INSERT ON governance_events WHEN NEW.kind = 'compute_abandon' BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END",
      ),
    );
    expect((await h.post(path, { reason })).status).toBe(503);
    expect(h.reservation(id)).toEqual({ status: "active", actual_usd: null });
    expect(h.fake.liveSandboxes()).toBe(1);
    seedServingDb(h.app.db, (db) => db.exec("DROP TRIGGER refuse_abandon"));

    // RETURNING describes the attempted insert, before any AFTER trigger.
    const requests = h.fake.requests.length;
    for (const change of [
      "DELETE FROM governance_events",
      "UPDATE governance_events SET actor = 'server'",
      "UPDATE governance_events SET payload = json_set(payload, '$.principalId', 'mentor')",
      "UPDATE governance_events SET payload = json_set(payload, '$.reason', 'A different reason')",
      "UPDATE governance_events SET payload = json_set(payload, '$.jobId', 'another-job')",
      "UPDATE governance_events SET turn_id = 't-2'",
    ]) {
      seedServingDb(h.app.db, (db) =>
        db.exec(`CREATE TRIGGER damage_decision AFTER INSERT ON governance_events
          WHEN NEW.kind = 'compute_abandon' BEGIN ${change} WHERE id = NEW.id; END`),
      );
      expect((await h.post(path, { reason })).status, "VERIFY_PERSISTED_ABANDONMENT").toBe(503);
      expect(events(), "ROLL_BACK_DAMAGED_DECISION").toEqual([]);
      expect(h.reservation(id)).toEqual({ status: "active", actual_usd: null });
      expect(h.span(id)?.outcome).toBeNull();
      expect(h.fake.liveSandboxes()).toBe(1);
      expect(h.fake.requests.length).toBe(requests);
      seedServingDb(h.app.db, (db) => db.exec("DROP TRIGGER damage_decision"));
    }

    const accepted = await h.post(path, { reason });
    expect([accepted.status, await accepted.json()]).toEqual([
      200,
      { jobId: id, state: "abandoned", cleanup: "released", settled: true },
    ]);
    await h.until(() => h.span(id)?.outcome != null, "abandoned run to close");
    expect(h.span(id)).toMatchObject({
      outcome: "error",
      attrs: {
        "brain.compute.cleanup": "released",
        "brain.compute.stuck": false,
        "brain.compute.cost_coverage": "unknown",
      },
    });
    expect(h.reservation(id), "ABANDONMENT_COST_UNKNOWN").toEqual({
      status: "settled",
      actual_usd: null,
    });
    expect(h.fake.liveSandboxes()).toBe(0);
    expect((await h.post(path, { reason })).status).toBe(409);
    expect(events().map((e) => ({ actor: e.actor, ...JSON.parse(e.payload) }))).toEqual([
      { actor: "user", jobId: id, principalId: h.principal.id, reason },
    ]);
  } finally {
    await h.close();
  }
}, 60_000);

test("only the owner can end a job whose record is permanently lost, by saying so", async () => {
  const h = await longJobs(1, true);
  try {
    const id = h.jobs[0]!;
    const path = `/api/compute/jobs/${id}/abandon`;
    const reason = "The ship has left the island";
    const lost = { reason, acceptLostRecord: true };
    const answer = async (body: unknown, as: string | null = h.principal.id) => {
      const response = await h.post(path, body, as);
      return [response.status, await response.json()];
    };
    const decisions = () =>
      (
        h.app.db
          .query("SELECT payload FROM governance_events WHERE kind = 'compute_abandon'")
          .all() as { payload: string }[]
      ).map((e) => JSON.parse(e.payload));
    const agent = seedServingDb(h.app.db, (db) =>
      createPrincipal(db, {
        authMethod: "delegated",
        createdBy: h.principal.id,
        label: "Mentor",
        ttlSeconds: 60,
      }),
    );
    const host = h.app.wsHost.computeTools!;
    // Drain any in-flight driver pass before moving the record synchronously,
    // so an active visit cannot publish job.json back over the simulated loss.
    await host.drive();
    renameSync(h.record(id), h.record(id) + ".lost");
    await h.until(() => host.recoveryStatus().unresolvedJobs === 1, "the reported loss");
    expect(host.recoveryStatus().firstCause).toMatchObject({
      jobId: id,
      errorClass: "JobRecordMissing",
      errorCode: null,
    });
    const requests = h.fake.requests.length;

    expect((await h.post(path, lost, null)).status).toBe(401);
    expect((await h.post(path, lost, agent.id)).status, "DELEGATED_LOSS_REFUSED").toBe(403);
    for (const acceptLostRecord of [false, "true", null])
      expect((await h.post(path, { reason, acceptLostRecord })).status).toBe(400);
    expect(await answer({ reason }), "LOSS_NEEDS_THE_FLAG").toEqual([
      409,
      { error: "COMPUTE_JOB_RECORD_LOST" },
    ]);
    // A damaged record is not a lost one.
    await writeFile(h.record(id), "{");
    expect(await answer(lost), "DAMAGED_RECORD_ANSWER").toEqual([
      409,
      { error: "COMPUTE_JOB_RECORD_UNUSABLE" },
    ]);
    await rename(h.record(id), h.record(id) + ".damaged");
    // Nothing settles on a decision governance did not keep.
    seedServingDb(h.app.db, (db) =>
      db.exec(`CREATE TRIGGER damage_decision AFTER INSERT ON governance_events
        WHEN NEW.kind = 'compute_abandon' BEGIN
        UPDATE governance_events SET payload = json_remove(payload, '$.lostRecord') WHERE id = NEW.id; END`),
    );
    expect((await h.post(path, lost)).status, "VERIFY_PERSISTED_LOSS").toBe(503);
    expect(decisions()).toEqual([]);
    expect(h.reservation(id)).toEqual({ status: "active", actual_usd: null });
    seedServingDb(h.app.db, (db) => db.exec("DROP TRIGGER damage_decision"));

    expect(await answer(lost), "OWNER_ENDS_LOST_JOB").toEqual([
      200,
      { jobId: id, state: "abandoned", cleanup: "unknown", settled: true },
    ]);
    expect(decisions()).toEqual([
      { jobId: id, principalId: h.principal.id, reason, lostRecord: true },
    ]);
    expect(host.recoveryStatus()).toEqual({ unresolvedJobs: 0, firstCause: null });
    expect(host.status().openJobs).toBe(0);
    expect(h.reservation(id)).toEqual({ status: "settled", actual_usd: null });
    expect(h.span(id)).toMatchObject({
      outcome: "error",
      attrs: { "brain.compute.cleanup": "unknown", "brain.compute.cost_coverage": "unknown" },
    });
    expect(h.fake.requests.length, "NO_PROVIDER_CALL").toBe(requests);
    expect((await h.post(path, lost)).status).toBe(409);
    expect(decisions()).toHaveLength(1);
  } finally {
    await h.close();
  }
}, 60_000);

for (const mode of ["tailscale", "none", "proxy"] as const)
  test(`abandonment requires an authenticated host owner in ${mode} mode`, async () => {
    const h = await longJobs(1, true, mode);
    try {
      const id = h.jobs[0]!;
      const path = `/api/compute/jobs/${id}/abandon`;
      const reason = "The ship has left the island";
      const decisions = () =>
        h.app.db
          .query<{ actor: string; payload: string }, []>(
            "SELECT actor, payload FROM governance_events WHERE kind = 'compute_abandon'",
          )
          .all()
          .map(({ actor, payload }) => ({ actor, ...JSON.parse(payload) }));
      if (mode === "tailscale") {
        expect((await h.post(path, { reason }, null)).status).toBe(403);
        expect(decisions()).toEqual([]);
      }
      const result = await h.post(path, { reason });
      if (mode === "tailscale") {
        expect(result.status, "AUTHENTICATED_TAILSCALE_OWNER").toBe(200);
        expect(await result.json()).toMatchObject({
          jobId: id,
          cleanup: "released",
          settled: true,
        });
        expect(decisions()).toEqual([
          { actor: "user", principalId: h.principal.id, jobId: id, reason },
        ]);
        expect(h.reservation(id)).toEqual({ status: "settled", actual_usd: null });
        expect(h.fake.liveSandboxes()).toBe(0);
      } else {
        expect(result.status, "REFUSE_UNAUTHENTICATED_OR_PROXY").toBe(403);
        expect(decisions()).toEqual([]);
        expect(h.reservation(id)).toEqual({ status: "active", actual_usd: null });
        expect(h.fake.liveSandboxes()).toBe(1);
      }
    } finally {
      await h.close();
    }
  }, 60_000);

test("owner abandonment refuses a running job and a job from another brain", async () => {
  const h = await longJobs(1);
  const other = await hosted("claude", []);
  try {
    const id = h.jobs[0]!;
    const path = `/api/compute/jobs/${id}/abandon`;
    expect((await h.post(path, { reason: "No reply" })).status, "ONLY_UNCERTAIN").toBe(409);
    expect((await other.post(path, { reason: "No reply" })).status).toBe(404);
    expect(h.reservation(id)).toEqual({ status: "active", actual_usd: null });
    expect(h.fake.liveSandboxes()).toBe(1);
    expect(
      h.app.db.query("SELECT 1 FROM governance_events WHERE kind = 'compute_abandon'").get(),
    ).toBeNull();
  } finally {
    await other.close();
    await h.close();
  }
}, 60_000);

test("owner retirement cancels and releases every outstanding job and settles its reservation", async () => {
  const h = await longJobs(2);
  try {
    await h.app.wsHost.catalog.settled!();
    const response = await h.post("/api/chat-deletions", {
      operationId: "retire-coast-survey",
      target: { sessionId: h.session },
      expected: { backendId: "pi", generation: 1 },
    });
    expect([response.status, await response.json()]).toMatchObject([200, { status: "removed" }]);

    // Retirement starts asynchronous cancellation. The receipt alone proves
    // neither the provider effects nor the separately committed accounting.
    await h.until(
      () =>
        h.jobs.every((id) => h.span(id)?.outcome != null) &&
        h.app.wsHost.computeTools!.status().openJobs === 0,
      "RETIREMENT_CLOSES_BOTH_RUNS",
    );
    expect(h.fake.liveSandboxes()).toBe(0);
    for (const id of h.jobs) {
      expect(h.span(id)).toMatchObject({
        outcome: "cancelled",
        attrs: { "brain.compute.cleanup": "released" },
      });
      expect(h.reservation(id)).toMatchObject({ status: "settled" });
      expect(
        h.app.db.query("SELECT settled_at FROM compute_hosted_jobs WHERE job_id = ?").get(id),
      ).toEqual({ settled_at: expect.any(Number) });
    }
  } finally {
    await h.close();
  }
}, 60_000);

test("budgetCompute gates usage, journal and history per connection even for two tabs of one login", async () => {
  const legacy =
    "Built-in inference, relayed brain CLI providers and Apify runs this host admitted; other provider and tool spend is not metered";
  const current =
    "Built-in inference, relayed brain CLI providers, hosted compute jobs and Apify runs this host admitted; other provider and tool spend is not metered";
  const h = await hosted("pi", [
    async (bridge) => {
      const run = await bridge.compute!({
        tool: "brain_compute_run",
        input: { provider: "boat-small", argv: ["sleep", "600"] },
        toolUseId: "toolu_survey",
      });
      if (!run.ok) throw new Error(JSON.stringify(run));
      bridge.activity?.({
        kind: "usage",
        usage: { inputTokens: 10, outputTokens: 5 },
        atToolBoundary: false,
      });
      await h.until(() => h.frames().some((f) => f.type === "usage" && !!f.budget), "budget usage");
    },
  ]);
  try {
    const host = h.app.wsHost;
    const handlers = createWsHandlers(host, h.principal);
    const frames: ServerMessage[] = [];
    const ws: WSContext = { send: (data) => frames.push(JSON.parse(data)) };
    const send = (payload: unknown) =>
      handlers.onMessage({ data: JSON.stringify(payload) } as MessageEvent, ws);
    await handlers.onOpen(undefined as never, ws);
    await send({ type: "client_hello", protocolRev: 5, capabilities: { budgetCompute: true } });
    await h.send({ type: "client_hello", protocolRev: 5, capabilities: { activityCompute: true } });
    h.send({ type: "chat_message", text: "Survey the coast", requestId: "survey-budget" });
    await h.until(() => h.frames().some((f) => f.type === "tool_approval_request"), "survey card");
    const card = h.frames().find((f) => f.type === "tool_approval_request")!;
    h.send({ type: "tool_approval", toolUseId: card.toolUseId, turnId: card.turnId });
    await h.until(
      () => !host.coordinator.isTurnActive() && h.frames().some((f) => f.type === "result"),
      "survey end",
    );
    await host.historySettled();

    const usage = h.frames().find((f) => f.type === "usage")!;
    expect(usage.budget?.coverage, "LEGACY_USAGE_BYTES").toBe(legacy);
    const live = frames.find((f) => f.type === "usage")!;
    expect(live.budget).toEqual({ ...usage.budget!, coverage: current });
    expect(frames.findLast((f) => f.type === "turn_journal")?.journal.budget?.coverage).toBe(
      current,
    );
    expect(h.frames().findLast((f) => f.type === "turn_journal")?.journal.budget?.coverage).toBe(
      legacy,
    );

    h.history.push({
      role: "assistant",
      content: "The survey began.",
      turnId: usage.turnId,
      toolCalls: [],
    });
    const read = () =>
      h.app.db.query("SELECT receipt FROM turn_budget_usage WHERE turn_id = ?").get(usage.turnId);
    const stored = read();
    await send({ type: "session_resume", sessionId: h.session });
    await h.send({ type: "session_resume", sessionId: h.session });
    const replay = (messages: ServerMessage[]) =>
      messages.findLast((f) => f.type === "session_history")?.messages[0]?.journal?.budget
        ?.coverage;
    await h.until(() => !!replay(frames) && !!replay(h.frames()), "both journal replays");
    expect([replay(frames), replay(h.frames())]).toEqual([current, legacy]);
    expect(read()).toEqual(stored);
    expect(host.prepareHistory(h.session, h.history)[0]?.journal?.budget?.coverage).toBe(legacy);
    expect(h.history[0]?.journal).toBeUndefined();
  } finally {
    await h.close();
  }
}, 60_000);

for (const [step, on] of [
  ["end", "UPDATE OF outcome ON activity_spans"],
  ["rollup", "INSERT ON activity_run_rollups"],
  ["reservation", "UPDATE OF status ON compute_budget_reservations"],
  ["host", "UPDATE OF settled_at ON compute_hosted_jobs"],
] as const)
  test(`owner abandonment waits for the ${step} write and retries without another decision`, async () => {
    const h = await longJobs(1, true);
    try {
      const jobId = h.jobs[0]!;
      const host = h.app.wsHost.computeTools!;
      const row = () =>
        h.app.db.query("SELECT settled_at FROM compute_hosted_jobs WHERE job_id = ?").get(jobId);
      const rollup = () =>
        h.app.db
          .query("SELECT outcome, cost_usd FROM activity_run_rollups WHERE run_id = ?")
          .get(`compute:${jobId}`);
      await h.until(() => h.span(jobId)?.attrs["brain.compute.stuck"] === true, "stuck job");
      seedServingDb(h.app.db, (db) =>
        db.exec(
          step === "reservation" || step === "host"
            ? `CREATE TRIGGER refuse_terminal BEFORE ${on} BEGIN SELECT RAISE(IGNORE); END`
            : `CREATE TRIGGER refuse_terminal BEFORE ${on} WHEN NEW.origin = 'compute' BEGIN SELECT RAISE(ABORT, 'Activity unavailable'); END`,
        ),
      );
      const response = await h.post(`/api/compute/jobs/${jobId}/abandon`, {
        reason: "The ship has left the island",
      });
      expect(response.status).toBe(200);
      expect(
        await response.json(),
        step === "host" ? "HOST_WRITE_PENDING" : "ACTIVITY_PENDING_BEFORE_SETTLEMENT",
      ).toEqual({
        jobId,
        state: "abandoned",
        cleanup: "released",
        settled: false,
      });
      await host.drive();
      expect(row()).toEqual({ settled_at: null });
      expect(h.span(jobId)?.outcome).toBe(step === "host" ? "error" : null);
      expect(rollup()).toEqual(step === "host" ? { outcome: "error", cost_usd: null } : null);
      expect(h.reservation(jobId)).toEqual({
        status: step === "reservation" ? "active" : "settled",
        actual_usd: null,
      });
      expect(h.fake.liveSandboxes()).toBe(0);
      const requests = h.fake.requests.length;
      const recovery = async (principal = h.principal.id) => {
        const cookie = (await generateSignedCookie("brain_ui_session", principal, SECRET)).split(
          ";",
        )[0]!;
        const res = await h.app.fetch(
          new Request("http://localhost/api/status", {
            headers: { cookie, host: "localhost" },
          }),
        );
        expect(res.status).toBe(200);
        return ((await res.json()) as { computeRecovery?: unknown }).computeRecovery;
      };
      for (let i = 0; i < 7; i++) await host.drive();
      expect(await recovery(), "OWNER_SETTLEMENT_DIAGNOSTIC").toMatchObject({
        unresolvedJobs: 1,
        firstCause: {
          jobId,
          site: step === "reservation" ? "budget" : step === "host" ? "host" : "activity",
          // Crossing the write worker keeps the kind of failure (#3347).
          ...(step === "reservation" || step === "host"
            ? { errorClass: "ComputeVerificationError", errorCode: null }
            : { errorClass: "SQLiteError", errorCode: "SQLITE_CONSTRAINT" }),
          message: expect.any(String),
          at: expect.any(Number),
        },
      });
      const agent = seedServingDb(h.app.db, (db) =>
        createPrincipal(db, {
          authMethod: "delegated",
          createdBy: h.principal.id,
          label: "Mentor",
          ttlSeconds: 60,
        }),
      );
      expect(await recovery(agent.id), "SETTLEMENT_DIAGNOSTIC_OWNER_ONLY").toBeUndefined();
      seedServingDb(h.app.db, (db) => db.exec("DROP TRIGGER refuse_terminal"));
      await h.until(() => host.status().openJobs === 0, "automatic settlement retry");
      expect(await recovery()).toEqual({ unresolvedJobs: 0, firstCause: null });
      expect(row()).toEqual({ settled_at: expect.any(Number) });
      expect(h.reservation(jobId)).toEqual({ status: "settled", actual_usd: null });
      expect(h.span(jobId)).toMatchObject({
        outcome: "error",
        attrs: {
          "brain.compute.stuck": false,
          "brain.compute.cleanup": "released",
          "brain.compute.cost_coverage": "unknown",
        },
      });
      expect(rollup()).toEqual({ outcome: "error", cost_usd: null });
      expect(h.fake.requests.length).toBe(requests);
      expect(
        h.app.db
          .query("SELECT COUNT(*) AS n FROM governance_events WHERE kind = 'compute_abandon'")
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      await h.close();
    }
  }, 60_000);

test("signed abandonment after a stale sweep commits the recovery event with the host row", async () => {
  const h = await longJobs(1, true);
  try {
    const id = h.jobs[0]!;
    const runId = `compute:${id}`;
    const host = h.app.wsHost.computeTools!;
    await h.until(() => h.span(id)?.attrs["brain.compute.stuck"] === true, "stuck job");
    const writer = writableTestConnection(h.app.db);
    try {
      const sweep = createActivityStore(writer, { writer: "after-restart" });
      sweep.sweepStale(60_000, Date.now() + 120_000);
    } finally {
      writer.close();
    }
    const before = h.span(id);
    expect(before?.outcome).toBe("interrupted");
    const results = () =>
      h.app.wsHost
        .activity!.store.snapshotRun(runId)
        ?.events.filter((e) => e.eventType === "compute_settlement");
    seedServingDb(h.app.db, (db) =>
      db.exec(`CREATE TRIGGER suppress_recovery BEFORE INSERT ON activity_events
      WHEN NEW.event_type = 'compute_settlement' BEGIN SELECT RAISE(IGNORE); END`),
    );
    const accepted = await h.post(`/api/compute/jobs/${id}/abandon`, {
      reason: "The ship has left the island",
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      state: "abandoned",
      cleanup: "released",
      settled: false,
    });
    await host.drive();
    expect(host.status().openJobs, "RECOVERY_EVENT_REQUIRED").toBe(1);
    expect(results()).toEqual([]);
    expect(h.fake.liveSandboxes()).toBe(0);
    seedServingDb(h.app.db, (db) => db.exec("DROP TRIGGER suppress_recovery"));
    await h.until(() => host.status().openJobs === 0, "automatic settlement after the sweep");
    expect(h.span(id)).toEqual(before);
    expect(h.reservation(id)).toEqual({ status: "settled", actual_usd: null });
    expect(results()).toEqual([
      expect.objectContaining({
        payload: {
          state: "abandoned",
          cleanup: "released",
          outcome: "error",
          actualUsd: null,
        },
      }),
    ]);
    expect(
      h.app.db
        .query("SELECT COUNT(*) AS n FROM governance_events WHERE kind = 'compute_abandon'")
        .get(),
    ).toEqual({ n: 1 });
  } finally {
    await h.close();
  }
}, 60_000);
