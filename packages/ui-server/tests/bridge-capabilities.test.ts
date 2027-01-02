/**
 * Each bridge capability factory, driven directly without a backend turn
 * (#2516). The composed bridge keeps its turn-level suites
 * (`ws-claude-effects`, `provider-mask-bridge`, `inbox-bridge-tools`).
 */
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createKeyedLock,
  SAFETY_ADMISSION_REFUSALS,
  type BackendBridge,
  type PermissionDecision,
} from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createUiDb } from "../src/db/client.js";
import { until } from "../../../tests/helpers/until";
import { WsHost } from "../src/ws/host.js";
import { handleToolDenial } from "../src/ws/handlers/tool-permission.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { loadMaskFilename } from "../src/agent/mask-names.js";
import type { RunningTurn } from "../src/ws/turns.js";
import { applyIndexReads, applyLiveAuthority, settleTurnIndex } from "../src/ws/bridge.js";
import {
  createBridgeContext,
  type BridgeContext,
  type MakeBridgeOptions,
} from "../src/ws/bridge-capabilities/context.js";
import { createEmission, createTurnTranscript } from "../src/ws/bridge-capabilities/emission.js";
import {
  createActivity,
  guardMaskedRecords,
  openInbox,
} from "../src/ws/bridge-capabilities/activity.js";
import { ProviderRecordsRefusedError } from "../src/brain/provider-mask-refusal.js";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import { resolveGooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import {
  createGoogleReadApprovals,
  googleConnectionIdentity,
} from "../src/google/read-approvals.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import { resendPendingApprovals } from "../src/ws/resend.js";
import { handleApprovalResend } from "../src/ws/handlers/tool-permission.js";
import { testPrincipal } from "./helpers/principal.js";
import { createPermissions } from "../src/ws/bridge-capabilities/permissions.js";
import { createAsks } from "../src/ws/bridge-capabilities/asks.js";
import {
  createLocationAndMask,
  createMaskApplicationSlice,
} from "../src/ws/bridge-capabilities/location-mask.js";
import { createPolicyProposals } from "../src/brain/policy-proposal.js";
import { createPolicyProposal } from "../src/ws/bridge-capabilities/policy-proposal.js";
import { createApplication } from "../src/ws/bridge-capabilities/application.js";
import { createScratch } from "../src/ws/bridge-capabilities/scratch.js";
import { createAttachmentRead } from "../src/ws/bridge-capabilities/attachments.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createTestApp } from "./helpers/test-app.js";
import { expectReadsFollowTheVerdict } from "./helpers/isolation-verdicts.js";
import { cronDefinition } from "./helpers/schedule-fixture.js";
import { SCHEDULE_TOOL_CALLERS } from "./helpers/schedule-tool-callers.js";

interface Fixture {
  host: WsHost;
  turn: RunningTurn;
  ctx: BridgeContext;
  root: string;
  frames: ServerMessage[];
  revoke(): void;
  cleanup(): void;
}

function fixture(
  options: {
    voice?: boolean;
    clients?: boolean;
    backendId?: string;
    bridge?: Partial<MakeBridgeOptions>;
    host?: Record<string, unknown>;
  } = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bridge-capabilities-"));
  const db = createUiDb(":memory:");
  const backendId = options.backendId ?? "claude";
  let authorized = true;
  const frames: ServerMessage[] = [];
  const host = new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([makeFakeBackend({ id: backendId })], backendId),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: () => authorized,
    ...options.host,
  });
  if (options.clients !== false)
    host.clients.add(
      {
        send: (text) => {
          frames.push(JSON.parse(text));
        },
      },
      "odysseus",
    );
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const turn = {
    turnId: "raft-turn",
    requestId: "raft-request",
    principalId: "odysseus",
    authorization,
    startedAt: 1,
    sessionId: null,
    abortController: new AbortController(),
    queue: [],
    ...(options.voice ? { work: { posture: "voice", observe() {} } } : {}),
  } as unknown as RunningTurn;
  const ctx = createBridgeContext(host, turn, {
    promptText: "Odysseus builds a raft",
    backendId,
    bridgeToolPrefix: backendId === "claude" ? "mcp__brain-ui__" : "",
    ...options.bridge,
  });
  return {
    host,
    turn,
    ctx,
    root,
    frames,
    revoke: () => {
      authorized = false;
    },
    cleanup() {
      authorization.release();
      host.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The promise's state after every already-queued settlement has run. */
async function settled<T>(promise: Promise<T>): Promise<"pending" | "resolved" | "rejected"> {
  const pending = Symbol("pending");
  const outcome = await Promise.race([
    promise.then(
      () => "resolved" as const,
      () => "rejected" as const,
    ),
    new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), 0)),
  ]);
  return outcome === pending ? "pending" : outcome;
}

test("context: authority follows the turn's identity, principal and cancellation", () => {
  const f = fixture();
  try {
    expect(f.ctx.principalIsAuthorized()).toBe(true);
    expect(f.ctx.toolName("inbox_add")).toBe("mcp__brain-ui__inbox_add");
    f.turn.turnId = "next-turn";
    expect(f.ctx.principalIsAuthorized(), "a re-minted slot turn id is a different turn").toBe(
      false,
    );
    f.turn.turnId = "raft-turn";
    f.revoke();
    expect(f.ctx.principalIsAuthorized()).toBe(false);
    expect(() => f.ctx.assertAuthority()).toThrow("current principal authority");
  } finally {
    f.cleanup();
  }
});

test("emission: session_info binds the turn once, stamps identity and names the session", () => {
  const named: string[] = [];
  const f = fixture({ bridge: { onSessionNamed: (sid) => named.push(sid) } });
  try {
    const { emit } = createEmission(f.ctx, createTurnTranscript(f.ctx), {
      promptText: "Odysseus builds a raft",
      onSessionNamed: (sid) => named.push(sid),
    });
    emit({ type: "session_info", sessionId: "ithaca" } as ServerMessage);
    emit({ type: "session_info", sessionId: "ithaca" } as ServerMessage);
    expect(f.turn.sessionId).toBe("ithaca");
    expect(named, "ON_SESSION_NAMED_ONCE").toEqual(["ithaca"]);
    expect(f.frames[0]).toMatchObject({
      type: "session_info",
      sessionId: "ithaca",
      backendId: "claude",
      requestId: "raft-request",
      turnId: "raft-turn",
    });
    emit({ type: "error", code: "agent_error", message: "storm" } as ServerMessage);
    expect(f.frames[2], "ERROR_CARRIES_REQUEST_ID").toMatchObject({
      type: "error",
      requestId: "raft-request",
      sessionId: "ithaca",
    });
    emit({
      type: "result",
      sessionId: "ithaca",
      outcome: "success",
      isError: false,
    } as unknown as ServerMessage);
    expect(f.turn.lastResult).toBe("success");
    f.turn.turnId = "next-turn";
    emit({
      type: "result",
      sessionId: "ithaca",
      outcome: "error",
      isError: true,
    } as unknown as ServerMessage);
    expect(f.turn.lastResult, "A_LATE_RESULT_NEVER_RELABELS_THE_NEXT_TURN").toBe("success");
  } finally {
    f.cleanup();
  }
});

test("permissions: an approval card parks, a duplicate id is denied, a policy checkpoint needs proposals", async () => {
  const f = fixture();
  try {
    const bridge = {} as BackendBridge;
    const { requestPermission } = createPermissions(f.ctx, () => bridge);
    const first = requestPermission({ toolUseId: "raft", toolName: "Write", input: {} });
    expect(f.frames.map((frame) => frame.type)).toEqual(["tool_approval_request", "status"]);
    expect(f.host.coordinator.pendingApprovals.get("raft")?.turnId).toBe("raft-turn");
    const other = { ...f.turn, turnId: "suitor-turn" } as RunningTurn;
    const suitor = createPermissions(
      { ...f.ctx, turn: other, turnId: "suitor-turn" },
      () => bridge,
    );
    expect(
      await suitor.requestPermission({ toolUseId: "raft", toolName: "Write", input: {} }),
    ).toEqual({ behavior: "deny", message: "Duplicate tool-approval id" });
    expect(await settled(first)).toBe("pending");
    expect(
      await requestPermission({
        toolUseId: "policy",
        toolName: "mcp__brain-ui__propose_policy_change",
        input: {},
      }),
    ).toEqual({ behavior: "deny", message: "Policy proposals are unavailable in this turn." });
  } finally {
    f.cleanup();
  }
});

for (const stage of [
  "binding",
  "refresh",
  "reconnect",
  "resend",
  "offline",
  "changed-reconnect",
  "changed-resend",
] as const)
  test(`Calendar approval delivery stays in the original chat: ${stage}`, async () => {
    const f = fixture({ clients: stage !== "offline" && !stage.startsWith("changed-") });
    try {
      const sessionId = "ithaca";
      f.turn.sessionId = sessionId;
      const wait = Promise.withResolvers<void>();
      f.ctx.sessionBinding.pending = wait.promise;
      const started = Promise.withResolvers<void>();
      const bridge = createPermissions(f.ctx, () => ({}) as BackendBridge);
      const account = "odysseus@example.com";
      const status: GoogleAvailabilityStatus = {
        state: "available",
        reason: null,
        detail: null,
        home: { path: f.root, check: "ok" },
        token: { present: true, opens: true },
        account: { email: account, subject: "voyage" },
        scopes: ["https://www.googleapis.com/auth/calendar.events.readonly"],
        writeScope: false,
        connectedAt: "2026-07-12T08:00:00Z",
        revoked: false,
      };
      const approvals = createGoogleReadApprovals({
        credential: { status: async () => status },
        principal: () => "owner",
        now: Date.now,
      });
      const policy = resolveGooglePolicy({ enabled: true, account, services: ["calendar"] });
      let subject = "Ithaca assembly";
      const answer = approvals.approve(
        {
          operation: "calendar.events.get",
          tool: "get_event",
          arguments: { eventId: "assembly" },
          choices: ["ALLOW_ONCE", "DENY_ONCE"],
        },
        {
          turnId: f.turn.turnId,
          principalId: f.turn.principalId,
          posture: "interactive",
          sessionId: () => f.turn.sessionId,
          isCurrent: () => true,
          policy: () => policy,
          requestPermission: (req) => {
            started.resolve();
            return bridge.requestPermission(req);
          },
        },
        [],
        f.ctx.signal,
        undefined,
        undefined,
        undefined,
        {
          sessionId,
          current: () => f.turn.sessionId === sessionId,
          connection: { identity: googleConnectionIdentity(status), generation: "legacy" },
          item: () => ({
            known: true,
            subject,
            sender: null,
            date: null,
            allDayStart: "2026-07-12",
          }),
        },
      );
      await Promise.race([
        started.promise,
        answer.then(() => {
          throw new Error("No card requested");
        }),
      ]);
      expect(f.frames).toHaveLength(0);
      if (stage === "binding") f.turn.sessionId = "aeaea";
      if (stage === "refresh") subject = "Council at Ithaca";
      delete f.ctx.sessionBinding.pending;
      wait.resolve();
      const state = await settled(answer);
      const cards = () => f.frames.filter((frame) => frame.type === "tool_approval_request");
      if (stage === "binding") {
        expect(cards(), "CALENDAR_BRIDGE_REFUSES_REBIND").toHaveLength(0);
        expect(state).toBe("resolved");
        expect(await answer).toBeNull();
        return;
      }
      expect(state).toBe("pending");
      const ws = { send: (text: string) => f.frames.push(JSON.parse(text)) };
      const resend = () =>
        resendPendingApprovals(f.host, ws, f.turn.principalId, f.turn.sessionId!);
      if (stage === "changed-reconnect" || stage === "changed-resend") {
        const [id] = f.host.coordinator.pendingApprovals.keys();
        if (!id) throw new Error("Missing parked approval");
        expect(cards()).toHaveLength(0);
        writeFileSync(join(f.root, GOOGLE_GENERATION_FILE), "1".repeat(32) + "\n");
        if (stage === "changed-reconnect") resend();
        else
          await handleApprovalResend(
            {
              host: f.host,
              ws,
              connection: {
                principal: testPrincipal(f.turn.principalId),
                authorization: f.turn.authorization,
              },
              requireEcho: true,
            },
            { type: "approval_resend", sessionId, toolUseId: id },
          );
        expect(cards()).toHaveLength(0);
        expect(f.host.coordinator.pendingApprovals.has(id), "CALENDAR_EXPIRE_" + stage).toBe(false);
        expect(await answer).toBeNull();
        expect(f.host.coordinator.resolvedApprovals.get(id)).toMatchObject({
          sessionId,
          outcome: "expired",
          expiryCause: "operation_cancelled",
        });
        return;
      }
      if (stage === "offline") {
        expect(cards()).toHaveLength(0);
        subject = "Council at Ithaca";
        resend();
      }
      expect(cards()[0], "CALENDAR_BRIDGE_FIRST_DISPLAY").toMatchObject({
        sessionId,
        input: { item: { subject } },
      });
      const id = cards()[0]!.toolUseId;
      const original = cards()[0];
      subject = "Another council";
      resend();
      expect(cards()[1], "the same pending question replays intact").toEqual(original);
      f.turn.sessionId = "aeaea";
      if (stage === "resend") {
        await handleApprovalResend(
          {
            host: f.host,
            ws,
            connection: {
              principal: testPrincipal(f.turn.principalId),
              authorization: f.turn.authorization,
            },
            requireEcho: true,
          },
          { type: "approval_resend", sessionId: "aeaea", toolUseId: id },
        );
      } else resend();
      expect(cards(), "CALENDAR_BRIDGE_NO_REPLAY_AFTER_REBIND").toHaveLength(2);
      f.host.coordinator.expireApproval(id, "Ended", "turn_ended");
      expect(await answer).toBeNull();
      expect(f.host.coordinator.resolvedApprovals.get(id)?.sessionId).toBe(sessionId);
    } finally {
      f.cleanup();
    }
  });

test("asks: one id space across all four kinds; a collision rejects and sends nothing", async () => {
  const f = fixture();
  try {
    const asks = createAsks(f.ctx);
    const first = asks.askUser!("raft", []);
    first.catch(() => {
      /* Shutdown rejects what is still pending. */
    });
    expect(f.frames.map((frame) => frame.type)).toEqual(["ask_user_request", "status"]);
    for (const [kind, ask] of [
      ["askUserList", () => asks.askUserList!("raft", { title: "Crew", items: [] } as never)],
      [
        "askUserRank",
        () =>
          asks.askUserRank!("raft", {
            prompt: "Rank the perils",
            items: [
              { id: "scylla", label: "Scylla" },
              { id: "charybdis", label: "Charybdis" },
            ],
          }),
      ],
      [
        "askUserForm",
        () =>
          asks.askUserForm!("raft", {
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
      ],
    ] as const) {
      const duplicate: Promise<unknown> = ask();
      expect(f.frames.length, `ASK_COLLISION_SENDS_NOTHING ${kind}`).toBe(2);
      expect(await settled(duplicate), `ASK_COLLISION_REJECTS ${kind}`).toBe("rejected");
      await expect(duplicate).rejects.toThrow("Duplicate ask-user request id");
    }
    expect(await settled(first)).toBe("pending");
    expect(asks.askUserFormLimits).toBe(f.host.askUserFormLimits);
  } finally {
    f.cleanup();
  }
});

test("location and mask: refused without a client, otherwise requested from it", async () => {
  const absent = fixture({ clients: false });
  try {
    const slice = createLocationAndMask(absent.ctx);
    await expect(slice.getLocation!({})).rejects.toThrow(
      "client is connected to read the location",
    );
    await expect(slice.requestMask!("assets/raft.png", "the sail")).rejects.toThrow(
      "client is connected to paint a mask",
    );
  } finally {
    absent.cleanup();
  }
  const f = fixture();
  try {
    const slice = createLocationAndMask(f.ctx);
    const location = slice.getLocation!({});
    const mask = slice.requestMask!("assets/raft.png", "the sail");
    for (const pending of [location, mask])
      pending.catch(() => {
        /* Shutdown rejects what is still pending. */
      });
    expect(f.frames.map((frame) => frame.type)).toEqual([
      "location_request",
      "status",
      "mask_request",
      "status",
    ]);
    expect(await settled(location)).toBe("pending");
    expect(await settled(mask)).toBe("pending");
  } finally {
    f.cleanup();
  }
});

test("mask application: only this turn's exact browser submission may be applied", async () => {
  const f = fixture();
  try {
    const recorded: unknown[] = [];
    const ctx = {
      ...f.ctx,
      recorder: { recordApplication: (result: unknown) => recorded.push(result) },
    } as unknown as BridgeContext;
    const slice = createMaskApplicationSlice(
      ctx,
      f.root,
      { lock: createKeyedLock(), available: [], autoAllowed: [] },
      async () => new Uint8Array([1]),
      {},
    );
    const result = await slice.applyImageMask!({
      imagePath: "assets/raft.png",
      maskPath: "assets/raft-mask.png",
      png: new Uint8Array([1]),
    });
    expect(result).toMatchObject({ ok: false, code: "permission_denied" });
    expect(recorded).toEqual([result]);
  } finally {
    f.cleanup();
  }
});

for (const [backendId, own, other] of [
  ["claude", "assets/raft-mask.png", "assets/raft.mask.png"],
  ["pi", "assets/raft.mask.png", "assets/raft-mask.png"],
] as const)
  test(`mask application: a ${backendId} turn's mask lands only under the name its loaded package gives (#2772)`, async () => {
    const f = fixture({ backendId });
    try {
      const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      mkdirSync(join(f.root, "assets"));
      writeFileSync(join(f.root, "assets/raft.png"), "raft");
      const slice = createMaskApplicationSlice(
        f.ctx,
        f.root,
        { lock: createKeyedLock(), available: [], autoAllowed: [] },
        async () => png,
        {},
      );
      const paint = async (maskPath: string) => {
        await slice.requestMask!("assets/raft.png");
        return slice.applyImageMask!({ imagePath: "assets/raft.png", maskPath, png });
      };
      expect(await paint(other), "OTHER_BACKENDS_NAME_REFUSED").toMatchObject({
        ok: false,
        code: "invalid_target",
      });
      expect(existsSync(join(f.root, other))).toBe(false);
      expect(await paint(own), "OWN_NAME_APPLIED").toMatchObject({ ok: true });
      expect(new Uint8Array(readFileSync(join(f.root, own)))).toEqual(png);
    } finally {
      f.cleanup();
    }
  });

test("a mask name comes only from the turn's own backend package (#2772)", async () => {
  const asked: string[] = [];
  const importer = async (specifier: string) => {
    asked.push(specifier);
    return { piMaskFilename: (_: string, path: string) => `${path}!` };
  };
  expect((await loadMaskFilename("pi", importer))("a", "b")).toBe("b!");
  expect(asked, "OTHER_BACKEND_NOT_LOADED").toEqual(["@schlessera/brain-backend-pi"]);
  await expect(loadMaskFilename("claude", importer)).rejects.toThrow(
    "does not export the claudeMaskFilename this server needs",
  );
});

test("activity: model binding, Claude usage evidence and the activity query", async () => {
  const bound: string[] = [];
  const f = fixture({
    bridge: {
      mainModel: {
        current: () => null,
        bind: (model) => {
          bound.push(model);
        },
      },
    },
    host: { activity: { query: () => ({ spans: ["raft"] }) } },
  });
  try {
    const transcript = createTurnTranscript(f.ctx);
    const slice = createActivity(f.ctx, transcript, {});
    slice.activity!({ kind: "main_model", model: "a-model" } as never);
    expect(bound, "NO_BINDING_BEFORE_THE_BACKEND_STARTS").toEqual([]);
    f.turn.backendStarted = true;
    slice.activity!({ kind: "main_model", model: "a-model" } as never);
    expect(bound).toEqual(["a-model"]);
    slice.activity!({ kind: "claude_session_usage", completed: { inputTokens: 3 } } as never);
    expect(transcript.claudeUsage).toEqual({ completed: { inputTokens: 3 } } as never);
    expect(await slice.queryActivity!({} as never)).toEqual({ spans: ["raft"] } as never);
  } finally {
    f.cleanup();
  }
});

test("activity/inbox: the inbox opens with the turn's membership; masked records are refused whole", async () => {
  let opened: Record<string, unknown> | undefined;
  const f = fixture({
    voice: true,
    host: {
      inboxTools: {
        forTurn: (input: Record<string, unknown>) => {
          opened = input;
          return { inboxList: async () => [] };
        },
      },
    },
  });
  try {
    const inbox = openInbox(f.ctx, ["governance/policy.md"]);
    expect(opened).toMatchObject({
      principalId: "odysseus",
      turnId: "raft-turn",
      membership: "voice",
      protectedPaths: ["governance/policy.md"],
    });
    const bridge = { ...inbox, queryActivity: async () => ({}) } as unknown as BackendBridge;
    guardMaskedRecords(f.ctx, bridge);
    expect(await bridge.inboxList!({} as never), "UNMASKED_TURN_KEEPS_ITS_RECORDS").toEqual(
      [] as never,
    );
    const guard = { folders: ["me"], assert() {} };
    guardMaskedRecords({ ...f.ctx, maskGuard: guard }, bridge);
    await expect(bridge.inboxList!({} as never)).rejects.toBeInstanceOf(
      ProviderRecordsRefusedError,
    );
    await expect(bridge.queryActivity!({} as never)).rejects.toBeInstanceOf(
      ProviderRecordsRefusedError,
    );
  } finally {
    f.cleanup();
  }
});

// The app shows activity and the inbox. It has no view of scheduled tasks, so
// those refusals name the command that lists them (#916).
for (const backendId of ["claude", "pi"] as const)
  test(`${backendId}: a masked refusal says where the user can read that kind of record`, async () => {
    const f = fixture({ backendId });
    try {
      let reached = 0;
      const read = async () => {
        reached++;
        return {} as never;
      };
      const bridge = {
        queryActivity: read,
        inboxList: read,
        inboxGet: read,
        schedules: read,
      } as unknown as BackendBridge;
      guardMaskedRecords({ ...f.ctx, maskGuard: { folders: ["me"], assert() {} } }, bridge);
      const IN_APP = "The user can still read it in the app.";
      const BY_COMMAND = "The user can still read the tasks with `brain schedule list`.";
      const prefix = backendId === "claude" ? "mcp__brain-ui__" : "";
      const refusal = (tool: string, what: string, guidance: string) =>
        `provider_masked: ${prefix}${tool} is unavailable to this turn, because the governance policy's provider rules hide \`me/\` from it. ` +
        `${what} keeps text from earlier runs, which may quote those folders; nothing was read. ${guidance}`;
      const call = (tool: string, input: unknown) =>
        SCHEDULE_TOOL_CALLERS[backendId](bridge, tool, input);
      for (const [tool, input, what] of [
        ["query_activity", { scope: "recent" }, "The activity record"],
        ["inbox_list", { view: "actions" }, "The inbox"],
        ["inbox_get", { itemId: "ithaca" }, "The inbox"],
      ] as const)
        expect(await call(tool, input), `APP_GUIDANCE ${tool}`).toEqual({
          isError: true,
          body: refusal(tool, what, IN_APP),
        });
      for (const [tool, input] of [
        ["list_scheduled_tasks", {}],
        ["schedule_task", { key: "raft", definition: cronDefinition() }],
        ["cancel_scheduled_task", { id: "task_ithaca", key: "raft-cancel" }],
      ] as const)
        expect(await call(tool, input), `COMMAND_GUIDANCE ${tool}`).toEqual({
          isError: true,
          body: {
            ok: false,
            error: {
              code: "provider_masked",
              message: refusal(tool, "The schedule store", BY_COMMAND),
            },
          },
        });
      expect(reached, "NO_RECORD_READ").toBe(0);
    } finally {
      f.cleanup();
    }
  });

// The contract bounds a schedule refusal's message at 1,024 characters. The
// folder list gives way to that bound, never the reason or the command (#916).
for (const backendId of ["claude", "pi"] as const)
  test(`${backendId}: a masked schedule refusal keeps its command within the bound for any folder list`, async () => {
    const f = fixture({ backendId });
    try {
      let reached = 0;
      const read = async () => {
        reached++;
        return {} as never;
      };
      const prefix = backendId === "claude" ? "mcp__brain-ui__" : "";
      const REASON =
        " is unavailable to this turn, because the governance policy's provider rules hide ";
      const end = (what: string, guidance: string) =>
        ` from it. ${what} keeps text from earlier runs, which may quote those folders; nothing was read. ${guidance}`;
      const TASKS_END = end(
        "The schedule store",
        "The user can still read the tasks with `brain schedule list`.",
      );
      const masked = (folders: string[]) => {
        const bridge = { queryActivity: read, inboxList: read, inboxGet: read, schedules: read };
        guardMaskedRecords(
          { ...f.ctx, maskGuard: { folders, assert() {} } },
          bridge as unknown as BackendBridge,
        );
        return (tool: string, input: unknown) =>
          SCHEDULE_TOOL_CALLERS[backendId](bridge as unknown as BackendBridge, tool, input);
      };
      const quoted = (folders: string[]) => folders.map((folder) => `\`${folder}/\``).join(", ");
      const voyages = Array.from({ length: 300 }, (_, i) => `voyage-${String(i).padStart(3, "0")}`);

      const calls = [
        ["list_scheduled_tasks", {}],
        ["schedule_task", { key: "raft", definition: cronDefinition() }],
        ["cancel_scheduled_task", { id: "task_ithaca", key: "raft-cancel" }],
      ] as const;
      const cut: string[] = [];
      for (const [tool, input] of calls) {
        const { message } = (await masked(voyages)(tool, input)).body.error;
        if (!message.endsWith(TASKS_END)) cut.push(tool);
      }
      expect(cut, "TOOLS_THAT_LOSE_THE_COMMAND").toEqual([]);

      for (const [tool, input] of calls) {
        const start = `provider_masked: ${prefix}${tool}${REASON}`;
        const listed = async (folders: string[]) => {
          const answer = await masked(folders)(tool, input);
          expect(answer.isError, tool).toBe(true);
          expect(answer.body.error.code, tool).toBe("provider_masked");
          const message: string = answer.body.error.message;
          expect(message.length, `WITHIN_THE_BOUND ${tool}`).toBeLessThanOrEqual(1024);
          expect(message, `KEEPS_THE_REASON ${tool}`).toStartWith(start);
          expect(message, `KEEPS_THE_COMMAND ${tool}`).toEndWith(TASKS_END);
          return { message, list: message.slice(start.length, -TASKS_END.length) };
        };

        // As many whole names as fit, then how many are left out.
        const many = await listed(voyages);
        const shown = many.list.split("`, `").length;
        expect(many.list, `WHOLE_NAMES_THEN_A_COUNT ${tool}`).toBe(
          `${quoted(voyages.slice(0, shown))} and ${300 - shown} more`,
        );
        expect(
          many.message.length + ", `voyage-000/`".length,
          `NO_ROOM_FOR_ANOTHER ${tool}`,
        ).toBeGreaterThan(1024);

        // A list that fits exactly is whole; one character more is not.
        const room = 1024 - start.length - TASKS_END.length - quoted(["me", ""]).length;
        const exact = await listed(["me", "a".repeat(room)]);
        expect(exact.message.length, `EXACT_FIT ${tool}`).toBe(1024);
        expect(exact.list, `EXACT_FIT_IS_WHOLE ${tool}`).toBe(quoted(["me", "a".repeat(room)]));
        expect((await listed(["me", "a".repeat(room + 1)])).list, `ONE_OVER ${tool}`).toBe(
          "`me/` and 1 more",
        );

        // No name fits.
        expect((await listed(["a".repeat(2000)])).list, `NO_NAME_FITS ${tool}`).toBe("1 folder");
        expect((await listed(["a".repeat(2000), "me"])).list, `NO_FIRST_NAME_FITS ${tool}`).toBe(
          "2 folders",
        );
      }

      // These messages have no bound, and keep the whole list.
      for (const [tool, input, what] of [
        ["query_activity", { scope: "recent" }, "The activity record"],
        ["inbox_list", { view: "actions" }, "The inbox"],
        ["inbox_get", { itemId: "ithaca" }, "The inbox"],
      ] as const)
        expect(await masked(voyages)(tool, input), `WHOLE_LIST ${tool}`).toEqual({
          isError: true,
          body: `provider_masked: ${prefix}${tool}${REASON}${quoted(voyages)}${end(what, "The user can still read it in the app.")}`,
        });
      expect(reached, "NO_RECORD_READ").toBe(0);
    } finally {
      f.cleanup();
    }
  });

test("policy proposal: absent in voice; approval goes through the composed bridge's current requestPermission", async () => {
  const proposals = {
    propose: async (input: { approve(review: { message: string }): Promise<boolean> }) => ({
      state: (await input.approve({ message: "Mask me/" })) ? "updated" : "declined",
    }),
  };
  const voice = fixture({ voice: true, host: { policyProposals: proposals } });
  try {
    expect(createPolicyProposal(voice.ctx, () => ({}) as BackendBridge)).toEqual({});
  } finally {
    voice.cleanup();
  }
  const f = fixture({ host: { policyProposals: proposals } });
  try {
    const asked: string[] = [];
    let bridge = {
      requestPermission: async () => ({ behavior: "deny" }) as PermissionDecision,
    } as unknown as BackendBridge;
    const slice = createPolicyProposal(f.ctx, () => bridge);
    bridge = {
      requestPermission: async (req: { toolName: string }) => {
        asked.push(req.toolName);
        return { behavior: "allow" } as PermissionDecision;
      },
    } as unknown as BackendBridge;
    expect(await slice.proposePolicyChange!("policy-1", {} as never)).toEqual({
      state: "updated",
    } as never);
    expect(asked, "READS_THE_BRIDGE_AT_CALL_TIME").toEqual([
      "mcp__brain-ui__propose_policy_change",
    ]);
  } finally {
    f.cleanup();
  }
});

test("application: base reads stop with the turn's authority", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, "notes"), { recursive: true });
    writeFileSync(
      join(f.root, "notes/raft.md"),
      "---\ntype: note\ntitle: Raft\n---\nThe raft holds.\n",
    );
    const { slice, indexBatch } = createApplication(
      f.ctx,
      () => ({}) as BackendBridge,
      f.root,
      { lock: createKeyedLock(), available: ["write"], autoAllowed: ["write"] },
      {},
    );
    expect(indexBatch).toBeDefined();
    expect(slice.completeShare, "NO_SHARE_COMPLETION_WITHOUT_SHARES").toBeUndefined();
    expect((await slice.readBrainBase!("notes/raft.md")).content).toContain("The raft holds.");
    f.revoke();
    await expect(slice.readBrainBase!("notes/raft.md")).rejects.toThrow(
      "current principal authority",
    );
  } finally {
    f.cleanup();
  }
});

test("application: a running turn's base reads follow the latest isolation verdict", async () => {
  const brain = mkdtempSync(join(tmpdir(), "bridge-isolation-"));
  try {
    await expectReadsFollowTheVerdict(brain, async (isolationRefusal, body) => {
      const f = fixture({ host: { isolationRefusal } });
      try {
        writeFileSync(join(f.root, "raft.md"), "---\ntype: note\ntitle: Raft\n---\nIt holds.\n");
        const { slice } = createApplication(
          f.ctx,
          () => ({}) as BackendBridge,
          f.root,
          { lock: createKeyedLock(), available: ["write"], autoAllowed: ["write"] },
          {},
        );
        await body(() => slice.readBrainBase!("raft.md"));
      } finally {
        f.cleanup();
      }
    });
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

test("a hosted app gives its turns the boundary's isolation verdict", async () => {
  const t = await createTestApp();
  try {
    const { isolationRefusal } = t.app.wsHost;
    expect(isolationRefusal, "HOSTED_READS_ARE_WIRED_TO_THE_VERDICT").toBeFunction();
    expect(isolationRefusal!(), "A_BOOTED_HOST_IS_VERIFIED").toBeUndefined();
  } finally {
    await t.teardown();
  }
});

test("scratch: the host's prune pass, when there is one", () => {
  const prune = async () => {};
  const f = fixture({ host: { scratchPrune: prune } });
  try {
    expect(createScratch(f.ctx)).toEqual({ pruneScratch: prune });
  } finally {
    f.cleanup();
  }
  const none = fixture();
  try {
    expect(createScratch(none.ctx)).toEqual({});
  } finally {
    none.cleanup();
  }
});

test("attachments: a reader for a first-party backend with a draft store, nothing otherwise", () => {
  const drafts = {} as never;
  for (const backendId of ["claude", "pi"]) {
    const f = fixture({ backendId, host: { drafts } });
    try {
      expect(typeof createAttachmentRead(f.ctx, { collectedSessionId: null }).readAttachment).toBe(
        "function",
      );
    } finally {
      f.cleanup();
    }
  }
  const other = fixture({ backendId: "ithaca", host: { drafts } });
  try {
    expect(createAttachmentRead(other.ctx, { collectedSessionId: null })).toEqual({});
  } finally {
    other.cleanup();
  }
  const none = fixture();
  try {
    expect(createAttachmentRead(none.ctx, { collectedSessionId: null })).toEqual({});
  } finally {
    none.cleanup();
  }
});

test("index reads: a turn tree gates only index readers, and the turn's own batch settles at the end", async () => {
  const f = fixture();
  try {
    const barriers: string[] = [];
    const tree = {
      barrier: async () => {
        barriers.push("tree");
      },
    };
    const bridge = {} as BackendBridge;
    let pending = true;
    const turnIndex = {
      pending: () => pending,
      barrier: async () => {
        barriers.push("turn");
        pending = false;
      },
    };
    applyIndexReads(f.ctx, bridge, turnIndex as never, { tree: tree as never });
    await bridge.awaitIndex!("Write", {});
    await bridge.awaitIndex!("mcp__brain__search", {});
    expect(barriers).toEqual(["tree"]);
    await settleTurnIndex(bridge);
    await settleTurnIndex(bridge);
    expect(barriers, "SETTLES_ONLY_WHAT_IS_PENDING").toEqual(["tree", "turn"]);
  } finally {
    f.cleanup();
  }
});

test("live authority: voice never grants, and a revoked turn's effect never runs", async () => {
  const voice = fixture({ voice: true });
  try {
    let ran = 0;
    const bridge = {
      requestPermission: async () => {
        ran++;
        return { behavior: "allow" };
      },
      askUser: async () => {
        ran++;
        return {};
      },
    } as unknown as BackendBridge;
    applyLiveAuthority(voice.ctx, bridge);
    expect(
      await bridge.requestPermission({ toolUseId: "raft", toolName: "Write", input: {} }),
    ).toEqual({ behavior: "deny", message: "Voice cannot grant tools." });
    voice.revoke();
    await expect(bridge.askUser!("raft", [])).rejects.toThrow("current principal authority");
    expect(ran).toBe(0);
  } finally {
    voice.cleanup();
  }
});

test("live authority: a drained turn's openers say why it ended; its other effects stay refused (#3553)", async () => {
  const f = fixture();
  try {
    const ran: string[] = [];
    const effect = (name: string) => async () => {
      ran.push(name);
      return {};
    };
    const bridge = {
      askUser: effect("askUser"),
      requestSecret: effect("requestSecret"),
      readAttachment: effect("readAttachment"),
    } as unknown as BackendBridge;
    applyLiveAuthority(f.ctx, bridge);
    f.turn.abortController!.abort();
    // Stopped but not drained: nothing knows why it ended, so no opener runs.
    await expect(bridge.askUser!("raft", [])).rejects.toThrow("current principal authority");
    f.host.coordinator.drainPendingForTurn(f.turn, "Turn timed out");
    await bridge.askUser!("raft", []);
    for (const refused of [
      () => bridge.requestSecret!({} as never),
      () => bridge.readAttachment!({ file: "raft.pdf" } as never),
    ])
      await expect(refused()).rejects.toThrow("current principal authority");
    expect(ran, "ONLY_THE_DRAIN_AWARE_OPENER_RAN").toEqual(["askUser"]);
  } finally {
    f.cleanup();
  }
});

test("live authority: a revoked turn's attachment read never runs", async () => {
  const f = fixture();
  try {
    let ran = 0;
    const bridge = {
      readAttachment: async () => {
        ran++;
        return {};
      },
    } as unknown as BackendBridge;
    applyLiveAuthority(f.ctx, bridge);
    f.revoke();
    await expect(bridge.readAttachment!({ file: "raft.pdf" } as never)).rejects.toThrow(
      "current principal authority",
    );
    expect(ran).toBe(0);
  } finally {
    f.cleanup();
  }
});

test("live authority: a revoked turn's Google read never runs", async () => {
  const f = fixture();
  try {
    let ran = 0;
    const bridge = {
      google: async () => {
        ran++;
        return {};
      },
    } as unknown as BackendBridge;
    applyLiveAuthority(f.ctx, bridge);
    f.revoke();
    await expect(
      bridge.google!({
        tool: "brain_google_gmail_read",
        input: { target: "labels", view: "structured" },
      }),
    ).rejects.toThrow("current principal authority");
    expect(ran).toBe(0);
  } finally {
    f.cleanup();
  }
});

for (const backendId of ["claude", "pi"])
  test(`policy proposal: ${backendId} bridge rejects ambiguous bytes before permission or card (#3666)`, async () => {
    const f = fixture({ backendId }),
      db = createUiDb(":memory:");
    const original = "---\nschema_version: 1\n---\nOdysseus reviews.\n";
    const path = join(f.root, "context/policies/governance.md");
    mkdirSync(join(f.root, "context/policies"), { recursive: true });
    writeFileSync(path, original);
    let approvals = 0,
      observations = 0,
      events = 0;
    const service = createPolicyProposals({
      root: f.root,
      db,
      lock: createKeyedLock(),
      observeUserPolicy: (_id, write) => {
        observations++;
        write();
      },
      recordEvent: () => {
        events++;
      },
    });
    Object.assign(f.host, { policyProposals: service });
    // Even a remembered allow must never see malformed proposals.
    const bridge = {
      requestPermission: async () => {
        approvals++;
        return { behavior: "allow" };
      },
    } as unknown as BackendBridge;
    const slice = createPolicyProposal(f.ctx, () => bridge);
    try {
      for (const content of [
        "---\nschema_version: 1\n",
        ...["---x", "---yaml", "----"].flatMap((fence) => [
          original.replace(/^---/, fence),
          original.replace("1\n---", `1\n${fence}`),
        ]),
      ]) {
        await expect(
          slice.proposePolicyChange!("ambiguous", { content, rationale: "Review the policy." }),
        ).rejects.toThrow("Invalid policy");
        expect(approvals).toBe(0);
        expect(observations).toBe(0);
        expect(events).toBe(0);
        expect(f.frames).toEqual([]);
        expect(db.query("SELECT count(*) AS n FROM policy_proposals").get()).toEqual({ n: 0 });
        expect(readFileSync(path, "utf8")).toBe(original);
      }
      const content = original.replace("reviews", "approves");
      expect(
        (await slice.proposePolicyChange!("repair", { content, rationale: "Review the policy." }))
          .state,
      ).toBe("updated");
      expect(approvals).toBe(1);
      expect(observations).toBe(1);
      expect(events).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(content);
    } finally {
      await service.settled();
      db.close();
      f.cleanup();
    }
  });

test("a failed session binding refuses a permission as recording unavailable, not an authority change (#5711)", async () => {
  const f = fixture();
  try {
    (f.ctx.sessionBinding as { failed: boolean }).failed = true;
    const bridge = createPermissions(f.ctx, () => ({}) as BackendBridge);
    expect(
      await bridge.requestPermission!({
        toolUseId: "raft",
        toolName: "Bash",
        input: { command: "ls" },
      }),
      "FAILED_BINDING_IS_RECORDING_UNAVAILABLE",
    ).toEqual({ behavior: "deny", message: SAFETY_ADMISSION_REFUSALS.recording_unavailable });
  } finally {
    f.cleanup();
  }
});

test("an owner's denial whose text is a host safety refusal does not pass as one (#5711)", async () => {
  const f = fixture({ clients: false });
  const sent: ServerMessage[] = [];
  const ws = {
    send: (text: string) => {
      sent.push(JSON.parse(text));
    },
  };
  f.host.clients.add(ws, "odysseus");
  try {
    const bridge = createPermissions(f.ctx, () => ({}) as BackendBridge);
    const answer = bridge.requestPermission!({
      toolUseId: "raft",
      toolName: "Bash",
      input: { command: "rm -rf notes" },
    });
    await until(() => sent.some((frame) => frame.type === "tool_approval_request"));
    const card = sent.find((frame) => frame.type === "tool_approval_request") as
      | { turnId?: string }
      | undefined;
    expect(card, "CARD_RAISED").toBeDefined();
    await handleToolDenial(
      {
        host: f.host,
        ws,
        requireEcho: false,
        connection: {
          principal: { id: "odysseus" },
          authorization: f.turn.authorization,
          capabilities: {},
        },
      } as never,
      {
        type: "tool_denial",
        toolUseId: "raft",
        ...(card?.turnId ? { turnId: card.turnId } : {}),
        channel: "card",
        message: SAFETY_ADMISSION_REFUSALS.evidence_changed,
      },
    );
    expect(await answer, "OWNER_DENIAL_NEVER_IMPERSONATES_A_HOST_REFUSAL").toEqual({
      behavior: "deny",
      message: "The owner denied this request.",
    });
  } finally {
    f.cleanup();
  }
});

test("a reused call id keeps its call_invalid refusal through the host permission boundary (#5711)", async () => {
  const f = fixture();
  try {
    const bridge = {
      admissionSafety: {
        read: () => ({
          evidenceRevision: "1",
          trustRevision: "1",
          authorityEpoch: "1",
          scope: "raft",
          policyHash: null,
          restricted: false,
          recordingAvailable: true,
          recordingPending: false,
          operationRecordingAvailable: true,
          authorityCurrent: true,
        }),
        subscribe: () => () => {},
      },
      inputSafety: {
        forAdmission: () => {
          throw new Error(SAFETY_ADMISSION_REFUSALS.call_invalid);
        },
      },
    } as unknown as BackendBridge;
    const permissions = createPermissions(f.ctx, () => bridge);
    expect(
      await permissions.requestPermission!({
        toolUseId: "raft",
        toolName: "Bash",
        input: { command: "ls" },
      }),
      "REUSED_ID_KEEPS_CALL_INVALID",
    ).toEqual({ behavior: "deny", message: SAFETY_ADMISSION_REFUSALS.call_invalid });
  } finally {
    f.cleanup();
  }
});

test("a session binding that settles only after its deadline refuses as recording pending while the turn is current (#5711)", async () => {
  const f = fixture();
  const clock = spyOn(Date, "now");
  try {
    let reads = 0;
    const binding = new Promise<void>(() => {});
    // Pending for the entry check and the bounded wait, settled by the time the wait's outcome is read.
    Object.defineProperty(f.ctx.sessionBinding, "pending", {
      configurable: true,
      get: () => (reads++ < 2 ? binding : undefined),
    });
    // The deadline is set at 0; every later reading is long past it.
    clock.mockImplementationOnce(() => 0).mockImplementation(() => 1_000_000_000);
    const bridge = createPermissions(f.ctx, () => ({}) as BackendBridge);
    expect(
      await bridge.requestPermission!({
        toolUseId: "raft",
        toolName: "Bash",
        input: { command: "ls" },
      }),
      "LATE_BINDING_IS_RECORDING_PENDING",
    ).toEqual({ behavior: "deny", message: SAFETY_ADMISSION_REFUSALS.recording_pending });
  } finally {
    clock.mockRestore();
    f.cleanup();
  }
});

test("stale caller metadata names the call's own invalid causal view before an evidence change (#5711)", async () => {
  const f = fixture();
  try {
    const healthy = {
      evidenceRevision: "2",
      trustRevision: "1",
      authorityEpoch: "1",
      scope: "raft",
      policyHash: null,
      restricted: false,
      recordingAvailable: true,
      recordingPending: false,
      operationRecordingAvailable: true,
      authorityCurrent: true,
    };
    const bridge = {
      admissionSafety: { read: () => healthy, subscribe: () => () => {} },
      inputSafety: {
        forAdmission: () => ({
          read: () => ({ ...healthy, recordingAvailable: false, callAdmissionValid: false }),
          subscribe: () => () => {},
        }),
      },
    } as unknown as BackendBridge;
    const permissions = createPermissions(f.ctx, () => bridge);
    expect(
      await permissions.requestPermission!({
        toolUseId: "raft",
        toolName: "Bash",
        input: { command: "ls" },
        admissionSnapshot: { ...healthy, evidenceRevision: "1" },
      }),
      "STALE_METADATA_NAMES_CALL_INVALID",
    ).toEqual({ behavior: "deny", message: SAFETY_ADMISSION_REFUSALS.call_invalid });
  } finally {
    f.cleanup();
  }
});
