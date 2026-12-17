import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendActivityEvent } from "@schlessera/brain-ui-sdk/server";
import type { WSContext } from "../src/ws/clients";
import { makeFakeBackend } from "./helpers/fake-backend";
import {
  addClient,
  closeDb,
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
  });
  expect(testHost().catalog.readContextSize!(SESSION)).toEqual(first.contextSize);

  // A later turn moves the observation, never the baseline; an unreported
  // lifetime keeps the one the session last reported.
  const second = await turn([request(190_000), request(240_000)]);
  expect(second.contextSize).toMatchObject({
    promptTokens: 240_000,
    baselineTokens: 82_000,
    cacheLifetimeMs: HOUR,
  });
  expect(second.contextSize!.observedAt).toBeGreaterThanOrEqual(first.contextSize!.observedAt);
  expect(testHost().catalog.readContextSize!(SESSION)).toEqual(second.contextSize);

  // A turn that made no provider request settles nothing new.
  const third = await turn([]);
  expect(third.contextSize).toBeUndefined();
  expect(testHost().catalog.readContextSize!(SESSION)).toEqual(second.contextSize);

  const history: string[] = [];
  sendSessionHistory(
    { send: (raw) => void history.push(raw) },
    SESSION,
    [],
    undefined,
    testHost().catalog.readContextSize!(SESSION),
  );
  expect(JSON.parse(history[0]!).contextSize).toEqual(second.contextSize);

  closeDb();
  useTestDb(TEST_DB);
  expect(testHost().catalog.readContextSize!(SESSION), "kept across a restart").toEqual(
    second.contextSize,
  );
});

test("a session whose first request was never observed stays unknown: no baseline is invented", async () => {
  const { turn } = harness();
  expect((await turn([])).contextSize).toBeUndefined();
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
  });
});
