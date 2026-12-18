import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ClientChatMessage,
  ServerMessage,
  SessionHistoryMessage,
  TurnFailure,
} from "@schlessera/brain-ui-sdk/protocol";
import { sessionPromptContext, type StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { handleClientMessage as dispatch } from "../src/ws/dispatch";
import { makeFakeBackend } from "./helpers/fake-backend";
import { testAuthorization, testPrincipal } from "./helpers/principal";
import {
  addClient,
  closeDb,
  getDb,
  handleClientMessage,
  isTurnActive,
  resetForTests,
  setBackendsForTests,
  setMaxConcurrentSessions,
  testHost,
  useTestDb,
} from "./helpers/test-host";
import { until } from "../../../tests/helpers/until";

beforeEach(() => {
  resetForTests();
  closeDb();
  useTestDb();
});
afterEach(() => {
  resetForTests();
  closeDb();
});

async function settled() {
  await until(
    () => !isTurnActive() && testHost().coordinator.startingSessions === 0,
    "turn to settle",
    1_000,
  );
}

function harness(
  failure: TurnFailure = { errorClass: "server_error", status: 500, message: "Provider failed" },
  /** Sees every turn the backend is asked to run. */
  onStart?: (request: StartTurnRequest) => void,
) {
  const calls: StartTurnRequest[] = [];
  const history: SessionHistoryMessage[] = [];
  const frames: ServerMessage[] = [];
  const ws = {
    send(raw: string) {
      frames.push(JSON.parse(raw));
    },
  };
  setBackendsForTests(
    [
      makeFakeBackend({
        id: "claude",
        capabilities: { attachments: true },
        getHistory: async () => history,
        async startTurn(request) {
          calls.push(request);
          onStart?.(request);
          request.bridge.emit({
            type: "session_info",
            sessionId: "s1",
            isNew: calls.length === 1,
            providerId: "claude",
          });
          history.push({
            role: "user",
            content: request.prompt,
            toolCalls: [],
            attachmentCount: request.attachments?.length ?? 0,
          });
          history.push({ role: "assistant", content: "Partial", toolCalls: [], failure });
          request.bridge.emit({ type: "text_delta", text: "Partial" });
          request.bridge.emit({
            type: "result",
            sessionId: "s1",
            numTurns: 1,
            durationMs: 1,
            isError: true,
            outcome: "error",
            failure,
          });
        },
      }),
    ],
    "claude",
  );
  addClient(ws);
  const original: ClientChatMessage = {
    type: "chat_message",
    text: "Describe both images",
    providerId: "claude",
    attachments: [
      { mediaType: "image/png", data: "YWJj" },
      { mediaType: "image/jpeg", data: "ZGVm" },
    ],
    client: { formFactor: "phone", locale: "en", touch: true },
    source: "voice-dictate",
    thinkingLevel: "max",
  };
  async function fail() {
    await handleClientMessage(ws, original);
    await settled();
    const result = frames.findLast((f) => f.type === "result");
    expect(result?.type).toBe("result");
    if (result?.type !== "result" || !result.retryOfTurnId)
      throw new Error("failure has no retained handle");
    return result.retryOfTurnId;
  }
  return { calls, history, frames, ws, original, fail };
}

test("Retry after reload starts one distinct turn with nonempty original images and options; repeated delivery is deduplicated", async () => {
  const h = harness();
  const failedTurnId = await h.fail();
  await handleClientMessage(h.ws, { type: "session_resume", sessionId: "s1" });
  const replay = h.frames.findLast((f) => f.type === "session_history");
  expect(replay?.type === "session_history" && replay.messages.at(-1)?.retryOfTurnId).toBe(
    failedTurnId,
  );
  expect(h.history[0]?.attachmentCount).toBe(2);
  expect(h.original.attachments).toHaveLength(2);
  expect(h.original.client).not.toEqual({});
  const request = {
    type: "retry_turn" as const,
    sessionId: "s1",
    failedTurnId,
    requestId: "retry-one",
  };
  await Promise.all([handleClientMessage(h.ws, request), handleClientMessage(h.ws, request)]);
  await settled();
  expect(h.calls).toHaveLength(2);
  expect(h.calls[1].attachments).toEqual(h.calls[0].attachments);
  expect(h.calls[1].client).toEqual(h.calls[0].client);
  expect(h.calls[0].thinkingLevel).toBe("max");
  expect(h.calls[1].thinkingLevel).toBe("max");
  expect(h.calls[1].prompt).toBe(h.calls[0].prompt);
  // #5713: the original carries the host's receipt time. #5692: the retained request keeps it, so the retry is
  // delivered late with the original's time, never its own.
  expect(typeof h.calls[0].sendTime?.at).toBe("number");
  expect(h.calls[1].sendTime?.at, "RETRY_KEEPS_ORIGINAL_SEND_TIME").toBe(h.calls[0].sendTime!.at);
  expect(h.calls[1].sendTime?.delayed?.reason).toBe("retry");
  expect(h.calls[1].profileId).toBe(h.calls[0].profileId);
  const results = h.frames.filter((f) => f.type === "result");
  expect((results[0] as { turnId?: string })?.turnId).not.toBe(
    (results[1] as { turnId?: string })?.turnId,
  );
  // Simulate a new socket losing the first acknowledgement. Status returns
  // the durable receipt without executing again or replaying prompt bytes.
  const receiptFrames: ServerMessage[] = [];
  await handleClientMessage(
    { send: (raw) => receiptFrames.push(JSON.parse(raw)) },
    { type: "retry_status", sessionId: "s1", requestId: request.requestId },
  );
  expect(receiptFrames).toEqual([
    { type: "retry_receipt", sessionId: "s1", requestId: "retry-one", state: "accepted" },
  ]);
  expect(h.calls).toHaveLength(2);
  expect(getDb().query("SELECT COUNT(*) AS n FROM retry_receipts").get()).toEqual({ n: 1 });
});

/**
 * A retry delivered hours after the original, through the stored send time (#5692's `sent_at`) and the same
 * prompt context both backends prepare their turns with (#5713). Returns what the model was sent each turn.
 */
async function retriedLater(storedSentAt: "kept" | "cleared") {
  const root = mkdtempSync(join(tmpdir(), "retry-send-time-ctx-"));
  const brain = mkdtempSync(join(tmpdir(), "retry-send-time-brain-"));
  try {
    const context = sessionPromptContext(root, brain, "s1");
    const sent: string[] = [];
    // Every turn is prepared as Claude and Pi prepare theirs, and acknowledged as received.
    const h = harness(undefined, (request) => {
      const prepared = context.prepare(
        request.prompt,
        {},
        {
          ...(request.sendTime ? { sendTime: request.sendTime } : {}),
          ...(request.client?.timeZone ? { timeZone: request.client.timeZone } : {}),
        },
      );
      context.acknowledge(prepared.id);
      sent.push(prepared.text);
    });
    h.original.client = { ...h.original.client!, timeZone: "Europe/Istanbul" };
    // Sent at 09:14 in the user's zone (+03:00) on the pinned day.
    setSystemTime(new Date("2026-07-12T06:14:00Z"));
    const failedTurnId = await h.fail();
    const stored = getDb()
      .query("SELECT sent_at FROM retry_requests WHERE session_id = 's1'")
      .get();
    expect(stored, "STORED_SEND_TIME").toEqual({ sent_at: Date.parse("2026-07-12T06:14:00Z") });
    if (storedSentAt === "cleared")
      // As a row retained before the column existed.
      getDb().query("UPDATE retry_requests SET sent_at = NULL WHERE session_id = 's1'").run();
    // Retried at 15:20 the same day.
    setSystemTime(new Date("2026-07-12T12:20:00Z"));
    await handleClientMessage(h.ws, {
      type: "retry_turn",
      sessionId: "s1",
      failedTurnId,
      requestId: `retry-later-${storedSentAt}`,
    });
    await settled();
    expect(h.calls).toHaveLength(2);
    return { calls: h.calls, sent };
  } finally {
    setSystemTime();
    rmSync(root, { recursive: true, force: true });
    rmSync(brain, { recursive: true, force: true });
  }
}

test("a retry delivered hours later tells the model its stored original send time and when it was delivered", async () => {
  const { calls, sent } = await retriedLater("kept");
  expect(sent[0]).toContain("sent: 2026-07-12 09:14 +03:00");
  expect(calls[1].sendTime, "RETRY_DELAYED_FORM").toEqual({
    at: Date.parse("2026-07-12T06:14:00Z"),
    delayed: { reason: "retry", deliveredAt: Date.parse("2026-07-12T12:20:00Z") },
  });
  expect(sent[1], "RETRY_DELAYED_LINE").toContain(
    "sent: 2026-07-12 09:14 +03:00 (delivered 15:20 after a retry)",
  );
  // The user's text is the same; only the host-context block differs.
  expect(sent[1].startsWith(calls[1].prompt)).toBe(true);
});

test("a retry of a request retained without a send time tells the model no time and invents none", async () => {
  const { calls, sent } = await retriedLater("cleared");
  expect(calls[1].sendTime, "RETRY_WITHOUT_STORED_TIME_HAS_NONE").toBeUndefined();
  expect(sent[1]).not.toContain("sent:");
  expect(sent[1]).not.toContain("No current host notice");
});

test("a later accepted input invalidates a historical handle", async () => {
  const h = harness();
  const failedTurnId = await h.fail();
  await handleClientMessage(h.ws, {
    type: "chat_message",
    sessionId: "s1",
    text: "A different input",
  });
  await settled();
  await handleClientMessage(h.ws, {
    type: "retry_turn",
    sessionId: "s1",
    failedTurnId,
    requestId: "old-turn",
  });
  expect(h.calls).toHaveLength(2);
  expect(h.frames.at(-1)).toMatchObject({ type: "retry_receipt", state: "refused" });
});

test("another principal cannot consume a retained request or read its receipt", async () => {
  const h = harness();
  const failedTurnId = await h.fail();
  const connection = {
    authorization: testAuthorization("principal-b"),
    principal: testPrincipal("principal-b"),
  };
  await dispatch(
    testHost(),
    h.ws,
    { type: "retry_turn", sessionId: "s1", failedTurnId, requestId: "other-principal" },
    connection,
  );
  expect(h.calls).toHaveLength(1);
  expect(h.frames.at(-1)).toMatchObject({ type: "retry_receipt", state: "refused" });
  await handleClientMessage(h.ws, {
    type: "retry_turn",
    sessionId: "s1",
    failedTurnId,
    requestId: "owner-retry",
  });
  await settled();
  await dispatch(
    testHost(),
    h.ws,
    { type: "retry_status", sessionId: "s1", requestId: "owner-retry" },
    connection,
  );
  expect(h.frames.at(-1)).toMatchObject({ type: "retry_receipt", state: "unknown" });
});

test("an unknown failure permits one manual retry and then omits its retry handle", async () => {
  const h = harness({ errorClass: "unknown", message: "Unclassified failure" });
  const failedTurnId = await h.fail();
  await handleClientMessage(h.ws, {
    type: "retry_turn",
    sessionId: "s1",
    failedTurnId,
    requestId: "unknown-once",
  });
  await settled();
  const result = h.frames.findLast((f) => f.type === "result");
  expect(result?.type === "result" && result.retryOfTurnId).toBeUndefined();
  expect(getDb().query("SELECT COUNT(*) AS n FROM retry_requests").get()).toEqual({ n: 0 });
});

test("a capacity refusal is queryable without losing the original request; a fresh retry recovers", async () => {
  const h = harness();
  const failedTurnId = await h.fail();
  setMaxConcurrentSessions(0);
  await handleClientMessage(h.ws, {
    type: "retry_turn",
    sessionId: "s1",
    failedTurnId,
    requestId: "capacity-refused",
  });
  expect(h.frames.at(-1)).toMatchObject({ type: "retry_receipt", state: "refused" });
  await handleClientMessage(h.ws, {
    type: "retry_status",
    sessionId: "s1",
    requestId: "capacity-refused",
  });
  expect(h.frames.at(-1)).toMatchObject({ type: "retry_receipt", state: "refused" });
  expect(h.calls).toHaveLength(1);
  setMaxConcurrentSessions(1);
  await handleClientMessage(h.ws, {
    type: "retry_turn",
    sessionId: "s1",
    failedTurnId,
    requestId: "capacity-refused",
  });
  expect(h.calls).toHaveLength(1);
  await handleClientMessage(h.ws, {
    type: "retry_turn",
    sessionId: "s1",
    failedTurnId,
    requestId: "capacity-recovered",
  });
  await settled();
  expect(h.calls).toHaveLength(2);
});

test("failed retry invalidation releases an unqueued follow-up's authorization lease", async () => {
  const gate = Promise.withResolvers<void>();
  setBackendsForTests(
    [
      makeFakeBackend({
        id: "claude",
        async startTurn(request) {
          request.bridge.emit({ type: "session_info", sessionId: "s1", isNew: true });
          await gate.promise;
          request.bridge.emit({
            type: "result",
            sessionId: "s1",
            numTurns: 1,
            durationMs: 1,
            isError: false,
          });
        },
      }),
    ],
    "claude",
  );
  const ws = { send() {} };
  await handleClientMessage(ws, { type: "chat_message", text: "First input" });
  await until(() => testHost().coordinator.bySession.has("s1"), "session s1 active", 1_000);
  expect(testHost().coordinator.bySession.has("s1")).toBe(true);
  let retained = 0,
    released = 0;
  const authorization = {
    ...testAuthorization(),
    retain: () => {
      retained++;
      return () => {
        released++;
      };
    },
  };
  const catalog = testHost().catalog;
  const clear = catalog.clearRetryRequest;
  catalog.clearRetryRequest = () => {
    throw new Error("invalidation failed");
  };
  try {
    await expect(
      dispatch(
        testHost(),
        ws,
        { type: "chat_message", sessionId: "s1", text: "Follow up" },
        { authorization, principal: testPrincipal() },
      ),
    ).rejects.toThrow("invalidation failed");
    expect(retained).toBe(1);
    expect(released).toBe(1);
    expect(testHost().coordinator.bySession.get("s1")?.queue).toHaveLength(0);
  } finally {
    catalog.clearRetryRequest = clear;
    gate.resolve();
    await settled();
  }
});
