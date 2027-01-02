/**
 * A turn's live frames and its cards belong to the turn's account (#4594), by
 * the rule retained history already follows (#3963): the turn's own principal,
 * and every login `dialogueAudience` puts in its account. Odysseus signs in on
 * the ship and again at Ithaca, one account on two devices. Penelope reaches
 * the host as a proxy user and Mentor as a delegated agent: each is its own
 * account. Every connection is a real `WsHost` connection
 * (`createWsHandlers`), so what a socket received is what production sends it.
 */
import { afterEach, expect, test } from "bun:test";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import type { ClientScopeDecision, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type {
  AgentBackend,
  BackendBridge,
  PermissionDecision,
  PermissionRequest,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createGovernancePolicyReader } from "../src/brain/governance-policy";
import type { GovernedTurns } from "../src/brain/governed-turn";
import { createTurnScope } from "../src/brain/turn-scope";
import type { TurnJournal } from "../src/brain/turn-journal";
import { CapabilityUnavailableError } from "../src/capabilities/resolver";
import { createUiDb } from "../src/db/client";
import { createPrincipal, resolveAmbientPrincipal, type Principal } from "../src/db/principals";
import { refuseFrame } from "../src/local/gate";
import type { LocalMode } from "../src/local/mode";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { hostBrain } from "./helpers/host-brain";

const SESSION = "ithaca-voyage";

/** A Gmail write card, the shape `GOOGLE_MAIL_APPROVAL_SCHEMA` reads (as in ws-tool-permissions.test.ts). */
const MAIL_CARD = {
  operation: "gmail.modify",
  effect: "reversible",
  tainted: false,
  entities: ["INBOX"],
  offers: { allow_always: true, allow_for_session: false },
  payload: { message_ids: ["abcdef123"], add_label_ids: [], remove_label_ids: ["INBOX"] },
};

/**
 * Admission as in local mode, where it decides what a failed worker check
 * means. The backend here starts no worker, so there is none to check.
 */
const localAdmission = (brain: string) =>
  ({
    checksWorkerHost: true,
    begin: async () => ({
      sandbox: {
        brain,
        profile: "governed",
        areas: [],
        restricted: true,
        scratchAliasesRemoved: [],
      },
      policy: createGovernancePolicyReader(brain).load(),
      managedStorage: false,
      end: async () => null,
    }),
    bindSession: async () => {},
    exposures: async () => [],
    unprovenHistory: async () => false,
    refresh: () => {},
  }) satisfies Partial<GovernedTurns> as unknown as GovernedTurns;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Frame = ServerMessage & Record<string, unknown>;

async function fixture(
  options: { followUp?: AgentBackend["followUp"]; local?: Pick<LocalMode, "codeRefusal"> } = {},
) {
  const db = createUiDb(":memory:");
  const ship = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus on the ship",
    ttlSeconds: 3600,
  });
  const home = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus at Ithaca",
    ttlSeconds: 3600,
  });
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: ship.id,
    ttlSeconds: 3600,
  });
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  const bridges: BackendBridge[] = [];
  /** Ends each started turn, in start order, as its backend would on its own. */
  const finishers: (() => void)[] = [];
  const backend: AgentBackend = {
    id: "fake",
    bridgeToolPrefix: "",
    capabilities: {
      resume: true,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: true,
      costReporting: false,
      concurrentSessions: true,
      followUp: options.followUp !== undefined,
    },
    ...(options.followUp ? { followUp: options.followUp } : {}),
    listProfiles: () => [{ id: "default", label: "Default" }],
    async startTurn({ bridge, signal }: StartTurnRequest) {
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true, providerId: "default" });
      bridges.push(bridge);
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        finishers.push(resolve);
      });
    },
    async listSessions() {
      return [];
    },
    async getHistory() {
      return [];
    },
  };
  // A turn scope over the same database, for the scope-decision prompt (#1670).
  let observer!: Parameters<TurnJournal["onObservation"]>[0];
  let periodic!: NonNullable<Parameters<TurnJournal["onObservation"]>[1]>;
  const journal = {
    onObservation(callback: typeof observer, lifecycle: typeof periodic) {
      observer = callback;
      periodic = lifecycle;
      return () => {};
    },
    observe: async () => {},
  } as unknown as TurnJournal;
  const scope = createTurnScope(db, {
    brainPath: "/",
    journal,
    now: () => 0,
    connected: () => true,
    changed: () => {},
    space: () => ({ total: 20 * 1024 ** 3, free: 10 * 1024 ** 3 }),
  });
  const host = new WsHost({
    isPrincipalAuthorized: () => true,
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    googleOwner: (principal) => principal.kind === "owner",
    scope,
    ...(options.local
      ? {
          refuseFrame: (type) => refuseFrame(options.local as LocalMode, type),
          governedTurns: localAdmission(hostBrain()),
        }
      : {}),
  });
  cleanups.push(() => db.close());
  cleanups.push(() => scope.close());
  cleanups.push(() => host.close());

  const device = async (principal: Principal) => {
    const frames: Frame[] = [];
    const ws: WSContext = { send: (data: string) => frames.push(JSON.parse(data) as Frame) };
    const handlers = createWsHandlers(host, principal);
    await handlers.onOpen(undefined as never, ws);
    const send = (frame: Record<string, unknown>) =>
      handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
    let probes = 0;
    /** Every frame this socket sent before now has been handled: a ping is answered after them. */
    const flush = async () => {
      const probeId = `probe-${++probes}`;
      send({ type: "ping", probeId });
      await until(
        () => frames.some((frame) => frame.type === "pong" && frame.probeId === probeId),
        `${principal.label}'s pong`,
      );
    };
    send({
      type: "client_hello",
      protocolRev: 5,
      capabilities: { toolResolution: true, followUpQueue: true },
    });
    await flush();
    return {
      principal,
      frames,
      send,
      flush,
      close: () => handlers.onClose({ code: 1000 } as CloseEvent, ws),
      of: <T extends ServerMessage["type"]>(type: T) =>
        frames.filter((frame) => frame.type === type) as (Frame & { type: T })[],
    };
  };
  /** One journal observation of `voyage`'s changed paths, as the journal reports it to the scope. */
  const observe = (changedPaths: number) => {
    periodic.before();
    observer("voyage", { changedPaths, observedBytes: 0, workspacePaths: 0, partial: false });
    periodic.after(true);
  };
  return { db, host, bridges, finishers, ship, home, mentor, penelope, device, observe };
}

type Device = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["device"]>>;

/** Odysseus starts a turn on the ship; it resolves once the turn's session is named. */
async function startVoyage(f: Awaited<ReturnType<typeof fixture>>, ship: Device) {
  ship.send({ type: "chat_message", text: "Set sail for Ithaca", requestId: "voyage-1" });
  await until(() => f.bridges.length === 1 && ship.of("session_info").length === 1, "the turn");
  const turnId = ship.of("session_info")[0]!.turnId as string;
  expect(turnId, "VOYAGE_TURN_ID").toBeString();
  return { bridge: f.bridges[0]!, turnId };
}

/**
 * The frames an outsider may receive: its own handshake, the host's own
 * connected status, its pongs, and the refusals an unknown card or question
 * gets (which echo only what the outsider itself sent). Anything else names
 * the turn.
 */
function foreignFrames(frames: readonly Frame[], turnId: string): Frame[] {
  return frames.filter((frame) => {
    const text = JSON.stringify(frame);
    if (frame.type === "server_hello" || frame.type === "pong") return false;
    if (frame.type === "status" && frame.sessionId === undefined && !text.includes(turnId))
      return false;
    if (
      frame.type === "tool_resolution" &&
      frame.outcome === "unknown" &&
      Object.keys(frame).every((key) => ["type", "toolUseId", "outcome", "turnId"].includes(key))
    )
      return false;
    if (
      frame.type === "ask_answer_receipt" &&
      frame.state === "closed" &&
      frame.reason === "not_recognized" &&
      frame.sessionId === undefined &&
      frame.turnId === undefined
    )
      return false;
    if (
      frame.type === "scope_decision_receipt" &&
      frame.state === "refused" &&
      frame.reason === "This decision does not match the turn and session."
    )
      return false;
    return true;
  });
}

test("another account receives no frame of a turn; another login of the turn's account receives every one", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  const { bridge, turnId } = await startVoyage(f, ship);
  bridge.emit({ type: "text_delta", text: "Rowing past Scylla" });
  bridge.emit({ type: "tool_use_start", toolUseId: "oar", toolName: "Read" });
  bridge.emit({
    type: "tool_result",
    toolUseId: "oar",
    output: "The map of Ithaca",
    isError: false,
  });
  bridge.emit({ type: "status", status: "tool_executing", detail: "Charting the strait" });
  bridge.emit({ type: "error", code: "BACKEND_ERROR", message: "The winds failed off Aeaea" });
  const decision = bridge.requestPermission({
    toolUseId: "sail",
    toolName: "Bash",
    input: { command: "hoist the sail" },
    kind: "tool",
  });
  await until(() => home.of("tool_approval_request").length === 1, "the card at Ithaca");
  home.send({ type: "tool_approval", toolUseId: "sail", turnId });
  expect((await decision).behavior, "VOYAGE_HOME_LOGIN_GRANTS").toBe("allow");
  // A follow-up from the second login queues behind the running turn (#1002).
  home.send({
    type: "chat_message",
    text: "And the suitors?",
    sessionId: SESSION,
    requestId: "voyage-2",
  });
  await until(() => ship.of("session_queue").length > 0, "the queued follow-up");
  for (const device of [ship, home, penelope, mentor]) await device.flush();

  for (const [label, device] of [
    ["SHIP", ship],
    ["HOME", home],
  ] as const) {
    const has = (match: (frame: Frame) => boolean) => device.frames.some(match);
    expect(
      has((x) => x.type === "session_info" && x.sessionId === SESSION),
      `${label}_SESSION_INFO`,
    ).toBe(true);
    expect(
      has((x) => x.type === "text_delta" && x.text === "Rowing past Scylla"),
      `${label}_STREAM`,
    ).toBe(true);
    expect(
      has((x) => x.type === "tool_use_start" && x.toolUseId === "oar"),
      `${label}_TOOL_START`,
    ).toBe(true);
    expect(
      has((x) => x.type === "tool_result" && x.toolUseId === "oar"),
      `${label}_TOOL_RESULT`,
    ).toBe(true);
    expect(
      has((x) => x.type === "status" && x.status === "tool_executing" && x.turnId === turnId),
      `${label}_STATUS`,
    ).toBe(true);
    expect(
      has((x) => x.type === "error" && x.sessionId === SESSION),
      `${label}_ERROR`,
    ).toBe(true);
    expect(
      has((x) => x.type === "tool_approval_request" && x.toolUseId === "sail"),
      `${label}_CARD`,
    ).toBe(true);
    expect(
      has((x) => x.type === "tool_resolution" && x.toolUseId === "sail" && x.outcome === "granted"),
      `${label}_RESOLUTION`,
    ).toBe(true);
    expect(
      has((x) => x.type === "status" && x.status === "queued" && x.sessionId === SESSION),
      `${label}_QUEUED`,
    ).toBe(true);
    expect(
      has((x) => x.type === "session_queue" && x.sessionId === SESSION),
      `${label}_FOLLOW_UP_QUEUE`,
    ).toBe(true);
  }
  for (const [label, device] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const)
    expect(foreignFrames(device.frames, turnId), `${label}_RECEIVES_NO_FRAME_OF_THE_TURN`).toEqual(
      [],
    );
});

const CARD_KINDS: PermissionRequest["kind"][] = ["tool", "command", "policy", "actor", "google"];

test("an answer from another account settles no card of any kind; the turn's other login settles each", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  const { bridge, turnId } = await startVoyage(f, ship);
  for (const kind of CARD_KINDS) {
    const toolUseId = `card-${kind}`;
    let decided: PermissionDecision | null = null;
    void bridge
      .requestPermission({
        toolUseId,
        toolName: kind === "google" ? "gmail_modify" : "Bash",
        input: kind === "google" ? MAIL_CARD : { command: `steer by ${kind}` },
        kind,
      })
      .then((decision) => {
        decided = decision;
      });
    await until(
      () => ship.of("tool_approval_request").some((x) => x.toolUseId === toolUseId),
      `the ${kind} card`,
    );
    penelope.send({ type: "tool_approval", toolUseId, turnId });
    mentor.send({ type: "tool_denial", toolUseId, turnId, message: "Turn back" });
    await penelope.flush();
    await mentor.flush();
    expect(
      f.host.coordinator.pendingApprovals.has(toolUseId),
      `FOREIGN_ANSWER_LEAVES_${kind}_PENDING`,
    ).toBe(true);
    expect(decided, `FOREIGN_ANSWER_SETTLES_NO_${kind}_CARD`).toBeNull();
    expect(
      penelope.of("tool_resolution").find((x) => x.toolUseId === toolUseId),
      `FOREIGN_APPROVAL_OF_${kind}_IS_TOLD_UNKNOWN`,
    ).toEqual({ type: "tool_resolution", toolUseId, outcome: "unknown", turnId });
    mentor.send({ type: "approval_resend", sessionId: SESSION, toolUseId });
    await mentor.flush();
    home.send({ type: "tool_approval", toolUseId, turnId });
    await until(() => decided !== null, `the ${kind} card settled from Ithaca`);
    expect((decided as PermissionDecision | null)?.behavior, `HOME_LOGIN_SETTLES_${kind}`).toBe(
      "allow",
    );
    // Once settled, a late reply from another account still learns nothing of its outcome.
    penelope.send({ type: "tool_denial", toolUseId, turnId, message: "Too late" });
    await penelope.flush();
    expect(
      penelope
        .of("tool_resolution")
        .filter((x) => x.toolUseId === toolUseId)
        .at(-1),
      `FOREIGN_LATE_REPLY_TO_${kind}_IS_TOLD_UNKNOWN`,
    ).toEqual({ type: "tool_resolution", toolUseId, outcome: "unknown", turnId });
  }

  // The four questions, their dismissal, a location fix and a mask.
  const asks: { kind: string; ask: Promise<unknown>; answer: Record<string, unknown> }[] = [
    {
      kind: "ask_user",
      ask: bridge.askUser!("helm", [
        {
          question: "Which way home?",
          header: "Course",
          multiSelect: false,
          options: [
            { label: "Sea", description: "By ship" },
            { label: "Land", description: "On foot" },
          ],
        },
      ]),
      answer: { type: "ask_user_response", answers: { "Which way home?": "Sea" } },
    },
    {
      kind: "ask_user_list",
      ask: bridge.askUserList!("crew", {
        prompt: "Rate the crew",
        allowSkip: true,
        notes: false,
        scale: [{ label: "Loyal" }, { label: "Wavering" }],
        items: [{ id: "eurylochus", label: "Eurylochus" }],
      }),
      answer: { type: "ask_user_list_response", answers: { eurylochus: "Loyal" } },
    },
    {
      kind: "ask_user_rank",
      ask: bridge.askUserRank!("perils", {
        prompt: "Rank the perils",
        items: [
          { id: "scylla", label: "Scylla" },
          { id: "charybdis", label: "Charybdis" },
        ],
      }),
      answer: { type: "ask_user_rank_response", order: ["scylla", "charybdis"], unchanged: true },
    },
    {
      kind: "ask_user_form",
      ask: bridge.askUserForm!("course", {
        prompt: "Choose a course",
        nodes: [
          {
            id: "course",
            kind: "single",
            prompt: "Which?",
            options: [{ label: "Sea" }, { label: "Land" }],
          },
        ],
      }),
      answer: { type: "ask_user_form_response", answers: { course: { value: "Sea" } } },
    },
  ];
  const requestIds = ["helm", "crew", "perils", "course"];
  const settled = new Set<string>();
  asks.forEach(
    ({ ask }, i) =>
      void ask.then(
        () => settled.add(requestIds[i]!),
        () => settled.add(requestIds[i]!),
      ),
  );
  await until(
    () => requestIds.every((id) => f.host.coordinator.pendingAsk(id) !== undefined),
    "the four questions",
  );
  for (const [i, { kind, answer }] of asks.entries()) {
    const requestId = requestIds[i]!;
    penelope.send({ ...answer, requestId, turnId, submissionId: `penelope-${requestId}` });
    mentor.send({ type: "ask_user_cancel", requestId, turnId, reason: "Not yours" });
    mentor.send({ type: "ask_answer_status", requestId, submissionId: `mentor-${requestId}` });
    await penelope.flush();
    await mentor.flush();
    expect(
      f.host.coordinator.pendingAsk(requestId),
      `FOREIGN_ANSWER_LEAVES_${kind}_PENDING`,
    ).toBeDefined();
    expect(settled.has(requestId), `FOREIGN_ANSWER_SETTLES_NO_${kind}`).toBe(false);
    expect(
      penelope.of("ask_answer_receipt").find((x) => x.requestId === requestId),
      `FOREIGN_ANSWER_TO_${kind}_IS_NOT_RECOGNIZED`,
    ).toEqual({
      type: "ask_answer_receipt",
      requestId,
      submissionId: `penelope-${requestId}`,
      state: "closed",
      reason: "not_recognized",
    });
    home.send({ ...answer, requestId, turnId, submissionId: `home-${requestId}` });
    await until(() => settled.has(requestId), `the ${kind} answered from Ithaca`);
    expect(
      home.of("ask_answer_receipt").find((x) => x.requestId === requestId)?.state,
      `HOME_LOGIN_ANSWERS_${kind}`,
    ).toBe("accepted");
    // Once answered, another account's status query still learns nothing of it.
    penelope.send({ type: "ask_answer_status", requestId, submissionId: `penelope-${requestId}` });
    await penelope.flush();
    expect(
      penelope
        .of("ask_answer_receipt")
        .filter((x) => x.requestId === requestId)
        .at(-1),
      `FOREIGN_STATUS_OF_ANSWERED_${kind}_IS_NOT_RECOGNIZED`,
    ).toEqual({
      type: "ask_answer_receipt",
      requestId,
      submissionId: `penelope-${requestId}`,
      state: "closed",
      reason: "not_recognized",
    });
  }

  // A question Odysseus dismissed: its outcome is still not Penelope's to learn.
  void bridge.askUser!("lookout", [
    {
      question: "Post a lookout?",
      header: "Lookout",
      multiSelect: false,
      options: [
        { label: "Yes", description: "On the mast" },
        { label: "No", description: "Sail blind" },
      ],
    },
  ]).catch(() => {});
  await until(() => f.host.coordinator.pendingAsk("lookout") !== undefined, "the lookout question");
  home.send({ type: "ask_user_cancel", requestId: "lookout", turnId });
  await home.flush();
  expect(
    f.host.coordinator.pendingAsk("lookout"),
    "HOME_LOGIN_DISMISSES_THE_QUESTION",
  ).toBeUndefined();
  penelope.send({
    type: "ask_answer_status",
    requestId: "lookout",
    submissionId: "penelope-lookout",
  });
  await penelope.flush();
  expect(
    penelope.of("ask_answer_receipt").find((x) => x.requestId === "lookout"),
    "FOREIGN_STATUS_OF_DISMISSED_IS_NOT_RECOGNIZED",
  ).toEqual({
    type: "ask_answer_receipt",
    requestId: "lookout",
    submissionId: "penelope-lookout",
    state: "closed",
    reason: "not_recognized",
  });

  let located: unknown = null;
  void bridge.getLocation!().then((fix) => {
    located = fix;
  });
  await until(() => ship.of("location_request").length === 1, "the location request");
  const locationId = ship.of("location_request")[0]!.requestId as string;
  const coords = { latitude: 38.4, longitude: 20.7, accuracy: 10 };
  penelope.send({ type: "location_response", requestId: locationId, turnId, coords, timestamp: 1 });
  mentor.send({ type: "location_error", requestId: locationId, turnId, code: 1, message: "No" });
  await penelope.flush();
  await mentor.flush();
  expect(located, "FOREIGN_LOCATION_SETTLES_NOTHING").toBeNull();
  home.send({ type: "location_response", requestId: locationId, turnId, coords, timestamp: 2 });
  await until(() => located !== null, "the location from Ithaca");
  expect(located, "HOME_LOGIN_ANSWERS_LOCATION").toMatchObject({ timestamp: 2 });

  let masked: unknown = null;
  void bridge.requestMask!("maps/ithaca.png", "Mark the harbour").then((png) => {
    masked = png;
  });
  await until(() => ship.of("mask_request").length === 1, "the mask request");
  const maskId = ship.of("mask_request")[0]!.requestId as string;
  penelope.send({ type: "mask_response", requestId: maskId, turnId, maskPng: "iVBORw0KGgo=" });
  mentor.send({ type: "mask_error", requestId: maskId, turnId, code: "cancelled", message: "No" });
  await penelope.flush();
  await mentor.flush();
  expect(masked, "FOREIGN_MASK_SETTLES_NOTHING").toBeNull();
  home.send({ type: "mask_response", requestId: maskId, turnId, maskPng: "iVBORw0KGgo=" });
  await until(() => masked !== null, "the mask from Ithaca");

  for (const [label, device] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const)
    expect(
      foreignFrames(device.frames, turnId),
      `${label}_ANSWERS_LEARN_NOTHING_OF_THE_TURN`,
    ).toEqual([]);
});

test("a reconnect re-delivers a turn's pending cards to its account only", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship);
  const { bridge, turnId } = await startVoyage(f, ship);
  // Both are still waiting when the host closes, which settles them.
  void bridge.requestPermission({
    toolUseId: "anchor",
    toolName: "Bash",
    input: { command: "drop anchor" },
    kind: "command",
  });
  void bridge.askUser!("harbour", [
    {
      question: "Which harbour?",
      header: "Harbour",
      multiSelect: false,
      options: [
        { label: "Phorcys", description: "The sheltered one" },
        { label: "Rheithron", description: "The open one" },
      ],
    },
  ]).catch(() => {});
  await until(
    () => ship.of("tool_approval_request").length === 1 && ship.of("ask_user_request").length === 1,
    "the pending card and question",
  );
  // A queued follow-up is replayed to a `followUpQueue` connection's hello (#1002).
  ship.send({ type: "chat_message", text: "Then home", sessionId: SESSION, requestId: "voyage-3" });
  await until(() => ship.of("session_queue").length > 0, "the queued follow-up");
  // A read card's withheld mark is replayed to a `toolResolution` connection's hello (#5604 item 56).
  f.host.coordinator.recordApprovalOutcome("loom", {
    outcome: "granted",
    principalId: f.ship.id,
    turnId,
    sessionId: SESSION,
    channel: "card",
  });
  f.host.coordinator.markApprovalWithheld("loom", turnId, { reason: "recipient_restricted" });

  const penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor),
    home = await f.device(f.home);
  penelope.send({ type: "approval_resend", sessionId: SESSION, toolUseId: "anchor" });
  await penelope.flush();
  for (const [label, device] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const)
    expect(
      foreignFrames(device.frames, turnId),
      `${label}_RECONNECT_RECEIVES_NO_PENDING_CARD`,
    ).toEqual([]);
  expect(
    home.of("tool_approval_request").map((x) => x.toolUseId),
    "HOME_RECONNECT_RECEIVES_THE_PENDING_CARD",
  ).toEqual(["anchor"]);
  expect(
    home.of("ask_user_request").map((x) => x.requestId),
    "HOME_RECONNECT_RECEIVES_THE_PENDING_QUESTION",
  ).toEqual(["harbour"]);
  expect(
    home.of("session_queue").some((x) => x.sessionId === SESSION),
    "HOME_HELLO_RECEIVES_THE_FOLLOW_UP_QUEUE",
  ).toBe(true);
  expect(
    home.of("tool_resolution").some((x) => x.toolUseId === "loom" && x.withheld !== undefined),
    "HOME_HELLO_RECEIVES_THE_WITHHELD_MARK",
  ).toBe(true);
});

test("a refused answer brings its card or question back to the turn's account only, still waiting (#3136)", async () => {
  let replaced = false;
  const f = await fixture({
    local: {
      codeRefusal: (capability = "repository_code") =>
        replaced ? new CapabilityUnavailableError(capability, "identity_changed") : undefined,
    },
  });
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  const { bridge, turnId } = await startVoyage(f, ship);
  const settled: string[] = [];
  const track = (what: string, answer: Promise<unknown>) =>
    void answer.then(
      () => settled.push(what),
      () => settled.push(what),
    );
  const ask = (requestId: string, deferrable: boolean) =>
    bridge.askUser!(
      requestId,
      [
        {
          question: "Who rows?",
          header: "Crew",
          multiSelect: false,
          options: [
            { label: "Elpenor", description: "He is here" },
            { label: "Baius", description: "He steers" },
          ],
        },
      ],
      { deferrable },
    );
  const card = bridge.requestPermission({
    toolUseId: "anchor",
    toolName: "Bash",
    input: { command: "drop anchor" },
    kind: "command",
  });
  track("card", card);
  track("question", ask("rowers", false));
  // Its wait in the turn is over at once: the question itself still awaits its answer (#5691).
  f.host.askGraceMs = 0;
  void ask("steersman", true);
  await until(
    () => f.host.coordinator.awaitingAsk("steersman") !== undefined,
    "the question left awaiting",
  );
  replaced = true;

  const answers: Record<string, string>[] = [
    { type: "tool_approval", toolUseId: "anchor", turnId },
    { type: "tool_denial", toolUseId: "anchor", turnId, message: "Sail on" },
    { type: "ask_user_cancel", requestId: "rowers", turnId },
    { type: "ask_user_cancel", requestId: "steersman", turnId },
  ];
  /** What `device` is sent for `answer`, its own pong left out. */
  const told = async (device: Device, answer: Record<string, unknown>) => {
    await device.flush();
    const before = device.frames.length;
    device.send(answer);
    await device.flush();
    return device.frames.slice(before).filter((frame) => frame.type !== "pong");
  };
  for (const answer of answers) {
    const { type, toolUseId, requestId } = answer;
    const named = `${type}_${toolUseId ?? requestId}`;
    const refused = {
      type: "error",
      code: "CAPABILITY_UNAVAILABLE",
      message: "The brain directory was replaced after the server started.",
      ...(requestId ? { requestId } : {}),
    };
    for (const [label, device] of [
      ["PENELOPE", penelope],
      ["MENTOR", mentor],
    ] as const)
      expect(await told(device, answer), `${label}_IS_ONLY_REFUSED_${named}`).toEqual([
        refused as never,
      ]);
    for (const [label, device] of [
      ["SHIP", ship],
      ["HOME", home],
    ] as const)
      expect(await told(device, answer), `${label}_SEES_AGAIN_${named}`).toMatchObject([
        refused,
        toolUseId
          ? { type: "tool_approval_request", toolUseId, turnId }
          : { type: "ask_user_request", requestId, turnId },
      ]);
  }
  expect(settled, "NOTHING_WAS_SETTLED").toEqual([]);
  expect(f.host.coordinator.pendingApprovals.has("anchor"), "CARD_STILL_PENDING").toBe(true);
  expect(f.host.coordinator.pendingAsk("rowers"), "QUESTION_STILL_PENDING").toBeDefined();
  expect(f.host.coordinator.awaitingAsk("steersman"), "QUESTION_STILL_AWAITING").toBeDefined();

  // The card that came back is the one that waits: answered once answers are taken, it settles.
  replaced = false;
  home.send({ type: "tool_approval", toolUseId: "anchor", turnId });
  expect((await card).behavior, "THE_SAME_CARD_IS_ANSWERED").toBe("allow");
});

test("a turn's scope decision is answered only by its account", async () => {
  const f = await fixture();
  const penelope = await f.device(f.penelope),
    home = await f.device(f.home);
  f.db
    .query("INSERT INTO sessions(id,title,created_at,last_active_at) VALUES (?,'Voyage',0,0)")
    .run(SESSION);
  const scope = f.host.scope!;
  scope.begin("voyage", {
    sessionId: SESSION,
    principalId: f.ship.id,
    origin: "interactive",
    profile: "governed",
    source: "policy",
    hardTimeoutMs: 600_000,
    policy: resolveGovernancePolicy({
      schema_version: 1,
      scope: { max_files_changed: 1000, max_bytes_written: 1000, max_minutes: 1 },
    }),
    current: () => true,
    stop: () => {},
  });
  scope.workerStarted("voyage", {
    freeze() {},
    resume() {},
    kill() {},
    exited: new Promise<number>(() => {}),
  } as Parameters<NonNullable<StartTurnRequest["workerStarted"]>>[0]);
  f.observe(1500);
  const paused = () =>
    (
      JSON.parse(
        (
          f.db.query("SELECT summary FROM turn_scope WHERE turn_id='voyage'").get() as {
            summary: string;
          }
        ).summary,
      ) as { receipts: { eventId: string; state: string }[] }
    ).receipts.at(-1)!;
  await until(() => paused()?.state === "paused", "the paused scope");
  const decision = (submissionId: string): ClientScopeDecision => ({
    type: "scope_decision",
    sessionId: SESSION,
    turnId: "voyage",
    eventId: paused().eventId,
    submissionId,
    action: "stop",
  });
  penelope.send(decision("penelope-stop") as never);
  await until(() => penelope.of("scope_decision_receipt").length === 1, "Penelope's receipt");
  expect(penelope.of("scope_decision_receipt")[0], "FOREIGN_SCOPE_DECISION_REFUSED").toMatchObject({
    state: "refused",
    reason: "This decision does not match the turn and session.",
  });
  expect(paused().state, "FOREIGN_SCOPE_DECISION_LEAVES_IT_PAUSED").toBe("paused");
  expect(penelope.of("turn_journal"), "FOREIGN_SCOPE_DECISION_GETS_NO_JOURNAL").toEqual([]);
  home.send(decision("home-stop") as never);
  await until(() => home.of("scope_decision_receipt").length === 1, "Ithaca's receipt");
  expect(home.of("scope_decision_receipt")[0]?.state, "HOME_LOGIN_DECIDES_THE_SCOPE").toBe(
    "accepted",
  );
});

test("a turn's journal summary reaches its account: the running turn's, else the one its journal recorded", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope);
  const { turnId } = await startVoyage(f, ship);
  f.host.publishTurnJournal(turnId, SESSION, {} as never);
  // A finished turn is found in its journal (#1652); a turn nobody recorded reaches nobody.
  Object.defineProperty(f.host, "journal", {
    configurable: true,
    value: {
      turnPrincipal: (sessionId: string, id: string) =>
        sessionId === SESSION && id === "earlier-voyage" ? f.ship.id : null,
    },
  });
  f.host.publishTurnJournal("earlier-voyage", SESSION, {} as never);
  f.host.publishTurnJournal("unrecorded-voyage", SESSION, {} as never);
  Object.defineProperty(f.host, "journal", { configurable: true, value: undefined });
  for (const device of [ship, home, penelope]) await device.flush();
  expect(penelope.of("turn_journal"), "FOREIGN_RECEIVES_NO_JOURNAL").toEqual([]);
  for (const [label, device] of [
    ["SHIP", ship],
    ["HOME", home],
  ] as const)
    expect(
      device.of("turn_journal").map((x) => x.turnId),
      `${label}_RECEIVES_ITS_ACCOUNTS_JOURNALS`,
    ).toEqual([turnId, "earlier-voyage"]);
});

test("an account rule that cannot be read reaches only the turn's own login, says so once, and recovers by itself", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home);
  const { bridge } = await startVoyage(f, ship);
  const rule = f.host.catalog.dialogueAudience!;
  const warnings: string[] = [];
  const emit = f.host.log.emit.bind(f.host.log);
  Object.defineProperty(f.host.log, "emit", {
    configurable: true,
    value: (record: { severityText?: string; body: string }) => {
      if (record.severityText === "WARN") warnings.push(record.body);
      emit(record as never);
    },
  });
  Object.defineProperty(f.host.catalog, "dialogueAudience", {
    configurable: true,
    value: () => {
      throw new Error("principal store unreadable");
    },
  });
  bridge.emit({ type: "text_delta", text: "Through the fog" });
  bridge.emit({ type: "text_delta", text: "Still the fog" });
  await ship.flush();
  await home.flush();
  const deltas = (device: Device) => device.of("text_delta").map((x) => x.text as string);
  expect(deltas(ship), "UNREADABLE_RULE_KEEPS_THE_TURNS_OWN_LOGIN").toEqual([
    "Through the fog",
    "Still the fog",
  ]);
  expect(deltas(home), "UNREADABLE_RULE_REACHES_NO_OTHER_LOGIN").toEqual([]);
  expect(
    warnings.filter((body) => body.startsWith("account audience unreadable")),
    "UNREADABLE_RULE_WARNS_ONCE",
  ).toHaveLength(1);
  Object.defineProperty(f.host.catalog, "dialogueAudience", { configurable: true, value: rule });
  bridge.emit({ type: "text_delta", text: "Ithaca in sight" });
  await home.flush();
  expect(deltas(home), "READABLE_RULE_RECOVERS_BY_ITSELF").toEqual(["Ithaca in sight"]);
});

test("a request only the turn's account can answer is refused, or drained, when no login of it is connected", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    penelope = await f.device(f.penelope);
  const { bridge } = await startVoyage(f, ship);
  let located: unknown = null;
  void bridge.getLocation!().then(
    () => (located = "fixed"),
    (error: Error) => (located = error.message),
  );
  await until(() => ship.of("location_request").length === 1, "the location request");
  // Odysseus leaves; only Penelope, who cannot answer it, is still connected.
  ship.close();
  await until(() => located !== null, "the location request to end");
  expect(located, "LAST_LOGIN_LEAVING_DRAINS_THE_REQUEST").toBe("Client disconnected");
  let masked: string | null = null;
  void bridge.requestMask!("maps/ithaca.png").then(
    () => (masked = "masked"),
    (error: Error) => (masked = error.message),
  );
  await until(() => masked !== null, "the mask request to be refused");
  expect(masked as string | null, "NO_LOGIN_OF_THE_ACCOUNT_REFUSES_THE_REQUEST").toContain(
    "client is connected",
  );
  expect(penelope.of("mask_request"), "FOREIGN_RECEIVES_NO_MASK_REQUEST").toEqual([]);
});

test("a follow-up whose delivery fails after a later turn took its slot reports on the turn it joined (#4594 review F5)", async () => {
  const deliveries: ((error: Error) => void)[] = [];
  const f = await fixture({
    followUp: () => new Promise<void>((_, reject) => deliveries.push(reject)),
  });
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope);
  const { bridge, turnId } = await startVoyage(f, ship);
  // Delivered live into the running turn (a request id would queue it), and never settled while the slot waits.
  ship.send({ type: "chat_message", text: "Bind me to the mast", sessionId: SESSION });
  await until(() => deliveries.length === 1, "the live follow-up");
  // The turn holds its result: a message sent now waits for the next turn, which takes the slot.
  bridge.emit({ type: "result", sessionId: SESSION, durationMs: 1, numTurns: 1, isError: false });
  home.send({ type: "chat_message", text: "Row for home", sessionId: SESSION, requestId: "oars" });
  await home.flush();
  f.finishers[0]!();
  // The slot waits out FOLLOW_UP_SETTLE_MS for the delivery, then starts the queued turn.
  await until(() => f.bridges.length === 2, "the next turn", 20_000);
  const nextTurnId = home.of("session_info").at(-1)!.turnId;
  expect(nextTurnId, "THE_NEXT_TURN_IS_ANOTHER").not.toBe(turnId);
  deliveries[0]!(new Error("The mast will not hold"));
  const failures = (device: Device) =>
    device.of("error").filter((frame) => frame.code === "FOLLOWUP_FAILED");
  await until(
    () => failures(ship).length > 0,
    () => JSON.stringify(ship.of("error")),
  );
  for (const device of [ship, home, penelope]) await device.flush();
  for (const [label, device] of [
    ["SHIP", ship],
    ["HOME", home],
  ] as const)
    expect(
      failures(device).map((frame) => frame.turnId),
      `${label}_RECEIVES_THE_FAILURE_ON_THE_TURN_IT_JOINED`,
    ).toEqual([turnId]);
  expect(failures(penelope), "ANOTHER_ACCOUNT_RECEIVES_NO_FAILURE").toEqual([]);
});
