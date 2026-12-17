import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ContextSizeObservation, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendActivityEvent } from "@schlessera/brain-ui-sdk/server";
import type { WSContext } from "../src/ws/clients";
import { makeFakeBackend } from "./helpers/fake-backend";
import {
  addClient,
  closeDb,
  getDb,
  handleClientMessage,
  removeDbFile,
  resetForTests,
  setBackendsForTests,
  testHost,
  useTestDb,
} from "./helpers/test-host";
import { sendSessionHistory } from "../src/ws/history";
import { until } from "../../../tests/helpers/until";

/**
 * The long-chat notice's host side (#5695): each settled turn records the
 * prompt-side tokens of its final main-thread request against the session's
 * own baseline, internally, and the result and history frames carry it.
 */
const TEST_DB = `/tmp/brain-ui-context-size-${process.pid}.db`;
const SESSION = "odysseus-ithaca";
const HOUR = 3_600_000;

beforeEach(() => {
  resetForTests();
  closeDb();
  removeDbFile(TEST_DB);
  useTestDb(TEST_DB);
});
afterEach(() => {
  resetForTests();
  closeDb();
  removeDbFile(TEST_DB);
});

/** One fake backend whose next turn reports `requests` as main-thread request activity. */
function harness() {
  let requests: BackendActivityEvent[] = [];
  setBackendsForTests(
    [
      makeFakeBackend({
        id: "claude",
        async startTurn(req) {
          req.bridge.emit({ type: "session_info", sessionId: SESSION, isNew: !req.sessionId });
          for (const event of requests) req.bridge.activity?.(event);
          req.bridge.emit({
            type: "result",
            sessionId: SESSION,
            numTurns: 1,
            durationMs: 1,
            isError: false,
          });
        },
      }),
    ],
    "claude",
  );
  const frames: ServerMessage[] = [];
  const ws: WSContext = {
    send: (raw) => {
      frames.push(JSON.parse(raw));
    },
  };
  addClient(ws);
  const results = () =>
    frames.filter(
      (frame): frame is Extract<ServerMessage, { type: "result" }> => frame.type === "result",
    );
  async function turn(next: BackendActivityEvent[], resume = results().length > 0) {
    requests = next;
    const before = results().length;
    await handleClientMessage(ws, {
      type: "chat_message",
      text: "Plan the next leg to Ithaca",
      attachments: [],
      ...(resume ? { sessionId: SESSION } : {}),
    });
    await until(
      () => results().length !== before && !testHost().coordinator.isTurnActive(),
      "turn result frame and idle coordinator",
      2_000,
    );
    await testHost().catalog.submitted?.();
    return results().at(-1)!;
  }
  return { turn };
}

/** What the catalog keeps: a frame's `ageMs` is stamped as it is sent. */
const withoutAge = (observation: ContextSizeObservation | undefined) => {
  const { ageMs: _sent, ...stored } = observation!;
  return stored;
};

const request = (promptTokens: number, cacheLifetimeMs?: number): BackendActivityEvent => ({
  kind: "main_request_context",
  promptTokens,
  ...(cacheLifetimeMs !== undefined ? { cacheLifetimeMs } : {}),
});

test("a multi-request turn records its last main request's tokens, not their sum, against the first turn's baseline", async () => {
  const { turn } = harness();
  const first = await turn([request(82_000, HOUR), request(120_000), request(150_000)]);
  expect(first.contextSize).toEqual({
    promptTokens: 150_000,
    baselineTokens: 82_000,
    observedAt: expect.any(Number),
    cacheLifetimeMs: HOUR,
    ageMs: 0,
  });
  const { ageMs: _sent, ...stored } = first.contextSize!;
  expect(testHost().catalog.readContextSize!(SESSION)).toEqual(stored);

  // A later turn moves the observation, never the baseline; an unreported
  // lifetime keeps the one the session last reported.
  const second = await turn([request(190_000), request(240_000)]);
  expect(second.contextSize).toMatchObject({
    promptTokens: 240_000,
    baselineTokens: 82_000,
    cacheLifetimeMs: HOUR,
  });
  expect(second.contextSize!.observedAt).toBeGreaterThanOrEqual(first.contextSize!.observedAt);
  expect(testHost().catalog.readContextSize!(SESSION)).toEqual(withoutAge(second.contextSize));

  // A turn that made no provider request settles nothing new.
  const third = await turn([]);
  expect(third.contextSize).toBeUndefined();
  expect(testHost().catalog.readContextSize!(SESSION)).toEqual(withoutAge(second.contextSize));

  const history: string[] = [];
  sendSessionHistory(
    { send: (raw) => void history.push(raw) },
    SESSION,
    [],
    undefined,
    testHost().catalog.readContextSize!(SESSION),
  );
  const replayed = JSON.parse(history[0]!).contextSize;
  expect(replayed).toEqual({ ...second.contextSize, ageMs: expect.any(Number) });
  expect(replayed.ageMs, "its age on the host's clock as it is sent").toBeGreaterThanOrEqual(0);

  closeDb();
  useTestDb(TEST_DB);
  expect(testHost().catalog.readContextSize!(SESSION), "kept across a restart").toEqual(
    withoutAge(second.contextSize),
  );
});

test("a session whose first turn made no request takes its first later request as the baseline", async () => {
  const { turn } = harness();
  expect((await turn([])).contextSize, "nothing to observe yet").toBeUndefined();
  expect(testHost().catalog.readContextSize!(SESSION)).toBeUndefined();
  const resumed = await turn([request(84_000), request(90_000)]);
  expect(resumed.contextSize).toMatchObject({ promptTokens: 90_000, baselineTokens: 84_000 });
  const later = await turn([request(400_000)]);
  expect(later.contextSize).toMatchObject({ promptTokens: 400_000, baselineTokens: 84_000 });
});

test("a session older than this record stays unknown: no baseline is invented", async () => {
  const { turn } = harness();
  await turn([]);
  // As if the session predated the table: no row at all.
  getDb().query("DELETE FROM session_context_size").run();
  const resumed = await turn([request(400_000)]);
  expect(resumed.contextSize).toBeUndefined();
  expect(testHost().catalog.readContextSize!(SESSION)).toBeUndefined();
});

test("malformed request sizes from a backend are not an observation", async () => {
  const { turn } = harness();
  const result = await turn([
    request(-1),
    request(1.5),
    request(Number.MAX_SAFE_INTEGER + 2),
    { kind: "main_request_context", promptTokens: "82000" as unknown as number },
  ]);
  expect(result.contextSize).toBeUndefined();
  expect(testHost().catalog.readContextSize!(SESSION)).toBeUndefined();
  const next = await turn([request(90_000, -5), request(95_000, 2.5)], false);
  expect(next.contextSize, "a malformed lifetime is unreported, not a lifetime").toEqual({
    promptTokens: 95_000,
    baselineTokens: 90_000,
    observedAt: expect.any(Number),
    ageMs: 0,
  });
});
