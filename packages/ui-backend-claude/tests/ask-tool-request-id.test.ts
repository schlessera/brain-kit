/**
 * The four ask tools key their request by the model's tool_use id (#910).
 *
 * A card rebuilt from `session_history` only knows the tool call's id. A live
 * card used a random id, so a history card answered a request the host never
 * registered, and the answer was dropped. This runs the REAL Claude Code CLI
 * that the lockfile installs against a scripted model on loopback. The model
 * asks for each tool once, with a known tool_use id. The test then asserts
 * that the host bridge saw exactly that id. Nothing here proves the id with a
 * stub of the SDK: the property is what the runtime puts into a `tools/call`.
 *
 * Keyless: the credentials are bogus and the only server is 127.0.0.1. The CLI
 * starts only in the probe, inside `captureOffline`: a loopback-only network
 * and a private /etc. Its stand-in host carries managed settings that point
 * the CLI at an unreachable model, so a CLI that read a host's managed
 * settings would answer nothing here (#6119).
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import {
  captureOffline,
  UNREACHABLE_MANAGED_SETTINGS,
} from "../../../tests/helpers/provider-history";
import {
  AGENT_ID,
  CALLS,
  CHILD_ID,
  type AskToolOutcome,
} from "./fixtures/ask-tool-request-id-calls";

let captured: Promise<AskToolOutcome> | undefined;

/** Both scenarios run once, in one probe, for whichever test asks first. */
const outcome = (): Promise<AskToolOutcome> =>
  (captured ??= captureOffline(join(import.meta.dir, "fixtures/ask-tool-request-id-probe.ts"), {
    isolateManagedSettings: true,
    hostManagedSettings: UNREACHABLE_MANAGED_SETTINGS,
  }) as unknown as Promise<AskToolOutcome>);

test("each ask tool hands the bridge the tool_use id the model sent", async () => {
  const { ask, apiKeySources } = await outcome();
  const { error, resultSubtype, toolUses, seen } = ask;
  expect(error, "ASK_SCENARIO_RAN").toBeUndefined();
  // The stand-in host's key helper never reached the CLI.
  expect(apiKeySources, "ASK_NO_MANAGED_KEY_HELPER").not.toContain("apiKeyHelper");
  // The runtime really issued every planned call: the assertion below is
  // about ids it delivered, not about calls that never happened.
  expect(resultSubtype).toBe("success");
  expect(toolUses).toEqual(CALLS.map((c) => c.id));
  expect(seen.map((s) => s.tool)).toEqual([
    "ask_user",
    "ask_user_list",
    "ask_user_rank",
    "ask_user_form",
  ]);
  expect(seen.map((s) => s.requestId)).toEqual(CALLS.map((c) => c.id));
}, 60_000);

test("a real Claude subagent gives the Gmail host its child tool_use id", async () => {
  const { error, resultSubtype, pending, steps, seen } = (await outcome()).gmail;
  expect(error, "GOOGLE_SCENARIO_RAN").toBeUndefined();
  expect(resultSubtype).toBe("success");
  expect(pending).toEqual([]);
  // Both observations come from the installed CLI: the MCP tools/call meta
  // consumed by modelToolUseId and the child's parent-tagged SDK message.
  expect(steps, "GOOGLE_REAL_SUBAGENT_STEP").toEqual([
    expect.objectContaining({ toolUseId: CHILD_ID, parentToolUseId: AGENT_ID }),
  ]);
  expect(seen, "GOOGLE_REAL_SUBAGENT_MCP_ID").toEqual([
    {
      call: { tool: "brain_google_gmail_search", input: { query: "loom", view: "structured" } },
      sourceToolUseId: CHILD_ID,
    },
  ]);
}, 60_000);
