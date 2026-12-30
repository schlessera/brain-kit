/**
 * A backend that is neither Claude nor pi, declaring its own bridge-tool
 * prefix (#1371): the registry refuses an unusable declaration, and every host
 * reader that classifies a call by name still knows the tool, while the client
 * keeps the backend's spelling.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { backendModule } from "@schlessera/brain-backend-claude";
import type { ServerMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import { createBackendRegistry, createStaticBackendRegistry } from "../src/agent/backend";
import { hostToolHistory, hostToolName } from "../src/agent/host-tool-names";
import { createTurnRecorder } from "../src/activity/recorder";
import { createActivityStore } from "../src/activity/store";
import { resolveServerConfig } from "../src/config/env";
import { createUiDb } from "../src/db/client";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { inboxOperationAllowed } from "../src/inbox/envelope";
import { createEmission, createTurnTranscript } from "../src/ws/bridge-capabilities/emission";
import { createBridgeContext, type MakeBridgeOptions } from "../src/ws/bridge-capabilities/context";
import { createPermissions } from "../src/ws/bridge-capabilities/permissions";
import { WsHost } from "../src/ws/host";
import { firstGoogleMessage } from "../src/ws/live-history";
import { createSessionCatalog } from "../src/ws/session-catalog";
import type { RunningTurn } from "../src/ws/turns";
import { makeFakeBackend } from "./helpers/fake-backend";
import { registryBrainFixture } from "./helpers/registry-brain";
import { safetyHistoryFixture } from "./helpers/safety-history-fixture";

const PREFIX = "odyssey_";
const odyssey = (prefix: string | null = PREFIX) =>
  makeFakeBackend({ id: "odyssey", bridgeToolPrefix: prefix });

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("the registry", () => {
  test("carries each backend's own prefix to the roster", async () => {
    const registry = createStaticBackendRegistry(
      [odyssey(), makeFakeBackend({ id: "claude" }), makeFakeBackend({ id: "pi" })],
      "claude",
    );
    const info = await registry.getBackendsInfo();
    expect(
      Object.fromEntries(
        Object.entries(info).map(([id, { bridgeToolPrefix }]) => [id, bridgeToolPrefix]),
      ),
    ).toEqual({ odyssey: PREFIX, claude: "mcp__brain-ui__", pi: "" });
    expect(
      (await createStaticBackendRegistry([odyssey(null)]).getBackendsInfo()).odyssey!
        .bridgeToolPrefix,
      "NO_BRIDGE_TOOLS_IS_DECLARED",
    ).toBeNull();
  });

  const invalid: [string, unknown, string][] = [
    ["missing", undefined, "is missing"],
    ["not a string", 7, "must be a string or null"],
    ["not tool-name characters", "odyssey.", "must be at most 64"],
  ];
  for (const [label, prefix, reason] of invalid) {
    test(`refuses an injected backend whose prefix is ${label}, naming it`, () => {
      const backend = { ...odyssey(), bridgeToolPrefix: prefix } as unknown as AgentBackend;
      expect(() => createStaticBackendRegistry([backend])).toThrow(
        `Backend "odyssey": bridgeToolPrefix ${reason}`,
      );
    });

    test(`refuses a discovered backend whose prefix is ${label}, naming it`, async () => {
      const brain = registryBrainFixture();
      cleanups.push(() => brain.cleanup());
      const config = resolveServerConfig({ NODE_ENV: "test", BRAIN_PATH: brain.root });
      const real = backendModule.resolveFromEnv;
      const spy = spyOn(backendModule, "resolveFromEnv").mockImplementation(async (context) => {
        const resolution = await real(context);
        if (!resolution.ok) return resolution;
        const backend = { ...resolution.value.backend, bridgeToolPrefix: prefix };
        return { ok: true, value: { ...resolution.value, backend: backend as AgentBackend } };
      });
      cleanups.push(() => spy.mockRestore());
      const registry = createBackendRegistry({ brainPath: config.brainPath, agent: config.agent });
      await expect(registry.getBackends()).rejects.toThrow(
        `Backend "claude": bridgeToolPrefix ${reason}`,
      );
    });
  }
});

test("only a declared custom prefix is translated, and only before a whole bridge tool name", () => {
  expect(hostToolName("odyssey_web_search", PREFIX)).toBe("web_search");
  for (const [name, prefix] of [
    ["odyssey_web_search", ""],
    ["odyssey_web_search", null],
    ["odyssey_web_search", "mcp__brain-ui__"],
    ["odyssey_web_searches", PREFIX],
    ["other_odyssey_web_search", PREFIX],
    ["mcp__brain-ui__web_search", "mcp__brain-ui__"],
  ] as const)
    expect(hostToolName(name, prefix), `${name} under ${prefix}`).toBe(name);
});

function turnFixture(bridge: Partial<MakeBridgeOptions> = {}, hostOptions: object = {}) {
  const db = createUiDb(":memory:");
  const frames: ServerMessage[] = [];
  const host = new WsHost({
    registry: createStaticBackendRegistry([odyssey()]),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: () => true,
    ...hostOptions,
  });
  host.clients.add({ send: (text) => void frames.push(JSON.parse(text)) }, "odysseus");
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const observed: ServerMessage[] = [];
  const turn = {
    turnId: "raft-turn",
    requestId: "raft-request",
    principalId: "odysseus",
    authorization,
    startedAt: 1,
    sessionId: null,
    abortController: new AbortController(),
    queue: [],
    work: { posture: "interactive", observe: (frame: ServerMessage) => void observed.push(frame) },
  } as unknown as RunningTurn;
  const store = createActivityStore(db, { writer: "third-backend" });
  const recorder = createTurnRecorder({ store }, { turnId: "raft-turn", sessionId: "ithaca" });
  const ctx = createBridgeContext(host, turn, {
    promptText: "Read Penelope's mail",
    backendId: "odyssey",
    bridgeToolPrefix: PREFIX,
    recorder,
    ...bridge,
  });
  cleanups.push(() => {
    authorization.release();
    host.close();
    db.close();
  });
  return { db, ctx, frames, observed };
}

test("a Google call keeps no mail in Activity and marks the voice chat, under the backend's own name", () => {
  const f = turnFixture();
  const { emit } = createEmission(f.ctx, createTurnTranscript(f.ctx), {
    promptText: "Read Penelope's mail",
  });
  const toolName = `${PREFIX}brain_google_gmail_search`;
  emit({ type: "tool_use_start", toolUseId: "loom", toolName });
  emit({
    type: "tool_use_complete",
    toolUseId: "loom",
    toolName,
    input: { operation: "gmail.search", query: "BRONZE-OWL-IN" },
  });
  emit({ type: "tool_result", toolUseId: "loom", output: "BRONZE-OWL-OUT", isError: false });

  const events = f.db.query("SELECT payload FROM activity_events").all() as { payload: string }[];
  expect(events.length).toBeGreaterThan(0);
  expect(JSON.stringify(events), "THIRD_BACKEND_GOOGLE_PAYLOAD_NOT_STORED").not.toContain(
    "BRONZE-OWL",
  );
  expect(f.observed.flatMap((frame) => ("toolName" in frame ? [frame.toolName] : []))).toEqual([
    "brain_google_gmail_search",
    "brain_google_gmail_search",
  ]);
  expect(
    f.frames.flatMap((frame) => ("toolName" in frame ? [frame.toolName] : [])),
    "CLIENT_KEEPS_BACKEND_SPELLING",
  ).toEqual([toolName, toolName]);
});

test("a policy proposal reaches the host validator only under the declared name", async () => {
  const proposed: string[] = [];
  const f = turnFixture();
  const permissions = createPermissions(
    f.ctx,
    () =>
      ({
        proposePolicyChange: async (id: string) => {
          proposed.push(id);
          return { state: "declined", message: "Declined." };
        },
      }) as never,
  );
  const ask = (toolUseId: string, toolName: string): Promise<PermissionDecision> =>
    permissions.requestPermission({ toolUseId, toolName, input: {}, kind: "tool" } as never);
  await ask("declared", `${PREFIX}propose_policy_change`);
  expect(proposed, "DECLARED_NAME_IS_THE_PROPOSAL").toEqual(["declared"]);
  // Another backend's spelling is some other tool here: an ordinary card.
  void ask("foreign", "mcp__brain-ui__propose_policy_change").catch(() => {});
  await Bun.sleep(0);
  expect(proposed, "FOREIGN_NAME_IS_NOT").toEqual(["declared"]);
  expect(f.frames.find((frame) => frame.type === "tool_approval_request")).toMatchObject({
    toolUseId: "foreign",
  });
});

test("the safety collector records a host web search as external input", async () => {
  const f = await safetyHistoryFixture();
  cleanups.push(() => f.close());
  const records = () =>
    f.db.query("SELECT kind, payload FROM safety_records ORDER BY rowid").all() as {
      kind: string;
      payload: string;
    }[];
  const collect = (bridgeToolPrefix: string) =>
    createSafetyCollector(f.db, f.writes, {
      turnId: "voyage",
      bindingId: f.bindingId,
      backendId: "odyssey",
      bridgeToolPrefix,
      sessionId: () => "ithaca",
      shellProxied: () => true,
      signal: new AbortController().signal,
    });
  const collector = collect(PREFIX);
  const before = records().length;
  collector.admitting?.("winds", `${PREFIX}web_search`);
  await collector.begin("winds", `${PREFIX}web_search`, { query: "etesian winds" });
  await collector.allowed?.("winds");
  await collector.result("winds", `${PREFIX}web_search`, "North by north-east.", true);
  const occurrences = records()
    .slice(before)
    .filter((record) => record.kind === "occurrence")
    .map((record) => JSON.parse(record.payload));
  expect(occurrences, "THIRD_BACKEND_WEB_SEARCH_TAINTS").toHaveLength(1);
  expect(occurrences[0]).toMatchObject({ source: "web_search", tool: "web_search" });
});

const history = (name: string, output: string): SessionHistoryMessage[] => [
  { role: "user", content: "What did Penelope write?", toolCalls: [] },
  {
    role: "assistant",
    content: "She wrote.",
    toolCalls: [{ id: "loom", name, input: {}, output, isError: false }],
  },
];

test("replayed history is classified under the owning backend's prefix, and unchanged for the client", () => {
  const messages = history(`${PREFIX}brain_google_gmail_read`, "{}");
  expect(firstGoogleMessage(hostToolHistory(messages, PREFIX)), "OWN_PREFIX").toBe(1);
  expect(firstGoogleMessage(hostToolHistory(messages, "")), "ANOTHER_BACKENDS_PREFIX").toBe(-1);
  expect(messages[1]!.toolCalls[0]!.name).toBe(`${PREFIX}brain_google_gmail_read`);
  expect(hostToolHistory(messages, "mcp__brain-ui__"), "FIRST_PARTY_UNTOUCHED").toBe(messages);
});

test("an approved inbox operation is admitted only under the prefix its backend declares", () => {
  const operation = (toolName: string) => ({
    toolName,
    input: {
      operation: "write",
      path: "notes/raft.md",
      expectedBaseHash: null,
      content: "Lash the mast.\n",
    },
    targetPath: "notes/raft.md",
  });
  const declared = operation(`${PREFIX}write_file`);
  expect(inboxOperationAllowed("", operation("write_file"))).toBe(true);
  expect(inboxOperationAllowed(PREFIX, declared)).toBe(true);
  expect(inboxOperationAllowed("", declared)).toBe(false);
  expect(inboxOperationAllowed(null, operation("write_file"))).toBe(false);
});
