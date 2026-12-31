/**
 * The chat's schedule tools on the host (#916), through each backend's own
 * registration and the real bridge, host, approval handler, principals and
 * schedule store. The creator comes from the authenticated turn and the
 * approver from the answered card: nothing a model sends, and no answer a
 * person did not give, creates or cancels a task.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";

import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createPrincipal, resolvePrincipal, revokePrincipal } from "../src/db/principals.js";
import type { Principal } from "../src/db/principals.js";
import { ScheduleError } from "../src/schedules/errors.js";
import type { ScheduleServiceOptions } from "../src/schedules/service.js";
import { createScheduleTools } from "../src/schedules/tools.js";
import { makeBridge } from "../src/ws/bridge.js";
import type { WSContext } from "../src/ws/clients.js";
import { handleClientMessage } from "../src/ws/dispatch.js";
import { WsHost } from "../src/ws/host.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import type { RunningTurn } from "../src/ws/turns.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import {
  atDefinition,
  cronDefinition,
  PROMPT,
  scheduleFixture,
  SCOPE,
  type ScheduleFixture,
} from "./helpers/schedule-fixture.js";
import { SCHEDULE_TOOL_CALLERS } from "./helpers/schedule-tool-callers.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Card = Record<string, any>;
type Answer = (card: Card, turn: RunningTurn) => Record<string, unknown> | null;
const approve: Answer = (card) => ({ type: "tool_approval", toolUseId: card.toolUseId });
const deny: Answer = (card) => ({
  type: "tool_denial",
  toolUseId: card.toolUseId,
  message: "Not this voyage.",
});

async function fixture(
  options: {
    backendId?: "claude" | "pi";
    /** How the operator's client replies to each card; null leaves it waiting. */
    answer?: Answer;
    answerAs?: (f: ScheduleFixture) => Principal;
    creator?: (f: ScheduleFixture) => Principal;
    voice?: boolean;
    clientTimeZone?: string;
    service?: Partial<ScheduleServiceOptions>;
    store?: ScheduleFixture;
  } = {},
) {
  const backendId = options.backendId ?? "claude";
  const store = options.store ?? scheduleFixture();
  if (!options.store) cleanups.push(() => store.close());
  const service = store.service(options.service);
  await service.ready;
  const creator = options.creator?.(store) ?? store.owner;
  const answering = options.answerAs?.(store) ?? creator;
  const host = new WsHost({
    brainPath: store.root,
    registry: createStaticBackendRegistry([makeFakeBackend({ id: backendId })], backendId),
    catalog: createSessionCatalog(() => store.db),
    isPrincipalAuthorized: () => true,
  });
  host.scheduleTools = createScheduleTools(store.db, service);
  const cards: Card[] = [];
  const replies: Promise<void>[] = [];
  const authorization = (principal: Principal) =>
    host.coordinator.openAuthorization({
      principalId: principal.id,
      valid: true,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
  const live = authorization(creator);
  const turn = {
    turnId: "ithaca-turn",
    principalId: creator.id,
    authorization: live,
    startedAt: 1,
    abortController: new AbortController(),
    queue: [],
    pendingCancellationPrincipalIds: [],
    ...(options.voice ? { work: { posture: "voice" } } : {}),
  } as unknown as RunningTurn;
  const answerer = authorization(answering);
  const ws: WSContext = {
    send(text: string) {
      const frame = JSON.parse(text) as Card;
      if (frame.type !== "tool_approval_request") return;
      cards.push(frame);
      const reply = (options.answer ?? approve)(frame, turn);
      if (reply)
        replies.push(
          Promise.resolve().then(() =>
            handleClientMessage(
              host,
              ws,
              { turnId: turn.turnId, ...reply } as never,
              {
                principal: answering,
                authorization: answerer,
              } as never,
            ),
          ),
        );
    },
  } as WSContext;
  host.clients.add(ws, answering.id);
  const bridge = (await makeBridge(host, turn, {
    promptText: "Odysseus plans the week",
    backendId,
    bridgeToolPrefix: backendId === "claude" ? "mcp__brain-ui__" : "",
    clientTimeZone: options.clientTimeZone,
  })) as BackendBridge;
  cleanups.push(() => {
    live.release();
    answerer.release();
    host.close();
  });
  return {
    store,
    service,
    bridge,
    turn,
    host,
    cards,
    creator,
    answering,
    call: (name: string, input: unknown) => SCHEDULE_TOOL_CALLERS[backendId](bridge, name, input),
    count: (table: string) =>
      (store.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
    files: () => {
      const dir = join(store.root, "context/scheduled-tasks/definitions");
      return existsSync(dir) ? readdirSync(dir) : [];
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const create = (key: string, definition: unknown = cronDefinition()) => ({ key, definition });
/** Nothing was granted or stored: no approval, no task, no definition file. */
function nothingStored(f: Fixture, why: string) {
  expect(
    [f.count("schedule_approvals"), f.count("schedule_tasks"), f.files()],
    `NOTHING_STORED ${why}`,
  ).toEqual([0, 0, []]);
}

describe.each(["claude", "pi"] as const)("schedule tools through %s", (backendId) => {
  test("the card shows the whole task, and the operator's answer is the stored approval", async () => {
    const f = await fixture({ backendId });
    const made = await f.call("schedule_task", create("ithaca-01"));
    expect(made.body, "TOOL_CREATES_THE_TASK").toMatchObject({
      ok: true,
      created: true,
      task: {
        creatorPrincipalId: f.store.owner.id,
        state: "active",
        zoneSource: "explicit",
        executionAvailable: false,
        blockedReason: "dispatch_disabled",
        nextDueAt: "2026-07-13T04:00:00.000Z",
      },
    });
    expect(made.isError).toBe(false);
    expect(f.cards).toHaveLength(1);
    const [card] = f.cards;
    expect(card).toMatchObject({
      kind: "command",
      toolName: backendId === "claude" ? "mcp__brain-ui__schedule_task" : "schedule_task",
      input: {
        prompt: PROMPT,
        when: { kind: "cron", cron: "0 7 * * 1-5", timeZone: "Europe/Athens", endAt: null },
        zoneSource: "explicit",
        scope: SCOPE,
        limits: { attemptTimeoutMs: 600_000, maxOperations: 3 },
        notifyOnSuccess: false,
        executionPolicy: { inferenceOrigins: ["https://inference.example"] },
      },
    });
    // The generic card shows one of these keys instead of the whole input when it finds one.
    for (const key of ["command", "cmd", "file_path", "notebook_path", "path", "url", "target"])
      expect(card!.input, "CARD_SHOWS_EVERY_FIELD").not.toHaveProperty(key);
    const approval = f.store.db
      .query("SELECT approver_principal_id, channel, fingerprint FROM schedule_approvals")
      .get();
    expect(approval, "APPROVAL_IS_THE_ANSWERED_CARD").toEqual({
      approver_principal_id: f.answering.id,
      channel: "card",
      fingerprint: card!.input.proposal.fingerprint,
    });
    // One store: the service every other consumer uses lists the same task.
    expect((await f.service.list(f.store.owner, {})).tasks).toEqual([made.body.task]);
    const listed = await f.call("list_scheduled_tasks", { limit: 5, state: "active" });
    expect(listed.body, "LIST_READS_THE_SAME_STORE").toEqual({
      ok: true,
      tasks: [made.body.task],
      nextCursor: null,
    });
    expect(f.cards, "LIST_ASKS_NOTHING").toHaveLength(1);
  });

  test("a retry returns the same task without a second card, and a cancel retry cancels nothing else", async () => {
    const f = await fixture({ backendId });
    const first = await f.call("schedule_task", create("ithaca-01"));
    const other = await f.call("schedule_task", create("ithaca-02"));
    const again = await f.call("schedule_task", create("ithaca-01"));
    expect(again.body, "RETRY_IS_THE_SAME_TASK").toEqual({ ...first.body, created: false });
    expect([f.count("schedule_tasks"), f.cards.length], "RETRY_CREATES_NO_SECOND").toEqual([2, 2]);
    const changed = await f.call("schedule_task", create("ithaca-01", cronDefinition("0 8 * * *")));
    expect(changed.body.error.code, "KEY_NAMES_ONE_SCHEDULE").toBe("key_conflict");

    const id = first.body.task.id;
    const cancel = { id, key: "cancel-01" };
    const cancelled = await f.call("cancel_scheduled_task", cancel);
    expect(cancelled.body).toMatchObject({
      ok: true,
      changed: true,
      runningOccurrences: [],
      task: { id, state: "cancelled", nextDueAt: null },
    });
    const card = f.cards.at(-1)!;
    expect(card.input.task, "CANCEL_CARD_NAMES_THE_TASK").toMatchObject({ id, prompt: PROMPT });
    expect(card.description).toContain("already started is not stopped");
    const retried = await f.call("cancel_scheduled_task", cancel);
    expect(retried.body, "CANCEL_RETRY_CHANGES_NOTHING").toEqual({
      ...cancelled.body,
      changed: false,
    });
    expect(f.cards, "CANCEL_RETRY_ASKS_NOTHING").toHaveLength(3);
    // The key belongs to that cancellation: with another task it refuses and cancels nothing.
    const reused = await f.call("cancel_scheduled_task", {
      id: other.body.task.id,
      key: "cancel-01",
    });
    expect(reused.body.error.code).toBe("key_conflict");
    expect(
      (await f.service.list(f.store.owner, { state: "active" })).tasks.map((task) => task.id),
      "ONLY_THE_NAMED_TASK_IS_CANCELLED",
    ).toEqual([other.body.task.id]);
  });

  test("forged authority fields are refused before the host sees the call", async () => {
    const f = await fixture({ backendId });
    for (const forged of [
      { approvalId: "approval_0" },
      { actor: f.store.owner.id },
      { principalId: f.store.owner.id },
      { decision: "approve" },
      { channel: "card" },
      { executionPolicy: { backendId: "claude", profileId: null, inferenceOrigins: [] } },
      { clientTimeZone: "Europe/Athens" },
    ]) {
      const refused = await f.call("schedule_task", { ...create("ithaca-01"), ...forged });
      expect(refused.isError, `FORGED_FIELD_REFUSED ${Object.keys(forged)[0]}`).toBe(true);
      const nested = await f.call(
        "schedule_task",
        create("ithaca-01", { ...cronDefinition(), ...forged }),
      );
      expect(nested.isError, `FORGED_FIELD_REFUSED definition ${Object.keys(forged)[0]}`).toBe(
        true,
      );
    }
    expect(f.count("schedule_proposals"), "FORGED_CALL_STAYS_OUT").toBe(0);
    expect(f.cards).toEqual([]);
    nothingStored(f, "forged");
  });

  test("voice is refused all three and raises no card", async () => {
    const f = await fixture({ backendId, voice: true });
    for (const [name, input] of [
      ["schedule_task", create("ithaca-01")],
      ["list_scheduled_tasks", {}],
      ["cancel_scheduled_task", { id: "task_ithaca", key: "cancel-01" }],
    ] as const)
      expect(await f.call(name, input), `VOICE_REFUSED ${name}`).toMatchObject({
        isError: true,
        body: { error: { code: "unauthorized" } },
      });
    expect(f.cards).toEqual([]);
    expect(f.count("schedule_proposals")).toBe(0);
  });
});

describe("who approves", () => {
  test("a denied card stores no task, and the same key can be asked again", async () => {
    let answer: Answer = deny;
    const f = await fixture({ answer: (card, turn) => answer(card, turn) });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(refused.body.error).toMatchObject({
      code: "approval_required",
      message: expect.stringMatching(/proposal_[0-9a-f]{32}/),
    });
    nothingStored(f, "denied");
    answer = approve;
    expect((await f.call("schedule_task", create("ithaca-01"))).body.created).toBe(true);
  });

  test("another of the owner's logins approves in its own name", async () => {
    const f = await fixture({
      answerAs: (store) =>
        createPrincipal(store.db, {
          authMethod: "password",
          label: "Penelope's second device",
          ttlSeconds: 3600 * 24 * 365,
        }),
    });
    const made = await f.call("schedule_task", create("ithaca-01"));
    expect(made.body.task.creatorPrincipalId, "CREATOR_IS_THE_TURN").toBe(f.creator.id);
    expect(f.answering.id).not.toBe(f.creator.id);
    expect(
      f.store.db.query("SELECT approver_principal_id AS id FROM schedule_approvals").get(),
      "APPROVER_IS_WHO_ANSWERED",
    ).toEqual({ id: f.answering.id });
  });

  test("an approval records how it was given: the first one stands", async () => {
    const channels = (f: Fixture) =>
      f.store.db.query("SELECT channel FROM schedule_approvals ORDER BY approved_at").all();
    // Asked for in chat and declined there, then approved over HTTP: the retry adds no card and no claim.
    const f = await fixture({ answer: deny });
    await f.call("schedule_task", create("ithaca-01"));
    const { id, fingerprint } = f.cards[0]!.input.proposal;
    await f.service.approve(f.store.owner, id, { fingerprint, decision: "approve" });
    expect((await f.call("schedule_task", create("ithaca-01"))).body.created).toBe(true);
    expect(f.cards).toHaveLength(1);
    expect(channels(f), "HTTP_APPROVAL_STAYS_HTTP").toEqual([{ channel: "http" }]);
    // The request body cannot name a channel.
    await expect(
      f.service.approve(f.store.owner, id, { fingerprint, decision: "approve", channel: "card" }),
      "BODY_NAMES_NO_CHANNEL",
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  test("a delegated agent cannot approve its own request", async () => {
    const f = await fixture({ creator: (store) => store.agent });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(f.cards).toHaveLength(1);
    expect(refused.body.error.code, "AGENT_ANSWER_IS_NO_APPROVAL").toBe("unauthorized");
    nothingStored(f, "delegated answer");
  });

  test("an approval no person gave is refused", async () => {
    const f = await fixture();
    // A bridge that says allow without a card, as a remembered grant or a gate defect would.
    f.bridge.requestPermission = async () => ({ behavior: "allow" });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(refused.body.error, "UNANSWERED_ALLOW_IS_NO_APPROVAL").toMatchObject({
      code: "unauthorized",
      message: expect.stringContaining("operator's own answer"),
    });
    nothingStored(f, "unanswered allow");
  });

  test("an edited card is a different request", async () => {
    const f = await fixture({
      answer: (card) => ({
        ...approve(card, undefined as never),
        updatedInput: { ...card.input, prompt: "Read every note on Ithaca." },
      }),
    });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(refused.body.error.code, "EDITED_CARD_REFUSED").toBe("definition_conflict");
    nothingStored(f, "edited card");
  });

  test("a turn cancelled as the answer arrives stores nothing", async () => {
    const f = await fixture({
      answer: (card, turn) => {
        // The answer settles the card, and the turn is over before the tool can use it.
        const settle = f.host.coordinator.settleApproval.bind(f.host.coordinator);
        f.host.coordinator.settleApproval = (...args) => {
          const settled = settle(...args);
          turn.cancelled = true;
          return settled;
        };
        return approve(card, turn);
      },
    });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(refused.body.error, "ENDED_TURN_USES_NO_APPROVAL").toMatchObject({
      code: "unauthorized",
      message: expect.stringContaining("turn ended"),
    });
    nothingStored(f, "ended turn");
  });

  test("the approval, its approver and its creator are read back after a restart", async () => {
    const f = await fixture();
    const made = await f.call("schedule_task", create("ithaca-01"));
    const reopened = await fixture({ store: f.store });
    const again = await reopened.call("schedule_task", create("ithaca-01"));
    expect(again.body, "PROVENANCE_SURVIVES_REOPEN").toEqual({ ...made.body, created: false });
    expect(reopened.cards, "NO_NEW_CARD_AFTER_REOPEN").toEqual([]);
    expect(
      reopened.store.db
        .query(
          `SELECT t.creator_principal_id AS creator, a.approver_principal_id AS approver
           FROM schedule_tasks t JOIN schedule_approvals a ON a.id = t.approval_id`,
        )
        .get(),
    ).toEqual({ creator: f.creator.id, approver: f.answering.id });
  });
});

describe("what the host refuses", () => {
  test.each([
    ["a past time", atDefinition("2026-07-11T06:00:00Z")],
    ["a time without an offset", atDefinition("2026-07-13T06:00:00")],
    ["an invalid cron", cronDefinition("61 7 * * *")],
    [
      "an invalid zone",
      { ...cronDefinition(), when: { kind: "cron", cron: "0 7 * * *", timeZone: "Aegean/Ithaca" } },
    ],
    [
      "a path outside the brain",
      {
        ...cronDefinition(),
        scope: {
          ...SCOPE,
          tools: [{ name: "brain_read", inputs: { path: "../troy.md" } }],
          targets: ["../troy.md"],
        },
      },
    ],
    [
      "a tool that is not supported",
      {
        ...cronDefinition(),
        scope: { ...SCOPE, tools: [{ name: "brain_update", inputs: { path: "notes/ithaca.md" } }] },
      },
    ],
  ])("%s is refused before a card, and nothing is written", async (_label, definition) => {
    const f = await fixture();
    const refused = await f.call("schedule_task", create("ithaca-01", definition));
    expect(refused.body.error.code, "INVALID_REQUEST_REFUSED").toBe("invalid_request");
    expect(f.cards, "INVALID_REQUEST_ASKS_NOTHING").toEqual([]);
    expect(f.count("schedule_proposals")).toBe(0);
    nothingStored(f, "invalid");
  });

  test("a host with no execution policy is an unsupported capability", async () => {
    const f = await fixture({ service: { executionPolicy: () => null } });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(refused.body.error.code, "MISSING_CAPABILITY_REFUSED").toBe("unsupported_capability");
    expect(f.cards).toEqual([]);
    nothingStored(f, "no policy");
  });

  test("a policy changed while the card waited stores nothing", async () => {
    let origin = "https://inference.example";
    const f = await fixture({
      service: {
        executionPolicy: () => ({
          backendId: "fixture",
          profileId: null,
          inferenceOrigins: [origin],
        }),
      },
      answer: (card, turn) => {
        origin = "https://other.example";
        return approve(card, turn);
      },
    });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(refused.isError, "CHANGED_POLICY_REFUSED").toBe(true);
    nothingStored(f, "changed policy");
  });

  test("a creator revoked while the card waited stores no task", async () => {
    const f = await fixture({
      answerAs: (store) =>
        createPrincipal(store.db, {
          authMethod: "password",
          label: "Penelope's second device",
          ttlSeconds: 3600 * 24 * 365,
        }),
      answer: (card, turn) => {
        revokePrincipal(f.store.db, f.creator.id, f.store.clock.now);
        return approve(card, turn);
      },
    });
    const refused = await f.call("schedule_task", create("ithaca-01"));
    expect(resolvePrincipal(f.store.db, f.creator.id)!.revokedAt).not.toBeNull();
    expect(refused.body.error.code, "REVOKED_CREATOR_REFUSED").toBe("unauthorized");
    expect([f.count("schedule_tasks"), f.files()]).toEqual([0, []]);
  });

  test("another creator's task is not found by a delegated agent, and is not cancelled", async () => {
    const f = await fixture();
    const made = await f.call("schedule_task", create("ithaca-01"));
    const agent = await fixture({ store: f.store, creator: (store) => store.agent });
    expect((await agent.call("list_scheduled_tasks", {})).body.tasks).toEqual([]);
    const refused = await agent.call("cancel_scheduled_task", {
      id: made.body.task.id,
      key: "cancel-01",
    });
    expect(refused.body.error.code, "FOREIGN_TASK_NOT_FOUND").toBe("not_found");
    expect(agent.cards).toEqual([]);
    expect((await f.service.list(f.store.owner, {})).tasks[0]!.state).toBe("active");
  });

  test("a declined cancellation leaves the task as it was", async () => {
    let answer: Answer = approve;
    const f = await fixture({ answer: (card, turn) => answer(card, turn) });
    const made = await f.call("schedule_task", create("ithaca-01"));
    answer = deny;
    const refused = await f.call("cancel_scheduled_task", {
      id: made.body.task.id,
      key: "cancel-01",
    });
    expect(refused.body.error.code, "DECLINED_CANCEL_REFUSED").toBe("approval_required");
    expect((await f.service.list(f.store.owner, {})).tasks).toEqual([made.body.task]);
    // The declined key was not spent.
    answer = approve;
    const cancelled = await f.call("cancel_scheduled_task", {
      id: made.body.task.id,
      key: "cancel-01",
    });
    expect(cancelled.body.changed).toBe(true);
  });

  test("a store failure is a retryable refusal that names no internal detail", async () => {
    const f = await fixture();
    const broken = createScheduleTools(f.store.db, {
      ...f.service,
      list: async () => {
        throw new Error("SQLITE_IOERR at /srv/ithaca/ui.db");
      },
    });
    f.host.scheduleTools = broken;
    const bridge = (await makeBridge(f.host, f.turn, {
      promptText: "Odysseus plans the week",
      backendId: "claude",
      bridgeToolPrefix: "mcp__brain-ui__",
    })) as BackendBridge;
    const refused = await SCHEDULE_TOOL_CALLERS.claude(bridge, "list_scheduled_tasks", {});
    expect(refused).toEqual({
      isError: true,
      body: {
        ok: false,
        error: {
          code: "server_unavailable",
          message: "Schedule storage is unavailable; retry with the same key.",
        },
      },
    });
    expect(new ScheduleError("server_unavailable", "").status).toBe(503);
  });
});

describe("the time zone", () => {
  const zoneless = { ...cronDefinition(), when: { kind: "cron", cron: "0 7 * * *" } };
  test.each([
    ["the device's zone", "Europe/Athens", "client", "Europe/Athens", "from the device that asked"],
    ["UTC without one", undefined, "utc_fallback", "UTC", "no zone was given"],
    [
      "UTC when the device's is unreadable",
      "Aegean/Ithaca",
      "utc_fallback",
      "UTC",
      "no zone was given",
    ],
  ])("a zoneless request uses %s and says so", async (_label, reported, source, zone, wording) => {
    const f = await fixture({ clientTimeZone: reported });
    const made = await f.call("schedule_task", create("ithaca-01", zoneless));
    expect(made.body.task, "ZONE_SOURCE_DISCLOSED").toMatchObject({
      zoneSource: source,
      definition: { when: { timeZone: zone } },
    });
    expect(f.cards[0]!.description, "ZONE_SOURCE_ON_THE_CARD").toContain(wording);
  });

  // The device's zone is ambient: the model never sent it, so it cannot make a retry another request.
  const devices = ["Europe/Athens", "Asia/Tokyo", undefined, "Aegean/Ithaca"] as const;
  describe.each(["claude", "pi"] as const)("on a retry through %s", (backendId) => {
    test.each(
      devices.flatMap((first) =>
        devices
          .filter((then) => then !== first)
          .map((then) => [String(first), String(then), first, then] as const),
      ),
    )("a task asked for from %s is the same task from %s", async (_first, _then, first, then) => {
      const f = await fixture({ backendId, clientTimeZone: first });
      const made = await f.call("schedule_task", create("ithaca-01", zoneless));
      expect(made.body.created).toBe(true);
      const later = await fixture({ backendId, clientTimeZone: then, store: f.store });
      const again = await later.call("schedule_task", create("ithaca-01", zoneless));
      expect(again.body, "RETRY_KEEPS_ITS_FIRST_ZONE").toEqual({ ...made.body, created: false });
      expect([later.cards.length, later.count("schedule_tasks")]).toEqual([0, 1]);
      // What the model itself sends still binds the key.
      for (const [change, definition] of [
        ["cron", { ...zoneless, when: { kind: "cron", cron: "0 8 * * *" } }],
        ["zone", { ...zoneless, when: { ...zoneless.when, timeZone: "Europe/Athens" } }],
        ["prompt", { ...zoneless, prompt: "Count the oars." }],
      ] as const) {
        const changed = await later.call("schedule_task", create("ithaca-01", definition));
        expect(changed.body.error?.code, `CHANGED_INPUT_CONFLICTS ${change}`).toBe("key_conflict");
      }
    });

    test("an explicit request does not become a zoneless one", async () => {
      const f = await fixture({ backendId, clientTimeZone: "Europe/Athens" });
      const explicit = { ...zoneless, when: { ...zoneless.when, timeZone: "Europe/Athens" } };
      await f.call("schedule_task", create("ithaca-01", explicit));
      const changed = await f.call("schedule_task", create("ithaca-01", zoneless));
      expect(changed.body.error?.code, "DROPPED_ZONE_CONFLICTS").toBe("key_conflict");
    });

    test("a declined request asked again from another device shows its first zone", async () => {
      const f = await fixture({ backendId, clientTimeZone: "Europe/Athens", answer: deny });
      await f.call("schedule_task", create("ithaca-01", zoneless));
      const later = await fixture({ backendId, clientTimeZone: "Asia/Tokyo", store: f.store });
      const made = await later.call("schedule_task", create("ithaca-01", zoneless));
      expect(later.cards[0]?.input, "CARD_SHOWS_THE_STORED_ZONE").toEqual(f.cards[0]!.input);
      expect(made.body.task.definition.when.timeZone).toBe("Europe/Athens");
    });
  });

  test("two devices asking at once make one task", async () => {
    const f = await fixture({ clientTimeZone: "Europe/Athens" });
    const other = await fixture({ clientTimeZone: "Asia/Tokyo", store: f.store });
    const made = await Promise.all(
      [f, other].map((from) => from.call("schedule_task", create("ithaca-01", zoneless))),
    );
    expect(
      made.map(({ body }) => body.error?.code ?? "stored"),
      "CONCURRENT_DEVICES_AGREE",
    ).toEqual(["stored", "stored"]);
    expect(made[0]!.body.task).toEqual(made[1]!.body.task);
    expect(f.count("schedule_tasks")).toBe(1);
  });

  test("a client zone sent over HTTP is part of the request and still binds the key", async () => {
    const f = await fixture({ clientTimeZone: "Asia/Tokyo" });
    const send = (zone?: string) =>
      f.service.propose(f.store.owner, {
        ...create("ithaca-01", zoneless),
        ...(zone ? { clientTimeZone: zone } : {}),
      });
    const { proposal } = await send("Europe/Athens");
    expect((await send("Europe/Athens")).proposal.id).toBe(proposal.id);
    for (const zone of ["Asia/Tokyo", undefined])
      await expect(send(zone), `HTTP_ZONE_BINDS ${zone}`).rejects.toMatchObject({
        code: "key_conflict",
      });
  });

  test("a zone the user named wins over the device's", async () => {
    const f = await fixture({ clientTimeZone: "Europe/Rome" });
    const made = await f.call("schedule_task", create("ithaca-01"));
    expect(made.body.task).toMatchObject({
      zoneSource: "explicit",
      definition: { when: { timeZone: "Europe/Athens" } },
    });
  });
});
