/** #4401: a request refused while it waits for a result's observation is answered after its own record. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { startInferenceRelay } from "@schlessera/brain-host-runtime/internal";
import { registerFixtureSocket } from "../../../scripts/test-network-guard";
import type { GovernanceEventInput } from "../src/governance/events.js";
import { prepareTurnEgress } from "../src/brain/turn-egress.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { createTestUiDb } from "./helpers/seed-ui-db.js";

/** One turn's real egress and relay, whose waiting request the observation refuses. */
async function refusal(record: (commit: () => Promise<unknown>) => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-refusal-"));
  const db = createTestUiDb(join(root, "ui.db")),
    writes = createGovernanceWrites(db),
    controller = new AbortController();
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId: crypto.randomUUID(),
    sessionId: null,
    principalId: "odysseus",
    backendId: "claude",
    at: 0,
  });
  await writes.safetyReady("voyage", "claude", 1);
  const submitted = Promise.withResolvers<void>();
  const proxy = await prepareTurnEgress({
    policy: resolveGovernancePolicy({ schema_version: 1 }),
    bridge: {},
    controller,
    turnId: "voyage",
    sessionId: () => null,
    model: () => null,
    profile: "governed",
    origin: "interactive",
    governanceDb: db,
    governanceWrites: writes,
    resultHold: {
      paused: () => undefined,
      dispatching: () => Promise.reject(new Error("the observation failed")),
      answering() {},
    },
    record(event: GovernanceEventInput) {
      if (event.kind !== "egress_connection") return writes.record(event);
      submitted.resolve();
      return record(() => Promise.resolve(writes.record(event)));
    },
  } as unknown as Parameters<typeof prepareTurnEgress>[0]);
  let sent = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      sent++;
      return new Response("Penelope answers");
    },
  });
  const relay = startInferenceRelay({
    upstream: upstream.url.origin,
    routes: ["/v1/messages"],
    credentials: {},
    egress: proxy,
  });
  const revokeSocket = registerFixtureSocket(relay.socketPath);
  let answered = false;
  const answer = fetch("http://127.0.0.1/v1/messages", {
    unix: relay.socketPath,
    method: "POST",
    body: "{}",
  }).then((response) => {
    answered = true;
    return response;
  });
  return {
    controller,
    proxy,
    answer,
    submitted: submitted.promise,
    answered: () => answered,
    sent: () => sent,
    rows: () =>
      db
        .query("SELECT payload FROM governance_events WHERE kind='egress_connection'")
        .all()
        .map((row) => JSON.parse((row as { payload: string }).payload)),
    async close() {
      revokeSocket();
      relay.stop();
      proxy.stop();
      await upstream.stop(true);
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("the refusal is withheld until its record has committed", async () => {
  const gate = Promise.withResolvers<void>();
  const f = await refusal((commit) => gate.promise.then(commit));
  try {
    await f.submitted;
    await Bun.sleep(100);
    expect(f.rows()).toHaveLength(0);
    expect(f.answered(), "WITHHELD_WHILE_THE_RECORD_IS_PENDING").toBe(false);
    gate.resolve();
    expect((await f.answer).status).toBe(503);
    expect(f.rows(), "RECORDED_BEFORE_THE_ANSWER").toMatchObject([
      { outcome: "denied", reason: "egress_unavailable" },
    ]);
    expect(f.sent()).toBe(0);
  } finally {
    gate.resolve();
    await f.close();
  }
});

test("a refusal whose record fails stops the turn", async () => {
  const f = await refusal(() => Promise.reject(new Error("the ledger is full")));
  try {
    const response = await f.answer;
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(f.controller.signal.aborted, "A_FAILED_RECORD_STOPS_THE_TURN").toBe(true);
    expect(f.proxy.recordingFailure()).toBeDefined();
    expect(f.sent()).toBe(0);
  } finally {
    await f.close();
  }
});
