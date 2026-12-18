/**
 * A deferred question ends its turn on pi as on Claude (#5691, ruled O2 on
 * 2026-12-17), through a native Pi worker against a scripted model on
 * loopback, inside `captureOffline`.
 *
 * The deferred result reaches the model and the model ends its own turn; the
 * answer resumes the session with every earlier input item, the tools and the
 * instructions byte-identical. A tool called after the deferral is refused
 * before it runs, its batch ends the turn, and a sibling in the deferring
 * batch still completes.
 */
import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  ASK_DEFERRED_GUARD_REASON,
  ASK_DEFERRED_PAYLOAD,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  body,
  captureOffline,
  history,
  identical,
  main,
  messages,
  pairs,
  system,
  type Captures,
} from "../../../tests/helpers/provider-history.js";
import { createPiAskDeferral } from "../src/ask-deferral.js";

type Outcome = {
  error?: string;
  asks: Array<{ requestId: string; options?: { deferrable?: boolean } }>;
  results: Array<{ outcome: string; isError: boolean } | undefined>;
  turnRequests: number[];
};
let captures: Captures & { outcomes?: Record<string, Outcome> };
beforeAll(async () => {
  captures = (await captureOffline(
    join(import.meta.dir, "fixtures/ask-deferral-probe.ts"),
  )) as typeof captures;
}, 180_000);

const inputText = (exchange: Parameters<typeof messages>[0]) => JSON.stringify(messages(exchange));

test("the model ends its own turn after a deferral, and the answer resumes it append-only", () => {
  const outcome = captures.outcomes!.clean!;
  expect(outcome.error, "CLEAN_SCENARIO_RAN").toBeUndefined();
  // Pi's call id is the Responses call id and item id.
  expect(outcome.asks).toEqual([
    { requestId: expect.stringMatching(/^call_ask_1\|/), options: { deferrable: true } },
  ]);
  expect(outcome.results).toEqual([
    { outcome: "success", isError: false },
    { outcome: "success", isError: false },
  ]);
  expect(outcome.turnRequests, "ONE_EXTRA_REQUEST_PER_DEFERRAL").toEqual([2, 1]);
  const capture = captures.clean!;
  expect(new Set(capture.sessions).size).toBe(1);
  const [, deferredSent, answerTurn] = main(capture);
  expect(inputText(deferredSent!), "DEFERRED_RESULT_SENT").toContain(
    JSON.stringify(JSON.stringify(ASK_DEFERRED_PAYLOAD)).slice(1, -1),
  );
  expect(inputText(answerTurn!)).toContain("call_ask_1, ask_user");
  for (const [a, b] of pairs(capture)) {
    identical(body(a).tools, body(b).tools, "DEFERRAL_PI_TOOLS_STABLE");
    identical(system(a), system(b), "DEFERRAL_PI_INSTRUCTIONS_STABLE");
    history(a, b);
  }
});

test("a call after the deferral is refused before it runs, its batch ends the turn, and the sibling completes", () => {
  const outcome = captures.outcomes!.backstop!;
  expect(outcome.error, "BACKSTOP_SCENARIO_RAN").toBeUndefined();
  // The second ask never reached the host.
  expect(outcome.asks, "REFUSED_CALL_DID_NOT_RUN").toEqual([
    { requestId: expect.stringMatching(/^call_ask_1\|/), options: { deferrable: true } },
  ]);
  expect(outcome.turnRequests, "BACKSTOP_BOUNDS_TO_ONE_BATCH").toEqual([2]);
  expect(outcome.results, "COMPLETED_NOT_CANCELLED").toEqual([
    { outcome: "success", isError: false },
  ]);
  // The sibling's result went back with the deferred one, as a completed call.
  const second = inputText(main(captures.backstop!)[1]!);
  expect(second).toContain("call_sibling_1");
  expect(second, "SIBLING_NOT_REFUSED").not.toContain(ASK_DEFERRED_GUARD_REASON);
});

test("the refusal covers every call outside the batch that deferred, and nothing before a deferral", () => {
  const deferral = createPiAskDeferral();
  deferral.noteAssistant(["call_ask", "call_sibling"]);
  expect(deferral.refusal("call_sibling")).toBeUndefined();
  deferral.deferred("call_ask");
  expect(deferral.refusal("call_sibling"), "SIBLING_ADMITTED").toBeUndefined();
  deferral.noteAssistant(["call_later"]);
  expect(deferral.refusal("call_later")).toEqual({
    block: true,
    terminate: true,
    reason: ASK_DEFERRED_GUARD_REASON,
  });
});
