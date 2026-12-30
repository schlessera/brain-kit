/**
 * The chat's schedule tools through the real app (#916): a hosted turn creates
 * and cancels a task through each backend's own registration, the owner's
 * client answers the cards over the WebSocket, and the real `brain schedule`
 * CLI reads the same store over HTTP. Dispatch stays off: nothing runs.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { afterAll, beforeAll, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";

import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createPrincipal, type Principal } from "../src/db/principals.js";
import * as schedules from "../src/schedules/service.js";
import type { WSContext } from "../src/ws/clients.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend.js";
import { PROMPT, SCOPE } from "./helpers/schedule-fixture.js";
import { SCHEDULE_TOOL_CALLERS, type ScheduleToolAnswer } from "./helpers/schedule-tool-callers.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { createTestApp, type TestApp } from "./helpers/test-app.js";

const SECRET = "schedule-tools-fixture-cookie-secret-0123";
const CLI = join(import.meta.dir, "../../core/src/cli/brain.ts");
type BackendId = "claude" | "pi";
type Script = (request: StartTurnRequest) => Promise<ScheduleToolAnswer[]>;

const apps: Partial<Record<BackendId, Awaited<ReturnType<typeof boot>>>> = {};
beforeAll(async () => {
  for (const id of ["claude", "pi"] as const) apps[id] = await boot(id);
});
afterAll(async () => {
  // Newest first: each app restores the environment the one before it set.
  for (const id of ["pi", "claude"] as const) await apps[id]?.close();
});

async function boot(backendId: BackendId) {
  let script: Script | undefined;
  let settled: PromiseWithResolvers<ScheduleToolAnswer[]> | undefined;
  const requests: StartTurnRequest[] = [];
  const backend = makeFakeBackend({
    id: backendId,
    startTurn: async (request) => {
      requests.push(request);
      const sessionId = `ithaca-${requests.length}`;
      request.bridge.emit({ type: "session_info", sessionId, isNew: true });
      try {
        settled!.resolve(await script!(request));
      } catch (error) {
        settled!.reject(error);
      } finally {
        request.bridge.emit(resultFrame(sessionId));
      }
    },
  });
  const fixture: TestApp = await createTestApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: Bun.password.hashSync("odysseus-fixture"),
      COOKIE_SECRET: SECRET,
      BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS: "https://inference.example",
    },
    appOptions: { registry: createStaticBackendRegistry([backend], backend.id) },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => fixture.app.fetch(request),
  });
  const owner: Principal = seedServingDb(fixture.app.db, (seeding) =>
    createPrincipal(seeding, { authMethod: "password", label: "Penelope", ttlSeconds: 3600 }),
  );
  const cookie = decodeURIComponent(
    (await generateSignedCookie("brain_ui_session", owner.id, SECRET))
      .split(";")[0]!
      .split("=")
      .slice(1)
      .join("="),
  );
  const credential = join(fixture.brainPath, "..", `schedule-tools-${backendId}.json`);
  await writeFile(credential, JSON.stringify({ server: server.url.origin, cookie }), {
    mode: 0o600,
  });
  const cards: Record<string, any>[] = [];
  const handlers = createWsHandlers(fixture.app.wsHost, owner);
  const send = (message: unknown) =>
    handlers.onMessage({ data: JSON.stringify(message) } as MessageEvent, ws);
  const ws = {
    readyState: 1,
    close() {},
    send(text: string) {
      const frame = JSON.parse(text) as Record<string, any>;
      if (frame.type !== "tool_approval_request") return;
      cards.push(frame);
      queueMicrotask(() =>
        send({ type: "tool_approval", toolUseId: frame.toolUseId, turnId: frame.turnId }),
      );
    },
  } as unknown as WSContext;
  await handlers.onOpen(undefined as never, ws);
  send({ type: "client_hello", protocolRev: 5, capabilities: {} });
  return {
    fixture,
    owner,
    cards,
    requests,
    /** Run one hosted turn whose model calls the tools the script names. */
    async turn(run: Script): Promise<ScheduleToolAnswer[]> {
      script = run;
      settled = Promise.withResolvers();
      send({
        type: "chat_message",
        text: "Schedule the weekday Ithaca check",
        client: { formFactor: "desktop", timeZone: "Europe/Athens" },
      });
      const answers = await Promise.race([
        settled.promise,
        Bun.sleep(watchdogMs(20_000)).then(() => {
          throw new Error("the hosted turn did not finish");
        }),
      ]);
      while (fixture.app.isTurnActive()) await Bun.sleep(5);
      return answers;
    },
    async cli(...args: string[]) {
      const child = Bun.spawn(
        [
          process.execPath,
          CLI,
          "schedule",
          ...args,
          "--server",
          server.url.origin,
          "--json",
          "--credential-file",
          credential,
        ],
        {
          cwd: fixture.brainPath,
          env: { PATH: process.env.PATH, BRAIN_ROOT: fixture.brainPath },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exit, stderr).toBe(0);
      return JSON.parse(stdout);
    },
    async close() {
      server.stop(true);
      rmSync(credential, { force: true });
      await fixture.teardown();
    },
  };
}

test.each(["claude", "pi"] as const)(
  "%s: a task made in a chat is the CLI's task, and a cancelled one leaves due",
  async (backendId) => {
    const app = apps[backendId]!;
    const call = SCHEDULE_TOOL_CALLERS[backendId];
    // Every minute, so the task is due as soon as the next minute starts.
    const definition = { prompt: PROMPT, when: { kind: "cron", cron: "* * * * *" }, scope: SCOPE };
    const [made] = await app.turn(async ({ bridge }) => [
      await call(bridge, "schedule_task", { key: "ithaca-chat-01", definition }),
    ]);
    expect(app.requests[0]!.configuredCapabilities, "APP_CONFIGURES_SCHEDULES").toEqual([
      "schedules",
    ]);
    expect(made!.body, "CHAT_CREATES_THROUGH_THE_APP").toMatchObject({
      ok: true,
      created: true,
      task: {
        creatorPrincipalId: app.owner.id,
        zoneSource: "client",
        executionAvailable: false,
        blockedReason: "dispatch_disabled",
        definition: { when: { timeZone: "Europe/Athens" } },
      },
    });
    expect(app.cards.map((card) => card.input.prompt)).toEqual([PROMPT]);
    const task = made!.body.task;
    const file = join(
      app.fixture.brainPath,
      "context/scheduled-tasks/definitions",
      `${task.id}.md`,
    );
    expect(existsSync(file), "DEFINITION_FILE_PUBLISHED").toBe(true);
    const listed = await app.cli("list");
    expect(listed.tasks, "CLI_LISTS_THE_CHAT_TASK").toEqual([
      { ...task, nextDueAt: expect.any(String) },
    ]);

    // The host's clock passes the next minute only while `due` is read, so the test does not wait for it.
    const dueTwoMinutesOn = async () => {
      setSystemTime(new Date(Date.now() + 120_000));
      try {
        return await app.cli("due");
      } finally {
        setSystemTime();
      }
    };
    const due = await dueTwoMinutesOn();
    expect(
      due.due.map((candidate: { taskId: string }) => candidate.taskId),
      "CONTROL_TASK_IS_DUE",
    ).toEqual([task.id]);

    const [cancelled] = await app.turn(async ({ bridge }) => [
      await call(bridge, "cancel_scheduled_task", { id: task.id, key: "ithaca-cancel-01" }),
    ]);
    expect(cancelled!.body).toMatchObject({
      ok: true,
      changed: true,
      task: { state: "cancelled" },
    });
    expect((await dueTwoMinutesOn()).due, "CANCELLED_TASK_IS_NOT_DUE").toEqual([]);
    expect((await app.cli("list", "--id", task.id)).tasks[0].state).toBe("cancelled");
    expect(existsSync(file), "DEFINITION_FILE_RETIRED").toBe(false);
    // Two chat turns only: nothing the schedule named was dispatched.
    expect(app.requests, "NOTHING_DISPATCHED").toHaveLength(2);
  },
);

test("closing the app closes its schedule service while the database is still open (#2479)", async () => {
  const create = schedules.createScheduleService;
  const closes: string[] = [];
  let service: ReturnType<typeof create> | undefined;
  const spy = spyOn(schedules, "createScheduleService").mockImplementation((db, ...rest) => {
    const real = create(db, ...rest);
    return (service = {
      ...real,
      close: async () => {
        db.query("SELECT 1").get();
        closes.push("database open");
        await real.close();
      },
    });
  });
  try {
    const fixture = await createTestApp({});
    await fixture.teardown();
  } finally {
    spy.mockRestore();
  }
  expect(closes, "APP_CLOSES_ITS_SCHEDULE_SERVICE").toEqual(["database open"]);
  await expect(service!.reconcile()).rejects.toThrow("Schedule storage is closed.");
});
