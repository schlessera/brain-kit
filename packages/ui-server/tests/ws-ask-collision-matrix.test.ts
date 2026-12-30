/** A pending request owns its ID across all four kinds and every turn (#2773). */
import { interactiveCapabilities } from "./helpers/fake-backend.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { parseClientMessage } from "@schlessera/brain-ui-sdk/schemas";
import { createWsHandlers } from "../src/ws/connection";
import type { WSContext } from "../src/ws/clients";
import { closeDb, resetForTests, setBackendForTests, testHost } from "./helpers/test-host";
import { testPrincipal } from "./helpers/principal";
import { until } from "../../../tests/helpers/until";

const KINDS = ["ask_user", "ask_user_list", "ask_user_rank", "ask_user_form"] as const;
type Kind = (typeof KINDS)[number];

const QUESTIONS = [
  {
    question: "Which road?",
    header: "Road",
    multiSelect: false,
    options: [
      { label: "Sea", description: "By ship" },
      { label: "Land", description: "On foot" },
    ],
  },
];

function ask(bridge: BackendBridge, kind: Kind): Promise<unknown> {
  switch (kind) {
    case "ask_user":
      return bridge.askUser!("ithaca", [
        {
          question: "Which road?",
          header: "Road",
          multiSelect: false,
          options: [
            { label: "Sea", description: "By ship" },
            { label: "Land", description: "On foot" },
          ],
        },
      ]);
    case "ask_user_list":
      return bridge.askUserList!("ithaca", {
        prompt: "Rate the crew",
        allowSkip: true,
        notes: false,
        scale: [{ label: "Loyal" }, { label: "Wavering" }],
        items: [{ id: "eurylochus", label: "Eurylochus" }],
      });
    case "ask_user_rank":
      return bridge.askUserRank!("ithaca", {
        prompt: "Rank the perils",
        items: [
          { id: "scylla", label: "Scylla" },
          { id: "charybdis", label: "Charybdis" },
        ],
      });
    case "ask_user_form":
      return bridge.askUserForm!("ithaca", {
        prompt: "Choose a course",
        nodes: [
          {
            id: "course",
            kind: "single",
            prompt: "Which?",
            options: [{ label: "Sea" }, { label: "Land" }],
          },
        ],
      });
  }
}

/** Two concurrent turns on the real host/connection/dispatch, each held until teardown. */
async function setup() {
  const bridges: BackendBridge[] = [];
  const backend: AgentBackend = {
    id: "fake",
    bridgeToolPrefix: "",
    capabilities: interactiveCapabilities(),
    listProfiles: () => [{ id: "default", label: "Default" }],
    async startTurn({ bridge, signal }) {
      bridge.emit({ type: "session_info", sessionId: `aeaea-${bridges.length + 1}`, isNew: true });
      bridges.push(bridge);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
    async listSessions() {
      return [];
    },
    async getHistory() {
      return [];
    },
  };
  setBackendForTests(backend);
  const host = testHost();
  const sent: ServerMessage[] = [];
  const ws: WSContext = {
    send(data) {
      sent.push(JSON.parse(data) as ServerMessage);
    },
  };
  const handlers = createWsHandlers(host, testPrincipal());
  await handlers.onOpen({} as Event, ws);
  for (const text of ["Sail for Ithaca", "Consult Tiresias"]) {
    const data = JSON.stringify({ type: "chat_message", text });
    expect(parseClientMessage(data).ok).toBe(true);
    handlers.onMessage({ data } as MessageEvent, ws);
    await Bun.sleep(0);
  }
  await until(() => bridges.length === 2);
  return {
    host,
    sent,
    bridges,
    cancel(turnId: string) {
      const data = JSON.stringify({
        type: "ask_user_cancel",
        requestId: "ithaca",
        turnId,
        reason: "Dismissed original",
      });
      expect(parseClientMessage(data).ok).toBe(true);
      handlers.onMessage({ data } as MessageEvent, ws);
    },
  };
}

describe("ask-user id collisions (#2773)", () => {
  beforeEach(() => {
    resetForTests();
    closeDb();
  });
  afterEach(() => {
    resetForTests();
    closeDb();
  });

  for (const original of KINDS) {
    for (const duplicate of KINDS) {
      for (const sameTurn of [true, false]) {
        const cell = `${duplicate} after a pending ${original} from ${sameTurn ? "the same" : "another"} turn`;
        test(`${cell}: refused and logged once`, async () => {
          const { host, sent, bridges, cancel } = await setup();
          const first = ask(bridges[0]!, original);
          first.catch(() => {});
          const pending = host.coordinator.pendingAsk("ithaca")!;
          expect(pending.kind).toBe(original);
          const frames = sent.length;
          const emit = spyOn(host.log, "emit");
          try {
            const result = ask(bridges[sameTurn ? 0 : 1]!, duplicate).then(
              () => undefined,
              (error: unknown) => error,
            );
            // An overwrite leaves the duplicate pending. Catch it immediately,
            // then await rejection through the host's async authority wrapper.
            expect(sent.slice(frames), "no duplicate frame at admission").toEqual([]);
            expect(host.coordinator.pendingAsk("ithaca")).toBe(pending);
            const refused = await result;
            expect(refused, "duplicate must reject").toBeInstanceOf(Error);
            expect((refused as Error).message).toBe("Duplicate ask-user request id");
            expect(sent.slice(frames), "a refused request sends nothing").toEqual([]);
            expect(host.coordinator.pendingAsk("ithaca")).toBe(pending);
            expect(emit.mock.calls.filter(([record]) => record.severityText === "ERROR")).toEqual([
              [
                {
                  severityText: "ERROR",
                  body: "ask-user id collision: already pending",
                  attributes: { "request.id": "ithaca" },
                },
              ],
            ]);
          } finally {
            emit.mockRestore();
          }
          cancel(pending.entry.turnId);
          await expect(first).rejects.toThrow("Dismissed original");
          expect(host.coordinator.pendingAsk("ithaca")).toBeUndefined();
        });
      }
    }
  }

  test("a deferred card still awaiting its answer owns its ID", async () => {
    const { host, sent, bridges } = await setup();
    host.askGraceMs = 0;
    const deferred = bridges[0]!.askUser!(
      "ithaca",
      [
        {
          question: "Which road?",
          header: "Road",
          multiSelect: false,
          options: [
            { label: "Sea", description: "By ship" },
            { label: "Land", description: "On foot" },
          ],
        },
      ],
      { deferrable: true },
    );
    expect(await deferred).toEqual({ deferred: true });
    const awaiting = host.coordinator.awaitingAsk("ithaca");
    expect(awaiting).toBeDefined();
    const before = sent.length;
    const duplicate = ask(bridges[1]!, "ask_user_form");
    duplicate.catch(() => {});
    expect(sent.slice(before)).toEqual([]);
    await expect(duplicate).rejects.toThrow("Duplicate ask-user request id");
    expect(host.coordinator.awaitingAsk("ithaca")).toBe(awaiting);
    expect(host.coordinator.pendingAsk("ithaca")).toBeUndefined();
  });

  for (const outcome of ["refused", "lost", "ended", "delivered"] as const) {
    for (const duplicate of KINDS) {
      test(`a deferred answer in flight keeps its ID from ${duplicate}, then ${outcome}`, async () => {
        const { host, sent, bridges, cancel } = await setup();
        host.askGraceMs = 0;
        const deferred = await bridges[0]!.askUser!("ithaca", QUESTIONS, { deferrable: true });
        expect(deferred).toEqual({ deferred: true });
        const { coordinator } = host;
        const awaiting = coordinator.awaitingAsk("ithaca")!;
        const submission = { submissionId: "sail-home", principalId: awaiting.turnPrincipalId };
        coordinator.acceptAwaitingAsk(awaiting, submission);
        expect(coordinator.awaitingAsk("ithaca")).toBeUndefined();
        const frames = sent.length;
        const emit = spyOn(host.log, "emit");
        try {
          const second = ask(bridges[1]!, duplicate);
          second.catch(() => {});
          expect(coordinator.pendingAsk("ithaca"), "IN_FLIGHT_ID").toBeUndefined();
          await expect(second).rejects.toThrow("Duplicate ask-user request id");
          expect(sent.slice(frames)).toEqual([]);
          const errors = emit.mock.calls.filter(([record]) => record.severityText === "ERROR");
          expect(errors).toHaveLength(1);
        } finally {
          emit.mockRestore();
        }
        // The refusal leaves the submission's own outcome alone.
        expect(coordinator.askOutcome("ithaca")).toMatchObject({
          state: "accepted",
          ...submission,
        });
        if (outcome === "ended") coordinator.endAwaitingAsks(awaiting.sessionId);
        if (outcome === "refused") coordinator.reinstateAwaitingAsk(awaiting);
        else if (outcome === "delivered") coordinator.lateAnswerDelivered(awaiting);
        else coordinator.lateAnswerLost(awaiting);
        const back = outcome === "refused" || outcome === "lost";
        expect(coordinator.awaitingAsk("ithaca")).toBe(back ? awaiting : undefined);
        // Settled, the ID is free again. Awaiting, it still is not.
        const third = ask(bridges[1]!, duplicate);
        third.catch(() => {});
        if (back) await expect(third).rejects.toThrow("Duplicate ask-user request id");
        else {
          const pending = coordinator.pendingAsk("ithaca")!;
          expect(pending.kind, "ID_FREE_ONCE_SETTLED").toBe(duplicate);
          cancel(pending.entry.turnId);
          await expect(third).rejects.toThrow("Dismissed original");
        }
      });
    }
  }
});
