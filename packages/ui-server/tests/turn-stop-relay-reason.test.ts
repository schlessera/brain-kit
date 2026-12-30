/**
 * #5690 review F1: a model request made after its turn ended (the host aborted
 * it, or the owner cancelled it) is refused as that stop through the host's
 * real turn egress, session binding included, never as a change of safety.
 * A principal revoked during a live turn still refuses as `safety_changed`.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import {
  startInferenceRelay,
  type InferenceRelayEvent,
} from "@schlessera/brain-host-runtime/internal";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter } from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { makeBridge } from "../src/ws/bridge";
import { WsHost } from "../src/ws/host";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { makeFakeBackend } from "./helpers/fake-backend";
import { prepareTurnEgress } from "../src/brain/turn-egress";
import type { RunningTurn } from "../src/ws/turns";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type Ending = "aborted" | "cancelled" | "revoked";

/** A Google history gate that refuses every request: the chat holds results the owner has not confirmed. */
const unconfirmedGate = {
  admit: async () => "training_unconfirmed",
  holds: () => "training_unconfirmed",
};

async function requestAfter(ending: Ending | "live", gate?: typeof unconfirmedGate) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-turn-stop-relay-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  const store = createActivityStore(db, { writer: "odysseus" });
  let authorized = true;
  const host = new WsHost({
    brainPath: root,
    catalog: createSessionCatalog(() => db, undefined, undefined, {
      writer,
      governance: writes,
      pricing: { resolve: () => null },
      store,
    }),
    registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
    isPrincipalAuthorized: () => authorized,
    activity: {
      store,
      stream: createActivityStream(store),
      governanceDb: db,
      governanceWrites: writes,
    },
  });
  let hits = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return Response.json({ content: [] });
    },
  });
  cleanups.push(
    () => {
      rmSync(root, { recursive: true, force: true });
    },
    () => db.close(),
    () => writer.close(),
    () => host.close(),
    () => upstream.stop(true),
  );
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const controller = new AbortController();
  const turn = {
    turnId: "voyage",
    requestId: "voyage-request",
    principalId: "odysseus",
    authorization,
    sessionId: null,
    startedAt: Date.now(),
    abortController: controller,
    cancelled: false,
    queue: [],
  } as unknown as RunningTurn;
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId: crypto.randomUUID(),
    sessionId: null,
    principalId: "odysseus",
    backendId: "claude",
    at: 0,
  });
  await writes.safetyReady("voyage", "claude", 1);
  const bridge = await makeBridge(host, turn, {
    backendId: "claude",
    bridgeToolPrefix: "mcp__brain-ui__",
    promptText: "Plan the return to Ithaca.",
  });
  const records: Array<{ reason?: string; outcome?: string; inference?: boolean }> = [];
  const proxy = await prepareTurnEgress({
    policy: resolveGovernancePolicy({ schema_version: 1 }),
    bridge,
    controller,
    cancelled: () => turn.cancelled,
    ...(gate ? { inferenceAdmission: gate } : {}),
    turnId: "voyage",
    sessionId: () => turn.sessionId,
    model: () => null,
    profile: "governed",
    origin: "interactive",
    governanceDb: db,
    governanceWrites: writes,
    record: (event) => {
      if (event.kind === "egress_connection")
        records.push(event.payload as (typeof records)[number]);
      return writes.record(event);
    },
  });
  const events: InferenceRelayEvent[] = [];
  const relay = startInferenceRelay({
    upstream: upstream.url.origin,
    routes: ["/v1/messages"],
    credentials: { "x-api-key": "odysseus-host-key" },
    egress: proxy,
    observe: (event) => events.push(event),
  });
  cleanups.push(async () => {
    await relay.stop();
    proxy.stop();
  });
  // The owner's Stop sets the flag before the signal fires (`cancelTurn`); the host aborts it.
  if (ending === "aborted") controller.abort();
  else if (ending === "cancelled") turn.cancelled = true;
  else if (ending === "revoked") authorized = false;
  const body = JSON.stringify({ model: "odysseus-model", messages: [] });
  const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const outgoing = request(
      {
        socketPath: relay.socketPath,
        method: "POST",
        path: "/v1/messages",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.once("end", () => resolve({ status: res.statusCode!, body: data }));
        res.once("error", reject);
      },
    );
    outgoing.once("error", reject);
    outgoing.end(body);
  });
  await proxy.settled();
  return { answer, event: events.at(-1), record: records.at(-1), hits };
}

for (const ending of ["aborted", "cancelled"] as const)
  test(`a model request after the turn was ${ending} is refused as the stop through the host's turn egress`, async () => {
    const { answer, event, record, hits } = await requestAfter(ending);
    expect(event?.denialReason, "HOST_EGRESS_NAMES_THE_STOP").toBe("turn_cancelled");
    expect(record, "EGRESS_RECORD_NAMES_THE_STOP").toMatchObject({
      outcome: "cancelled",
      reason: "turn_cancelled",
    });
    expect(answer.status).toBe(499);
    expect(answer.body).toContain("Inference request cancelled");
    expect(hits).toBe(0);
  });

test("a principal revoked during a live turn still refuses its model request as a safety change", async () => {
  const { answer, event, hits } = await requestAfter("revoked");
  expect(event?.denialReason, "LIVE_REVOCATION_KEEPS_SAFETY_CHANGED").toBe("safety_changed");
  expect(answer.status).toBe(403);
  expect(hits).toBe(0);
});

// Review round 2 on #6403: the Google history gate runs before the proxy's own admission, so an ended turn in a chat
// awaiting a Google confirmation is still refused as its stop.
for (const ending of ["aborted", "cancelled"] as const)
  test(`a model request after the turn was ${ending} is refused as the stop before the Google history gate`, async () => {
    const { answer, event, hits } = await requestAfter(ending, unconfirmedGate);
    expect(event?.denialReason, "STOP_BEFORE_GOOGLE_GATE").toBe("turn_cancelled");
    expect(answer.status).toBe(499);
    expect(hits).toBe(0);
  });

test("a live turn's Google history gate still refuses with its own reason", async () => {
  const { answer, event, hits } = await requestAfter("live", unconfirmedGate);
  expect(event?.denialReason, "LIVE_GOOGLE_GATE_KEEPS_ITS_REASON").toBe("training_unconfirmed");
  expect(answer.status).toBe(403);
  expect(hits).toBe(0);
});
