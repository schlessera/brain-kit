/**
 * #5690: after a turn the host stopped, the owner cancelled or the host relay
 * refused, the chat's next turn request carries one host note, worded by
 * cause, exactly once. A turn that ends any other way (completed, an ask that
 * deferred its answer included) leaves none. Real turns through `runSession`
 * and the real stop paths (`stopTurnForHost`, the coordinator's cancel).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { stopTurnForHost } from "../src/ws/host-stop";
import { WsHost } from "../src/ws/host";
import { runSession } from "../src/ws/run-session";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { OWNER_CANCEL_NOTE } from "../src/ws/stop-note";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { makeFakeBackend } from "./helpers/fake-backend";
import { testAuthorization } from "./helpers/principal";

/** What the Claude runtime writes into a tool it interrupts. */
const RUNTIME_REFUSAL =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const SESSION = "ithaca";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type Ending = "host_stop" | "owner_cancel" | "host_refused" | "completed" | "ask_deferred";

/** A chat whose turns end, one by one, as `endings` says, recording what each turn request carried. */
async function chat(endings: Ending[]) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-stop-note-")),
    db = createUiDb(join(root, "ui.db"));
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const store = createActivityStore(db);
  const requests: Array<Pick<StartTurnRequest, "hostNote" | "sessionId">> = [];
  let host!: WsHost;
  const waitForStop = (signal: AbortSignal) =>
    signal.aborted
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => {
          // Watchdog only: each stop below aborts synchronously.
          const watchdog = setTimeout(
            () => reject(new Error("the turn was never stopped")),
            watchdogMs(10_000),
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(watchdog);
              resolve();
            },
            { once: true },
          );
        });
  const backend = makeFakeBackend({
    id: "claude",
    capabilities: { askUser: true },
    async startTurn(request) {
      const { bridge, signal } = request;
      requests.push({
        ...(request.hostNote !== undefined ? { hostNote: request.hostNote } : {}),
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      });
      const ending = endings[requests.length - 1]!;
      bridge.emit({
        type: "session_info",
        sessionId: SESSION,
        isNew: requests.length === 1,
      });
      const result = (outcome: "success" | "cancelled" | "error", extra = {}) =>
        bridge.emit({
          type: "result",
          sessionId: SESSION,
          outcome,
          isError: outcome === "error",
          durationMs: 1,
          numTurns: 1,
          ...extra,
        });
      if (ending === "completed") return result("success");
      if (ending === "ask_deferred") {
        bridge.emit({
          type: "tool_use_start",
          toolUseId: "ask",
          toolName: "ask_user",
        });
        bridge.emit({
          type: "tool_result",
          toolUseId: "ask",
          output:
            "The question is shown to the user. Their answer will arrive as their next message.",
          isError: false,
        });
        return result("success");
      }
      if (ending === "host_refused") {
        bridge.emit({
          type: "tool_use_start",
          toolUseId: "chart",
          toolName: "Read",
        });
        bridge.emit({
          type: "tool_result",
          toolUseId: "chart",
          output: "Ithaca",
          isError: false,
        });
        return result("error", {
          failure: {
            errorClass: FIRST_PARTY_FAILURE_CLASSES.host_refused,
            status: 403,
            message: "The host refused this model request.",
          },
        });
      }
      bridge.emit({
        type: "tool_use_start",
        toolUseId: "chart",
        toolName: "Read",
      });
      bridge.emit({
        type: "tool_result",
        toolUseId: "chart",
        output: "Ithaca",
        isError: false,
      });
      bridge.emit({
        type: "tool_use_start",
        toolUseId: "loom",
        toolName: "Bash",
      });
      bridge.emit({
        type: "tool_use_start",
        toolUseId: "fetch",
        toolName: "WebFetch",
      });
      const turn = host.coordinator.bySession.get(SESSION)!;
      if (ending === "host_stop")
        stopTurnForHost(
          host,
          turn,
          turn.turnId,
          turn.abortController,
          "change_journal",
          new Error("fixture journal failure"),
        );
      else {
        // The owner's Stop, as the cancel handler sends it.
        host.coordinator.recordCancellation(turn, principal.id);
        host.coordinator.cancelTurn(turn, "Cancelled by user");
      }
      await waitForStop(signal);
      for (const toolUseId of ["loom", "fetch"])
        bridge.emit({
          type: "tool_result",
          toolUseId,
          output: RUNTIME_REFUSAL,
          isError: true,
        });
      bridge.emit({ type: "status", status: "cancelled" });
      result("cancelled");
    },
  });
  host = new WsHost({
    registry: createStaticBackendRegistry([backend], "claude"),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: (id) => id === principal.id,
    turnTimeoutMs: 30_000,
    activity: { store, stream: createActivityStream(store) },
  });
  cleanups.push(
    () => {
      rmSync(root, { recursive: true, force: true });
    },
    () => db.close(),
    () => host.close(),
  );
  host.clients.add({ send() {} }, principal.id);
  for (let index = 0; index < endings.length; index++)
    await runSession(host, {
      authorization: testAuthorization(principal.id),
      text: `Order ${index + 1}`,
      attachments: [],
      ...(index > 0 ? { sessionId: SESSION } : {}),
    });
  return requests;
}

const HOST_DISCLAIMER =
  "The owner did not refuse anything and no credential failed: tool results or errors in that turn that say the user does not want an action, or that authentication failed, came from the host.";

test("after a host stop the next turn carries the host note once, naming the cause and interrupted calls", async () => {
  const requests = await chat(["host_stop", "completed", "completed"]);
  expect(requests[0]!.hostNote, "FIRST_TURN_HAS_NO_NOTE").toBeUndefined();
  expect(requests[1], "NEXT_TURN_CARRIES_HOST_NOTE").toEqual({
    sessionId: SESSION,
    hostNote: `The host stopped the previous turn because the turn's changes could not be recorded. Interrupted tool calls: Bash, WebFetch. ${HOST_DISCLAIMER}`,
  });
  expect(requests[2]!.hostNote, "NOTE_DELIVERED_EXACTLY_ONCE").toBeUndefined();
});

test("after the owner's cancel the next turn uses the owner-cancel wording", async () => {
  const requests = await chat(["owner_cancel", "completed"]);
  expect(requests[1]!.hostNote, "OWNER_CANCEL_WORDING").toBe(OWNER_CANCEL_NOTE);
  expect(requests[1]!.hostNote).not.toContain("did not refuse");
});

test("after the host relay refused the turn's model request the next turn says so", async () => {
  const requests = await chat(["host_refused", "completed"]);
  expect(requests[1]!.hostNote, "HOST_REFUSAL_WORDING").toBe(
    `The host's inference relay refused the previous turn's model request. ${HOST_DISCLAIMER}`,
  );
});

test("a turn that ends normally, or because an ask deferred its answer, leaves no note", async () => {
  const requests = await chat(["completed", "ask_deferred", "completed"]);
  expect(
    requests.map((request) => request.hostNote),
    "NO_NOTE_WITHOUT_A_STOP",
  ).toEqual([undefined, undefined, undefined]);
});
