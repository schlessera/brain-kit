/** One private-state refusal, reported alike by status, Activity, chat, retry and handoff (#4502). */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  WorkerPrivateStateError,
  type WorkerPrivateStateReason,
} from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage, SystemStatus } from "@schlessera/brain-ui-sdk/protocol";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { until } from "../../../tests/helpers/until";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { createRuntimeStatus } from "../src/activity/runtime-status";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createHostBoundary, hostExecution, type HostBoundary } from "../src/brain/host-boundary";
import { JournalStorageUnavailable } from "../src/brain/journal-accounting";
import * as operationalState from "../src/brain/operational-state";
import { createTurnJournal } from "../src/brain/turn-journal";
import { createPrincipal } from "../src/db/principals";
import { emitTurnError } from "../src/ws/bridge";
import { handleClientMessage as dispatch } from "../src/ws/dispatch";
import { makeFakeBackend } from "./helpers/fake-backend";
import { isolationVerdicts } from "./helpers/isolation-verdicts";
import { createFixtureApp } from "./helpers/native-app-fixture";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture";
import { testAuthorization, testPrincipal } from "./helpers/principal";
import { createTestUiDb } from "./helpers/seed-ui-db";
import { seedServingDb } from "./helpers/serving-seed";
import { testServerConfig } from "./helpers/test-config";
import {
  addClient,
  closeDb,
  isTurnActive,
  resetForTests,
  setBackendsForTests,
  testHost,
  useTestDb,
} from "./helpers/test-host";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const REASONS = [
  "private_state_unverified",
  "private_state_exposed",
  "private_state_in_brain",
  "database_in_brain",
] as const satisfies readonly WorkerPrivateStateReason[];
const ALIASES = [
  "private_state_unverified",
  "private_state_in_brain",
  "database_in_brain",
] as const;

function brainRoot() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-refusal-")),
    brain = join(root, "brain");
  mkdirSync(join(brain, "notes"), { recursive: true });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return { root, brain };
}
const exposed = () =>
  new WorkerPrivateStateError(
    "private_state_exposed",
    "turn journal is reachable in the worker's namespace at /opt/aeolus",
  );

describe("the boundary's status", () => {
  for (const reason of ALIASES)
    test(`${reason} after a verified check offers no strict fallback, keeps the egress facts and precedes the working directory`, async () => {
      const { brain } = brainRoot(),
        verdicts = isolationVerdicts(brain);
      cleanups.push(() => verdicts.close());
      const { boundary } = verdicts;
      const before = boundary.status();
      expect(before.profile, "A_VERIFIED_HOST_STATES_A_PROFILE").toBe("strict");
      expect(boundary.privateStateStatus!().refusal, "NO_REFUSAL_WHILE_VERIFIED").toBeUndefined();

      const restore = verdicts.refusals[reason]();
      const status = boundary.status();
      expect(status, "STATUS_NAMES_THE_REFUSAL").toMatchObject({ available: false, reason });
      expect(status.profile, "NO_STRICT_FALLBACK").toBeUndefined();
      expect(status.profileFallback, "NO_FALLBACK_TEXT").toBeUndefined();
      expect(status.egress, "EGRESS_FACTS_REMAIN").toEqual(before.egress!);
      expect(boundary.privateStateStatus!().refusal, "LIVE_STATUS_NAMES_THE_REFUSAL").toMatchObject(
        { reason },
      );

      const cwd = spyOn(hostExecution, "cwd").mockReturnValue(join(brain, "notes"));
      try {
        expect(boundary.governed(), "THE_REFUSAL_PRECEDES_THE_WORKING_DIRECTORY").toMatchObject({
          available: false,
          reason,
        });
        expect(boundary.status(), "STATUS_AGREES_ON_PRECEDENCE").toMatchObject({ reason });
        expect(await boundary.prepare(), "ADMISSION_STILL_REFUSES").toMatchObject({
          available: false,
          reason,
        });
        restore();
        expect(boundary.status(), "THE_WORKING_DIRECTORY_IS_NEXT").toMatchObject({
          available: false,
          reason: "server_cwd_in_brain",
          profile: "strict",
        });
        expect(boundary.privateStateStatus!().refusal, "A_PASSING_CHECK_CLEARS").toBeUndefined();
      } finally {
        cwd.mockRestore();
      }
    });

  /** A boundary whose maintenance probe has passed, so only the deferred version check can refuse. */
  async function probed() {
    const { root, brain } = brainRoot();
    const probe = spyOn(hostExecution, "probe").mockReturnValue({ ok: true }),
      maintenance = spyOn(hostExecution, "maintenanceProbe").mockImplementation(
        async () => ({ ok: true }) as never,
      );
    cleanups.push(() => {
      probe.mockRestore();
      maintenance.mockRestore();
    });
    const boundary = createHostBoundary({
      brainPath: brain,
      dbPath: join(root, "ui.db"),
      exec: {},
    });
    cleanups.push(() => boundary.disposePrivateState?.());
    const view = createFixtureWorkerStartupView(brain);
    cleanups.push(() => view.cleanup());
    expect(await boundary.prepare(undefined, view), "THE_PROBE_PASSED").toEqual({
      available: true,
    });
    return boundary;
  }
  const refusalOf = (boundary: HostBoundary) => ({
    status: boundary.status(),
    live: boundary.privateStateStatus!().refusal,
  });

  test("a deferred version check that refuses is reported from the moment it is deferred, until the first check that passes", async () => {
    const boundary = await probed();
    let answer: Error | undefined = exposed();
    boundary.deferPreflight!(async () => answer, exposed());
    const reported = {
      status: { available: false, reason: "private_state_exposed", egress: { active: false } },
      live: { reason: "private_state_exposed" },
    };
    const deferred = refusalOf(boundary);
    expect(deferred, "BOOT_DEFERRAL_IS_REPORTED").toMatchObject(reported);
    expect(deferred.status.profile, "DEFERRED_REFUSAL_OFFERS_NO_STRICT").toBeUndefined();
    expect(await boundary.prepare(), "ADMISSION_REFUSES").toMatchObject({
      available: false,
      reason: "private_state_exposed",
    });
    expect(refusalOf(boundary), "THE_REPEATED_REFUSAL_IS_REPORTED").toMatchObject(reported);
    answer = undefined;
    expect(await boundary.prepare(), "THE_FIRST_PASS_ADMITS").toEqual({ available: true });
    const passed = refusalOf(boundary);
    expect(passed.live, "THE_FIRST_PASS_CLEARS_LIVE_STATUS").toBeUndefined();
    expect(passed.status.available, "THE_FIRST_PASS_CLEARS_STATUS").toBe(true);
  });

  test("a version that is known and too low clears the refusal; a cancelled check does not", async () => {
    const boundary = await probed(),
      stopped = new AbortController();
    let cancel = true;
    boundary.deferPreflight!(async (_gate, signal) => {
      if (cancel) stopped.abort(new Error("Circe called it back"));
      signal.throwIfAborted();
      throw new Error("the brain CLI is 0.1.0");
    }, exposed());
    const outcome = (signal?: AbortSignal) =>
      boundary
        .run({ command: ["true"], env: {}, gate: "none", ...(signal ? { signal } : {}) } as never)
        .then(
          () => undefined,
          (error: Error) => error.message,
        );
    expect(await outcome(stopped.signal), "THE_RUNNING_CHECK_IS_CANCELLED").toBe(
      "Circe called it back",
    );
    cancel = false;
    expect(refusalOf(boundary).live, "A_CANCELLED_CHECK_PROVES_NOTHING").toMatchObject({
      reason: "private_state_exposed",
    });
    expect(await outcome(), "THE_VERSION_REFUSES").toBe("the brain CLI is 0.1.0");
    expect(refusalOf(boundary).live, "A_KNOWN_VERSION_CLEARS_THE_EXPOSURE").toBeUndefined();
  });

  test("an admission question that fails for another reason is left to the admission", async () => {
    const boundary = await probed();
    boundary.deferPreflight!(async () => {
      throw new Error("the brain CLI is 0.1.0");
    });
    expect(await boundary.admissionRefusal!(), "NOT_A_PRIVATE_STATE_REFUSAL").toBeUndefined();
    boundary.deferPreflight!(async () => exposed(), exposed());
    expect(await boundary.admissionRefusal!(), "THE_ADMISSION_REFUSAL").toMatchObject({
      reason: "private_state_exposed",
      detail: exposed().message,
    });
  });
});

test("Activity's log says both profiles refuse for every private-state reason, and strict runs only for the working directory", () => {
  const lines: string[] = [];
  const runtime = createRuntimeStatus(undefined, {
    emit: (record: { body: string }) => lines.push(record.body),
  } as never);
  for (const reason of [...REASONS, "server_cwd_in_brain"] as const)
    runtime.recordGoverned({ hostExecution: "worker", available: false, reason, detail: "Ogygia" });
  for (const [index, reason] of REASONS.entries())
    expect(lines[index], `BOTH_PROFILES_REFUSE_${reason}`).toContain(
      `(${reason}): Ogygia. Governed and strict turns are refused`,
    );
  expect(lines[4], "THE_WORKING_DIRECTORY_FALLS_BACK").toContain("run under strict");
});

describe("a turn's error", () => {
  function reported(error: unknown) {
    const frames: unknown[] = [];
    emitTurnError(
      {
        sendToTurnAudience: (_principal: unknown, frame: unknown) => frames.push(frame),
        reportTurnFailed: () => {},
      } as never,
      { requestId: "request-ithaca", turnId: "ithaca", sessionId: "s1" } as never,
      error,
    );
    return frames[0] as Extract<ServerMessage, { type: "error" }>;
  }

  test("each reason has its own code and class", () => {
    for (const reason of REASONS)
      expect(
        reported(new WorkerPrivateStateError(reason, `${reason}: Ogygia`)),
        `TURN_ERROR_${reason}`,
      ).toMatchObject({
        code: reason.toUpperCase(),
        message: `${reason}: Ogygia`,
        requestId: "request-ithaca",
        failure: { errorClass: reason },
      });
  });

  for (const [name, refused] of [
    [
      "a private-state refusal",
      new WorkerPrivateStateError("private_state_unverified", "private_state_unverified: Ogygia"),
    ],
    ["an ordinary failure", new Error("Poseidon holds the harbour")],
  ] as const)
    test(`${name} inside journal begin keeps its identity through the journal's storage error`, async () => {
      const { root, brain } = brainRoot(),
        dbPath = join(root, "ui.db"),
        native = createNativeJournalFixture(brain, root),
        db = createTestUiDb(dbPath);
      // Teardown needs the manager again.
      let refusing = true;
      const journal = createTurnJournal(db, {
        nativeManager: new Proxy(native.manager, {
          get(target, key) {
            const value = Reflect.get(target, key) as unknown;
            return refusing && typeof value === "function"
              ? async () => {
                  throw refused;
                }
              : value;
          },
        }),
        brainPath: brain,
        dbPath,
        objectsRoot: join(root, "objects"),
      });
      cleanups.push(async () => {
        await journal.close();
        await native.close();
        db.close();
      });
      const failure = await journal
        .begin(
          "ithaca",
          {
            sessionId: null,
            actor: "interactive",
            model: null,
            profile: "governed",
            policyHash: null,
            workspaceReadOnly: true,
          },
          () => {},
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      refusing = false;
      expect(failure, "JOURNAL_BEGIN_WRAPS_IT").toBeInstanceOf(JournalStorageUnavailable);
      expect(reported(failure).code, "THE_CLIENT_SEES_THE_CAUSE").toBe(
        refused instanceof WorkerPrivateStateError
          ? "PRIVATE_STATE_UNVERIFIED"
          : "JOURNAL_UNAVAILABLE",
      );
    });
});

describe("chat, retry and handoff with file references", () => {
  const missing = [{ kind: "file" as const, path: "inbox/files/missing/voyage.gpx" }];
  function harness() {
    resetForTests();
    closeDb();
    useTestDb();
    cleanups.push(() => {
      resetForTests();
      closeDb();
    });
    const frames: ServerMessage[] = [],
      ws = { send: (raw: string) => void frames.push(JSON.parse(raw)) };
    let calls = 0;
    const failure = { errorClass: "server_error", status: 500, message: "Provider failed" };
    setBackendsForTests([
      makeFakeBackend({
        id: "claude",
        getHistory: async () => [],
        async startTurn({ bridge }) {
          calls++;
          bridge.emit({ type: "session_info", sessionId: "s1", isNew: calls === 1 });
          bridge.emit({
            type: "result",
            sessionId: "s1",
            numTurns: 1,
            durationMs: 1,
            isError: true,
            outcome: "error",
            failure,
          });
        },
      }),
    ]);
    addClient(ws as never);
    const host = testHost(),
      { brain } = brainRoot();
    let refusal: { reason: WorkerPrivateStateReason; detail: string } | undefined;
    const asked = { count: 0 };
    Object.assign(host, {
      brainPath: brain,
      admissionRefusal: async () => (asked.count++, refusal),
    });
    return {
      host,
      frames,
      asked,
      calls: () => calls,
      refuse: (reason?: WorkerPrivateStateReason) =>
        (refusal = reason && { reason, detail: "Ogygia" }),
      send: (message: Parameters<typeof dispatch>[2]) =>
        dispatch(host, ws as never, message, {
          principal: testPrincipal(),
          authorization: testAuthorization(),
        }),
      settled: () =>
        until(() => !isTurnActive() && host.coordinator.startingSessions === 0, "turn to settle"),
    };
  }

  for (const reason of REASONS) {
    const report = {
      code: reason.toUpperCase(),
      message: `${reason}: Ogygia`,
      failure: { errorClass: reason, message: `${reason}: Ogygia` },
    };
    test(`a chat reports ${reason} before its missing attachments`, async () => {
      const h = harness();
      const message = {
        type: "chat_message" as const,
        text: "Plot the voyage",
        requestId: "request-ithaca",
        sessionId: "s1",
      };
      h.refuse(reason);
      for (const references of [
        { files: missing },
        { attachmentRefs: [{ kind: "attachment" as const, fileId: "f".repeat(32) }] },
      ]) {
        await h.send({ ...message, ...references });
        expect(h.frames.pop(), "CHAT_REPORTS_THE_REFUSAL").toEqual({
          type: "error",
          ...report,
          requestId: "request-ithaca",
          sessionId: "s1",
        } as never);
      }
      h.refuse();
      await h.send({ ...message, files: missing });
      expect(h.frames.pop(), "AN_ORDINARY_ATTACHMENT_FAILURE_IS_UNCHANGED").toMatchObject({
        type: "error",
        code: "ATTACHMENT_REJECTED",
      });
      expect(h.calls()).toBe(0);
    });

    test(`a retry reports ${reason} before its missing files, and stays available`, async () => {
      const h = harness();
      await h.send({ type: "chat_message", text: "Plot the voyage" });
      await h.settled();
      expect(h.asked.count, "A_MESSAGE_WITHOUT_FILES_ASKS_NOTHING").toBe(0);
      const failed = h.frames.findLast((frame) => frame.type === "result");
      const failedTurnId = (failed as { retryOfTurnId?: string }).retryOfTurnId!;
      expect(failedTurnId).toBeString();
      const real = h.host.catalog.peekRetry!.bind(h.host.catalog);
      const peek = spyOn(h.host.catalog, "peekRetry" as never) as unknown as {
        mockImplementation(f: (id: string) => unknown): void;
        mockRestore(): void;
      };
      peek.mockImplementation((id) => {
        const original = real(id)!;
        return { ...original, request: { ...original.request, files: missing } };
      });
      const retry = (requestId: string) =>
        h.send({ type: "retry_turn", sessionId: "s1", failedTurnId, requestId });
      h.refuse(reason);
      await retry("retry-refused");
      const receipt = { type: "retry_receipt", sessionId: "s1", state: "refused" };
      expect(h.frames.at(-1), "RETRY_REPORTS_THE_REFUSAL").toEqual({
        ...receipt,
        requestId: "retry-refused",
        ...report,
      } as never);
      h.refuse();
      await retry("retry-missing");
      expect(h.frames.at(-1), "AN_ORDINARY_FILE_FAILURE_IS_UNCHANGED").toEqual({
        ...receipt,
        requestId: "retry-missing",
        message: "An original file is unavailable. Attach it again in a new message.",
      } as never);
      peek.mockRestore();
      await retry("retry-verified");
      expect(
        h.frames.find((f) => f.type === "retry_receipt" && f.requestId === "retry-verified"),
        "THE_ORIGINAL_STAYS_RETRYABLE",
      ).toMatchObject({ state: "accepted" });
      await h.settled();
      expect(h.calls()).toBe(2);
    });
  }

  test("a handoff with references names the refusal under its own code", async () => {
    const h = harness();
    await h.send({ type: "chat_message", text: "Plot the voyage", providerId: "claude" });
    await h.settled();
    h.refuse("private_state_unverified");
    const handoff = {
      type: "chat_message" as const,
      text: "Odysseus sails home.",
      providerId: "claude",
      requestId: "handoff-send",
      source: "handoff" as const,
      handoff: {
        handoffId: "handoff-ithaca",
        sourceSessionId: "s1",
        references: ["notes/missing.md"],
      },
    };
    await h.send(handoff);
    expect(h.frames.at(-1), "HANDOFF_NAMES_THE_REFUSAL").toMatchObject({
      type: "error",
      code: "HANDOFF_REJECTED",
      requestId: "handoff-send",
      message: "private_state_unverified: Ogygia",
      failure: { errorClass: "private_state_unverified" },
    });
    h.refuse();
    await h.send(handoff);
    expect(h.frames.at(-1), "AN_ORDINARY_REFERENCE_FAILURE_IS_UNCHANGED").toMatchObject({
      code: "HANDOFF_REJECTED",
      message: expect.stringContaining("Not readable by claude: notes/missing.md"),
    });
  });
});

test("a refusal that appears after a verified boot reaches status and a chat with files, and clears with the next check", async () => {
  const root = mkdtempSync("/var/tmp/odysseus-refusal-app-"),
    brain = join(root, "brain"),
    dbPath = join(root, "ui.db");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  await createFixtureBrain(resolve(import.meta.dir, "../../.."), brain);
  let calls = 0;
  const backend = makeFakeBackend({
    id: "offline",
    startTurn: async ({ bridge }) => {
      calls++;
      bridge.emit({ type: "session_info", sessionId: "sess-ithaca", isNew: true });
      bridge.emit({
        type: "result",
        sessionId: "sess-ithaca",
        durationMs: 1,
        numTurns: 1,
        isError: false,
      });
    },
  });
  const app = await createFixtureApp({
    config: testServerConfig({ brain, db: dbPath }),
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  cleanups.push(() => app.close());
  const governed = async () =>
    ((await (await app.fetch(new Request("http://localhost/api/status"))).json()) as SystemStatus)
      .runtime?.workerHost?.governed;
  const principal = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, { authMethod: "password", label: "Odysseus", ttlSeconds: 60 }),
    ),
    frames: ServerMessage[] = [],
    ws = { send: (text: string) => void frames.push(JSON.parse(text)) };
  app.wsHost.clients.add(ws as never, principal.id);
  const chat = async (files: boolean) => {
    frames.length = 0;
    await dispatch(
      app.wsHost,
      ws as never,
      {
        type: "chat_message",
        text: "Inspect Ithaca",
        requestId: "request-ithaca",
        ...(files
          ? { files: [{ kind: "file" as const, path: "inbox/files/missing/voyage.gpx" }] }
          : {}),
      },
      { principal, authorization: testAuthorization(principal.id) },
    );
    await until(
      () => frames.some((frame) => frame.type === "error" || frame.type === "result"),
      "the message to be answered",
    );
    return frames.find((frame) => frame.type === "error");
  };
  const refused = async (reason: string) => {
    expect(await chat(true), "CHAT_WITH_FILES_REPORTS_THE_REFUSAL").toMatchObject({
      code: reason.toUpperCase(),
      requestId: "request-ithaca",
    });
    const status = await governed();
    expect(status, "STATUS_REPORTS_THE_LATER_REFUSAL").toMatchObject({
      available: false,
      reason,
      egress: { active: false },
    });
    expect(
      [status?.profile, (status as { configurationView?: string }).configurationView],
      "STATUS_OFFERS_NO_FALLBACK",
    ).toEqual([undefined, undefined]);
    expect(await chat(false), "ADMISSION_REPORTS_THE_SAME").toMatchObject({
      code: reason.toUpperCase(),
    });
    expect(calls, "NO_REFUSED_TURN_STARTS").toBe(0);
  };
  expect((await governed()) as { reason?: string }, "BOOT_VERIFIED").not.toMatchObject({
    reason: "database_in_brain",
  });

  const alias = join(brain, "odysseus-alias.md");
  linkSync(dbPath, alias);
  await refused("database_in_brain");
  rmSync(alias);
  const check = spyOn(operationalState, "operationalStateRefusal").mockReturnValue({
    available: false,
    reason: "private_state_unverified",
    detail: "OperationalStateAliasVerificationUnavailable: Ogygia",
  });
  try {
    await refused("private_state_unverified");
  } finally {
    check.mockRestore();
  }
  expect(await chat(true), "A_VERIFIED_HOST_READS_THE_FILES_AGAIN").toMatchObject({
    code: "ATTACHMENT_REJECTED",
  });
  expect((await governed()) as { reason?: string }, "STATUS_CLEARS").not.toMatchObject({
    reason: "private_state_unverified",
  });
  writeFileSync(join(brain, "ithaca.md"), "# Ithaca\n");
  expect(await chat(false), "THE_NEXT_TURN_IS_ADMITTED").toBeUndefined();
  expect(calls).toBe(1);
}, 90_000);
