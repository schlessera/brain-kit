/**
 * A deferred question ends its turn on the installed Claude Code runtime
 * (#5691, ruled O2 on 2026-12-17), proven against the REAL CLI the lockfile
 * installs and a scripted model on loopback.
 *
 * The 2026-12-17 spike showed that a host stop (`continue: false`) on the ask
 * always leaves the runtime's synthetic `No response requested.` on resume.
 * The ruled path lets the model end its own turn, so the session ends on the
 * model's reply and the answer resumes it cleanly. The guard denies a tool
 * call made after the deferral before it runs, and the backstop ends that
 * turn at its batch; a sibling in the deferring batch still completes.
 *
 * Keyless: the credentials are bogus and the only server is 127.0.0.1. The CLI
 * starts only in the probe, inside `captureOffline`: a loopback-only network
 * and a private /etc, under a stand-in host whose managed settings point at an
 * unreachable model, so a CLI that read a host's managed settings would answer
 * nothing here (#6119).
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  ASK_DEFERRED_GUARD_REASON,
  ASK_DEFERRED_PAYLOAD,
} from "@schlessera/brain-ui-sdk/tool-contracts";

import {
  captureOffline,
  canonicalMessageContent,
  UNREACHABLE_MANAGED_SETTINGS,
  withoutMessageCacheControls,
} from "../../../tests/helpers/provider-history";
import type { Scenario } from "./fixtures/ask-deferral-runtime-probe";
import { MEASURED_RUNTIME } from "../src/measured-runtime";

let captured: Promise<{ clean: Scenario; backstop: Scenario; followUp: Scenario }> | undefined;
const outcome = () =>
  (captured ??= captureOffline(join(import.meta.dir, "fixtures/ask-deferral-runtime-probe.ts"), {
    isolateManagedSettings: true,
    hostManagedSettings: UNREACHABLE_MANAGED_SETTINGS,
  }) as unknown as Promise<{ clean: Scenario; backstop: Scenario; followUp: Scenario }>);

const comparable = (messages: unknown[] | undefined) =>
  JSON.stringify(canonicalMessageContent(withoutMessageCacheControls(messages ?? [])));

test(`the model ends its own turn after a deferral, and the answer resumes it with no synthetic reply (CLI ${MEASURED_RUNTIME.claudeCode})`, async () => {
  const run = (await outcome()).clean;
  expect(run.error, "CLEAN_SCENARIO_RAN").toBeUndefined();
  expect(run.apiKeySources, "NO_MANAGED_KEY_HELPER").not.toContain("apiKeyHelper");
  // The ask deferred, and the model ended the turn with one more request.
  expect(run.settlements).toEqual([
    {
      requestId: "toolu_ask_1",
      options: { deferrable: true },
      result: { deferred: true },
    },
  ]);
  const sent = JSON.parse(run.toolResults.toolu_ask_1 ?? "[]") as Array<{ text?: string }>;
  expect(sent[0]?.text?.trim(), "DEFERRED_RESULT_SENT").toBe(JSON.stringify(ASK_DEFERRED_PAYLOAD));
  expect(run.turnRequests, "ONE_EXTRA_REQUEST_PER_DEFERRAL").toEqual([2, 1]);
  expect(run.results).toEqual([
    { subtype: "success", isError: false },
    { subtype: "success", isError: false },
  ]);
  // The native transcript carries no runtime-written reply or interruption.
  expect(run.transcript, "NO_SYNTHETIC_ENTRY").not.toContain("<synthetic>");
  expect(run.transcript, "NO_RUNTIME_NOTICE").not.toContain("No response requested");
  expect(run.transcript, "NO_INTERRUPTED_TOOL").not.toMatch(/interrupted/i);
  // Append-only: the answer turn's request starts with everything the asking
  // turn sent, byte for byte, and adds the model's reply and the answer.
  const before = comparable(run.askTurnLast);
  const after = comparable(run.answerTurnFirst);
  expect(after.slice(0, before.length - 1), "ASK_TURN_IS_PREFIX").toBe(before.slice(0, -1));
  const tail = (run.answerTurnFirst ?? []).slice((run.askTurnLast ?? []).length);
  expect(JSON.stringify(tail)).toContain("I will wait for your answer.");
  expect(JSON.stringify(tail)).toContain("toolu_ask_1, ask_user");
  expect(JSON.stringify(tail)).not.toContain("No response requested");
}, 120_000);

test("a tool called after the deferral is denied before it runs, its batch ends the turn, and the sibling completes", async () => {
  const run = (await outcome()).backstop;
  expect(run.error, "BACKSTOP_SCENARIO_RAN").toBeUndefined();
  expect(run.apiKeySources, "NO_MANAGED_KEY_HELPER").not.toContain("apiKeyHelper");
  // The sibling in the deferring batch ran; the later call never did.
  expect(run.slowRuns, "SIBLING_RAN_LATER_CALL_DID_NOT").toEqual(["toolu_slow_1"]);
  expect(run.toolResults.toolu_slow_1).toContain("rested");
  // The deferring batch went back to the model; the denied batch did not.
  expect(run.turnRequests, "BACKSTOP_BOUNDS_TO_ONE_BATCH").toEqual([2]);
  expect(run.results, "COMPLETED_NOT_CANCELLED").toEqual([{ subtype: "success", isError: false }]);
  expect(run.transcript, "GUARD_REASON_RECORDED").toContain(ASK_DEFERRED_GUARD_REASON);
}, 120_000);

test("a message sent before the model asked, handed over beside the deferred result, runs with its tools (#6498)", async () => {
  const run = (await outcome()).followUp;
  expect(run.error, "FOLLOW_UP_SCENARIO_RAN").toBeUndefined();
  expect(run.apiKeySources, "NO_MANAGED_KEY_HELPER").not.toContain("apiKeyHelper");
  expect(run.settlements).toEqual([
    { requestId: "toolu_ask_1", options: { deferrable: true }, result: { deferred: true } },
  ]);
  // The message reached the model with the deferred result, and its tool call ran.
  const sent = JSON.parse(run.toolResults.toolu_ask_1 ?? "[]") as Array<{ text?: string }>;
  expect(sent[0]?.text?.trim(), "DEFERRED_RESULT_SENT").toBe(JSON.stringify(ASK_DEFERRED_PAYLOAD));
  expect(run.steeredWith, "MESSAGE_BESIDE_DEFERRED_RESULT").toBe(true);
  expect(run.slowRuns, "TOOL_IN_REPLY_RAN").toEqual(["toolu_slow_1"]);
  expect(run.toolResults.toolu_slow_1).toContain("rested");
  expect(run.transcript, "NOT_GUARDED").not.toContain(ASK_DEFERRED_GUARD_REASON);
  expect(run.turnRequests, "TURN_CONTINUED_TO_ITS_REPLY").toEqual([3]);
  expect(run.results).toEqual([{ subtype: "success", isError: false }]);
}, 120_000);
