/**
 * The deferred-question guard and backstop (#5691, ruled O2): their decisions
 * as hook outputs. That the installed runtime honours them — the denied call
 * never runs, the backstop ends the turn, the clean path leaves no synthetic
 * reply — is proven against the real CLI in `ask-deferral-runtime.test.ts`.
 */
import { expect, test } from "bun:test";
import type { HookInput, SyncHookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import {
  ASK_DEFERRED_GUARD_REASON,
  ASK_DEFERRED_STOP_REASON,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createAskDeferral } from "../src/ask-deferral";

const base = { session_id: "s", transcript_path: "/t", cwd: "/w" };
const pre = (id: string, agent?: string) =>
  ({
    ...base,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: {},
    tool_use_id: id,
    ...(agent ? { agent_id: agent } : {}),
  }) as HookInput;
const batch = (ids: string[], agent?: string) =>
  ({
    ...base,
    hook_event_name: "PostToolBatch",
    tool_calls: ids.map((id) => ({ tool_name: "x", tool_input: {}, tool_use_id: id })),
    ...(agent ? { agent_id: agent } : {}),
  }) as HookInput;
const signal = { signal: new AbortController().signal };

async function run(
  hook: (input: HookInput, id: string | undefined, o: typeof signal) => Promise<unknown>,
  input: HookInput,
) {
  return (await hook(input, undefined, signal)) as SyncHookJSONOutput;
}
const denied = (out: SyncHookJSONOutput) =>
  (out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision ===
  "deny";

test("nothing is guarded or stopped before an ask defers", async () => {
  const d = createAskDeferral();
  expect(denied(await run(d.hooks.preToolUse, pre("toolu_1")))).toBe(false);
  expect((await run(d.hooks.postToolBatch, batch(["toolu_1"]))).continue).toBe(true);
});

test("a sibling of the deferring ask runs; every later call is denied and its batch ends the turn", async () => {
  const d = createAskDeferral();
  await run(d.hooks.preToolUse, pre("toolu_ask"));
  expect(await d.ask("toolu_ask", async (o) => ({ deferred: true as const, o }))).toMatchObject({
    deferred: true,
    o: { deferrable: true },
  });
  // The sibling in the same assistant message, started after the ask returned.
  expect(denied(await run(d.hooks.preToolUse, pre("toolu_sibling"))), "SIBLING_RUNS").toBe(false);
  // The batch that deferred finishes and the model may reply.
  expect((await run(d.hooks.postToolBatch, batch(["toolu_ask", "toolu_sibling"]))).continue).toBe(
    true,
  );
  // The model called a tool anyway: denied with the fixed reason, and the batch stops the turn.
  const guard = await run(d.hooks.preToolUse, pre("toolu_after"));
  expect(guard.hookSpecificOutput).toEqual({
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: ASK_DEFERRED_GUARD_REASON,
  });
  expect(await run(d.hooks.postToolBatch, batch(["toolu_after"]))).toEqual({
    continue: false,
    stopReason: ASK_DEFERRED_STOP_REASON,
  });
});

test("an ask whose id the runtime did not supply never defers, so its batch stays knowable", async () => {
  const d = createAskDeferral();
  await run(d.hooks.preToolUse, pre("toolu_other"));
  let options: unknown;
  // `askRequestId` minted this id: no PreToolUse of the main thread carried it.
  await d.ask("0b0e8c8e-minted", async (o) => {
    options = o;
    return { answers: {} };
  });
  expect(options, "MINTED_ID_NOT_DEFERRABLE").toEqual({ deferrable: false });
});

test("an answered ask arms nothing", async () => {
  const d = createAskDeferral();
  await d.ask("toolu_ask", async () => ({ answers: { q: "Ithaca" } }));
  expect((await run(d.hooks.postToolBatch, batch(["toolu_ask"]))).continue).toBe(true);
  expect(denied(await run(d.hooks.preToolUse, pre("toolu_after")))).toBe(false);
});

test("a subagent's ask never defers, and a subagent's calls are neither guarded nor counted", async () => {
  const d = createAskDeferral();
  await run(d.hooks.preToolUse, pre("toolu_child_ask", "agent-1"));
  let options: unknown;
  await d.ask("toolu_child_ask", async (o) => {
    options = o;
    return { answers: {} };
  });
  expect(options, "SUBAGENT_ASK_NOT_DEFERRABLE").toEqual({ deferrable: false });

  await run(d.hooks.preToolUse, pre("toolu_ask"));
  await d.ask("toolu_ask", async () => ({ deferred: true as const }));
  await run(d.hooks.postToolBatch, batch(["toolu_ask"]));
  expect(denied(await run(d.hooks.preToolUse, pre("toolu_child", "agent-1")))).toBe(false);
  expect((await run(d.hooks.postToolBatch, batch(["toolu_child"], "agent-1"))).continue).toBe(true);
});

test("a deferral while a sent message is still unread arms nothing; a later one does (#6498)", async () => {
  let unread = true;
  const d = createAskDeferral(() => unread);
  await run(d.hooks.preToolUse, pre("toolu_ask"));
  await d.ask("toolu_ask", async () => ({ deferred: true as const }));
  expect((await run(d.hooks.postToolBatch, batch(["toolu_ask"]))).continue).toBe(true);
  // The model replies to the message beside the deferred result, with a tool.
  expect(denied(await run(d.hooks.preToolUse, pre("toolu_reply"))), "REPLY_TOOL_RUNS").toBe(false);
  expect((await run(d.hooks.postToolBatch, batch(["toolu_reply"]))).continue).toBe(true);
  // The message was read; the model asks again, and that deferral is guarded.
  unread = false;
  await run(d.hooks.preToolUse, pre("toolu_ask_2"));
  await d.ask("toolu_ask_2", async () => ({ deferred: true as const }));
  expect((await run(d.hooks.postToolBatch, batch(["toolu_ask_2"]))).continue).toBe(true);
  expect(denied(await run(d.hooks.preToolUse, pre("toolu_after"))), "LATER_DEFERRAL_GUARDED").toBe(
    true,
  );
});
