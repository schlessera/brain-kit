/**
 * A turn's secret relay as `prepareRelayedEgress` composes it (#5703): an
 * interactive governed turn gets one, linked beside its proxy and reading the
 * host store; a voice turn, and a host with no store, get none.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import * as hostRuntime from "@schlessera/brain-host-runtime/internal";
import { SECRET_RELAY_SOCKET_NAME } from "@schlessera/brain-host-runtime/internal";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { createUiDb } from "../src/db/client.js";
import { createTurnBudgets } from "../src/brain/turn-budgets.js";
import { prepareRelayedEgress } from "../src/ws/session-run/backend-entry.js";
import type { TurnBudget } from "../src/ws/session-run/budget.js";
import type { TurnRun } from "../src/ws/session-run/types.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import * as binding from "../src/ws/bridge-session-binding.js";

let brain: string;
beforeAll(() => {
  brain = mkdtempSync(join(tmpdir(), "brain-secret-relay-turn-"));
});
afterAll(() => rmSync(brain, { recursive: true, force: true }));

const SENTINEL = "odysseus-sentinel-card-2d7e91b4";
const BOUND = "https://127.0.0.1:9";
const cards: unknown[] = [];
const bridge = {
  emit() {},
  activity() {},
  // The owner allows the taint narrowing's Network card and declines the outward card.
  requestPermission: async (request: { description?: string }) => {
    cards.push(request);
    return request.description?.includes("with secret")
      ? { behavior: "deny", message: "declined" }
      : { behavior: "allow" };
  },
  inputSafety: {
    ready: async () => {},
    begin: async () => {},
    result: async () => {},
    refused: async () => {},
  },
} as unknown as BackendBridge;

/** One governed turn prepared as production prepares it. */
async function prepared(origin: "interactive" | "voice", withStore: boolean, owner = true) {
  const store = createUiDb(":memory:");
  const policy = resolveGovernancePolicy({ schema_version: 1 });
  const ledger = createTurnBudgets(store, { resolve: () => null });
  await ledger.begin("turn-ithaca", "session-ithaca", policy);
  const lookups: string[] = [];
  const logs: Array<{
    severityText?: string;
    body?: unknown;
    attributes?: Record<string, unknown>;
  }> = [];
  const run = {
    host: {
      brainPath: brain,
      log: { emit: (record: (typeof logs)[number]) => logs.push(record) },
      coordinator: { handoffLinks: new Map() },
      catalog: { unlinkedHandoff: () => false },
      activity: { governanceDb: store, governance: () => {} },
      budgets: { ...ledger, observeProvider: ledger.observeProvider.bind(ledger) },
      ...(withStore
        ? {
            secretRelay: {
              store: {
                relaySecret: async (name: string) => {
                  lookups.push(name);
                  return name === "ITHACA_KEY"
                    ? { value: SENTINEL, origins: [BOUND], placement: "bearer" as const }
                    : undefined;
                },
              },
              allowRanges: () => ["127.0.0.0/8"],
              owner: (principalId: string) => owner && principalId === "odysseus",
            },
          }
        : {}),
    },
    turn: { turnId: "turn-ithaca", sessionId: "session-ithaca", principalId: "odysseus" },
    resumeId: "session-ithaca",
    slot: { firstTurnId: "turn-first", initial: {} },
    backend: makeFakeBackend({ id: "claude" }),
    abortController: new AbortController(),
    stops: {},
    origin,
    mainModel: "claude-haiku-4-5",
    held: {
      governedHold: { sandbox: { profile: "governed" }, policy: { hash: "a".repeat(64), policy } },
    },
  } as unknown as TurnRun;
  const budget = { write() {}, warn() {}, unavailable() {} } as unknown as TurnBudget;
  await prepareRelayedEgress(run, bridge, budget);
  const egress = run.held.turnEgress!;
  return {
    run,
    lookups,
    logs,
    linked: lstatSync(join(egress.dir, SECRET_RELAY_SOCKET_NAME), { throwIfNoEntry: false }),
    async stop() {
      await Promise.all([run.held.providerRelay?.stop(), run.held.secretRelay?.stop()]);
      egress.stop();
      await egress.settled();
    },
  };
}

function named(
  socketPath: string,
  name: string,
  origin = "https://api.ithaca.invalid",
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const child = request(
      {
        socketPath,
        path: "/v1/ships",
        headers: { "x-brain-secret": name, "x-brain-secret-origin": origin },
      },
      (response) => {
        let body = "";
        response.on("data", (bytes) => (body += bytes));
        response.once("end", () => resolve({ status: response.statusCode!, body }));
        response.once("error", reject);
      },
    );
    child.once("error", reject);
    child.end();
  });
}

describe("a turn's secret relay", () => {
  test("an interactive governed turn gets one, linked beside its proxy, reading the host store", async () => {
    const t = await prepared("interactive", true);
    try {
      expect(t.run.held.secretRelay, "INTERACTIVE_TURN_HAS_SECRET_RELAY").toBeDefined();
      expect(t.linked?.isSocket(), "SECRET_RELAY_LINKED_BESIDE_PROXY").toBe(true);
      const answer = await named(t.run.held.secretRelay!.socketPath, "ITHACA_HARBOUR");
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.body).error.reason).toBe("secret_unavailable");
      expect(t.lookups, "RELAY_READS_HOST_STORE").toEqual(["ITHACA_HARBOUR"]);
      // A refusal before admission is kept in the host log with its cause, naming no value.
      expect(t.logs, "PRE_ADMISSION_REFUSAL_LOGGED").toEqual([
        expect.objectContaining({
          severityText: "WARN",
          attributes: expect.objectContaining({
            "secret.reason": "secret_unavailable",
            "secret.name": "ITHACA_HARBOUR",
            "turn.id": "turn-ithaca",
          }),
        }),
      ]);
    } finally {
      await t.stop();
    }
  });

  test("each request asks on an outward card that names the secret, never its value", async () => {
    const t = await prepared("interactive", true);
    cards.length = 0;
    try {
      const answer = await named(t.run.held.secretRelay!.socketPath, "ITHACA_KEY", BOUND);
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.body).error.reason, "DECLINED_CARD_REFUSES").toBe(
        "outward_not_approved",
      );
      const outward = cards.filter((card) =>
        String((card as { description?: string }).description).includes("with secret"),
      );
      expect(outward).toHaveLength(1);
      expect(outward[0], "OUTWARD_CARD_NAMES_SECRET").toMatchObject({
        toolName: "Network",
        description: "GET to 127.0.0.1:9 with secret ITHACA_KEY",
        input: { host: "127.0.0.1", port: 9, method: "GET", secret: "ITHACA_KEY" },
      });
      expect(JSON.stringify(cards), "OUTWARD_CARD_HOLDS_NO_VALUE").not.toContain(SENTINEL);
      expect(JSON.stringify(t.logs), "REFUSAL_LOG_HOLDS_NO_VALUE").not.toContain(SENTINEL);
      expect(t.logs.map((record) => record.attributes?.["secret.cause"])).toContain(
        "outward_not_approved",
      );
    } finally {
      await t.stop();
    }
  });

  test("a secret request waits for the turn's session binding, and an unsettled one refuses before any card", async () => {
    const t = await prepared("interactive", true);
    cards.length = 0;
    const settle = spyOn(binding, "settleTurnSessionBinding").mockResolvedValue(
      "session_binding_unavailable",
    );
    try {
      const answer = await named(t.run.held.secretRelay!.socketPath, "ITHACA_KEY", BOUND);
      expect(answer.status).toBe(503);
      expect(JSON.parse(answer.body).error).toMatchObject({
        reason: "egress_refused",
        message: "Secret relay egress unavailable",
      });
      expect(settle, "SECRET_REQUEST_JOINS_SESSION_BINDING").toHaveBeenCalled();
      expect(cards, "NO_CARD_BEFORE_BINDING").toEqual([]);
    } finally {
      settle.mockRestore();
      await t.stop();
    }
  });

  test("a relay that cannot start leaves the turn running without one, and says why in the host log", async () => {
    const start = spyOn(hostRuntime, "startSecretRelay").mockImplementation(() => {
      throw new Error("Odysseus fixture: no socket directory");
    });
    let t: Awaited<ReturnType<typeof prepared>> | undefined;
    try {
      t = await prepared("interactive", true);
      expect(start).toHaveBeenCalled();
      expect(t.run.held.secretRelay).toBeUndefined();
      expect(t.run.held.turnEgress, "TURN_RUNS_WITHOUT_RELAY").toBeDefined();
      expect(t.logs, "RELAY_START_FAILURE_LOGGED").toContainEqual(
        expect.objectContaining({
          severityText: "WARN",
          body: "secret relay unavailable for this turn; its skills cannot reach host secrets",
          attributes: expect.objectContaining({
            "error.message": "Odysseus fixture: no socket directory",
          }),
        }),
      );
    } finally {
      start.mockRestore();
      await t?.stop();
    }
  });

  test("a voice turn, a host without a store and a non-owner's turn get no secret relay", async () => {
    for (const [origin, withStore, owner] of [
      ["voice", true, true],
      ["interactive", false, true],
      // A proxy user's or a delegated agent's turn: the owner's secrets are not theirs to use.
      ["interactive", true, false],
    ] as const) {
      const t = await prepared(origin, withStore, owner);
      try {
        expect(
          t.run.held.secretRelay,
          `NO_SECRET_RELAY ${origin} ${withStore} ${owner}`,
        ).toBeUndefined();
        expect(t.linked).toBeUndefined();
      } finally {
        await t.stop();
      }
    }
  });
});
