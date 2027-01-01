import * as worker from "@schlessera/brain-host-runtime/internal";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareClaudeTurnSandbox } from "../src/sdk-options.js";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { installTestHome } from "../../../scripts/test-home";

import expected from "./fixtures/sdk-options-snapshot.json" with { type: "json" };
import { SNAPSHOT_MODES, sdkOptionsSnapshot } from "./helpers/sdk-options-snapshot.js";
import { privateMaintenanceTest } from "../../ui-server/tests/helpers/private-maintenance-test.js";

// Assembly persists prompt context. Each invocation owns its storage even
// when the shared preload has already cleaned up an earlier repetition (#4244).
let testHome: ReturnType<typeof installTestHome> | undefined;
beforeEach(() => {
  testHome = installTestHome();
});
afterEach(() => {
  testHome?.dispose();
  testHome = undefined;
});

/**
 * #2519 splits `assembleClaudeSdkTurn` and `createPermissionWiring`. Neither
 * may change what the provider is sent: the fixture was captured from the tree
 * BEFORE that split (at epic/1342-turn-path-split 2efaf6c23), never computed by
 * the code under test. It was re-recorded once from the unsplit main tree
 * (418b037ae, after #3103 added the compute tools) when that landed, and the
 * split tree still matches it byte for byte. #3154 re-recorded it with this helper for one reviewed
 * change: `read_attachment` joins the stable roster of every mode, and nothing else moves.
 * #3580 re-records the fixed Apify roster with availability/approvals/revoke
 * and the reviewed Actor-approval guidance.
 * #3623 prepends the reviewed common brain-interaction brief in the four
 * interactive modes; all other options and autonomous modes stay byte-identical.
 * #3600 adds the safety result hook to PostToolUse and PostToolUseFailure in
 * those four modes; provider tools, prompts and autonomous modes stay unchanged.
 * #3624 re-records only the tool-description digest for approved Actor reuse
 * and the user-selected shortlist; tool names, allowlists and prompts stay fixed.
 * #3788 adds the ten in-worker `mcp__brain__brain_apify_*` names to every mode's
 * `disallowedTools`; nothing else moves.
 * #3797 adds the two host GitHub read tools to the four interactive modes'
 * stable roster (names and the schema digest); allowlists, prompts and
 * autonomous modes stay byte-identical.
 * #3798 adds the two host GitHub write tools after them, in the same four
 * modes (names and the schema digest); everything else stays byte-identical.
 * #3975 adds `request_image_markup` after the mask tool in those four modes'
 * stable roster (names, schema digest and its brief in the retained append);
 * allowlists and autonomous modes stay byte-identical.
 * #3799 inserts the host GitHub tools' bullet in the retained append of those
 * four modes, after the tool briefs; everything else stays byte-identical.
 * #3613 adds reference_read to the four interactive rosters and retained
 * briefs, and to the allowlist where reference access is available. The two
 * autonomous modes and all unrelated options remain byte-identical.
 * #4207 adds the six host Gmail tools after the GitHub tools in the four
 * interactive modes' stable roster (names and the schema digest) and their
 * bullet after the GitHub bullet in the retained append; allowlists and the
 * autonomous modes stay byte-identical.
 * #4307/#4308 re-record new hosted selections and the fixed batching brief.
 * #4207's read approvals re-record only that Gmail bullet in the same four
 * modes' retained append: no `gog`, the owner's approval, the note rule and
 * `approval_denied`. Rosters, allowlists and autonomous modes stay byte-identical.
 * #4214 re-records only the schema digest in those four modes: the Gmail draft
 * tool loses its delete action, and the draft and send descriptions say what
 * the tools do now. Names, allowlists, prompts and autonomous modes stay byte-identical.
 * #5126 re-records only that Gmail bullet again in the same four modes: the note's
 * source line and that Gmail ids go only there. Everything else stays byte-identical.
 * #5126's review adds `MultiEdit` to the mutating PreToolUse hook's matcher in
 * every mode that registers it; nothing the provider is sent changes.
 * #6012 re-records only the schema digest in the four interactive modes: the
 * Gmail read tool takes `cursor` and `body_offset`, and the read and search
 * descriptions say that a result comes in pages. Everything else stays byte-identical.
 * #6012's review re-records only that digest again in the same four modes: the read
 * description says consecutive body slices overlap. Everything else stays byte-identical.
 * #6027 re-records only that digest in the same four modes: the four Gmail write
 * descriptions say which refusals may be retried. Everything else stays byte-identical.
 * #6029 re-records only that digest in the same four modes: the modify and trash
 * descriptions state the per-call message limit. Everything else stays byte-identical.
 * #6028/#6034 re-record only the Gmail bullet in the same four modes' retained append:
 * the note rule up front, in its refusals' words. Everything else stays byte-identical.
 * #6028's review re-records only that bullet's shell reach in the same four modes: it
 * names no file outside the brain. Everything else stays byte-identical.
 * #6064 adds `MultiEdit` to the native file observation's PostToolUse and
 * PostToolUseFailure matcher in the four interactive modes; nothing the provider is sent changes.
 * #6085 re-records only the schema digest and the Gmail bullet's refusal line in the same
 * four modes: the modify and trash descriptions route a longer thread through its message
 * ids, and both they and the bullet split an items_per_call refusal. Everything else stays
 * byte-identical.
 * #6077 re-records only the Gmail bullet's shell reach in the same four modes: a tail that
 * follows its file is not read-only. Everything else stays byte-identical.
 * #4222 adds Calendar to the four interactive rosters, schema digests and new appends.
 * #4226 updates only the Calendar brief and the event tool description digest
 * for new interactive sessions. Both autonomous modes stay byte-identical.
 * #4227 updates the Calendar brief and the event and response descriptions
 * for new interactive sessions. Both autonomous modes stay byte-identical.
 * #5691 updates the tool digest in the four interactive modes for the ask
 * tools' fixed deferral sentence, and adds the deferred-question guard (one
 * PreToolUse group) and backstop (PostToolBatch) to the three non-voice ones.
 * Everything else stays byte-identical.
 * #6341 updates only the tool digest in those four modes for the new
 * Calendar read description. Resumed sessions retain their original wording.
 * #5707 re-records only the turn-temp rule in the non-restricted autonomous
 * mode's note: each answer is a new turn. Everything else stays byte-identical.
 * #5696 adds `CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off"` to every mode's flag
 * settings env: new sessions and nonpersistent runs pin the runtime's token
 * countdown off. Everything else stays byte-identical.
 * #5705 adds the fixed optional-modules bullet to the end of the four
 * interactive modes' append. Everything else stays byte-identical.
 * #5704 re-records only the "Shareable output" paragraphs of the retained
 * append in the four interactive modes: a file to keep or hand on is built at
 * a brain path, scratch holds previews and work in progress, and a binary or read-only-brain
 * deliverable points to Keep in brain. Everything else stays byte-identical.
 * #5703 adds `request_secret` after the brain application tools in the four
 * interactive modes' stable roster (names and the schema digest) and its
 * credentials bullet after the Gmail bullet in the retained append;
 * allowlists stay byte-identical. The autonomous summary's sandbox note gains
 * only the fixed credentials sentence (`CREDENTIALS_NOTE`).
 * #6501/#6502 add the six host-unused built-ins to the three hosted modes'
 * `disallowedTools`, and the bundled-skill and workflow switches to their flag
 * settings env. Everything else stays byte-identical.
 * #6504 re-records only the four interactive modes' tool-schema digest: a new
 * session lists the compact `show_block`, `ask_user_form` and `ask_user_list`
 * schemas. The autonomous modes keep the original ones and their digest.
 * #6003 re-records only those four modes' tool-schema digest: the Gmail trash
 * description says the policy decides each call. Resumed sessions keep the
 * earlier words, and everything else stays byte-identical.
 * Regenerate it only for a reviewed, intended change to
 * the roster, allowlist or system prompt, and say so in the PR.
 */
for (const mode of SNAPSHOT_MODES)
  test(`the SDK options for a fixed ${mode} request are byte-identical to the captured tree`, async () => {
    // The one mode whose note runs a maintenance command, which another holder
    // of the per-user default ledger would refuse (#3019).
    const name = `the SDK options for a fixed ${mode} request are byte-identical to the captured tree`;
    if (mode === "autonomous-summary" && (await privateMaintenanceTest(import.meta.path, name)))
      return;
    const actual = await sdkOptionsSnapshot(mode);
    expect(JSON.stringify(actual, null, 2), `SDK_OPTIONS_DRIFT_${mode}`).toBe(
      JSON.stringify((expected as Record<string, unknown>)[mode], null, 2),
    );
  });

test("the real handoff preparation preserves its populated-workspace system prompt", async () => {
  const direct = await sdkOptionsSnapshot("autonomous-summary", { populatedWorkspace: true });
  const prepared = await sdkOptionsSnapshot("autonomous-summary", {
    populatedWorkspace: true,
    prepareSandbox: true,
  });
  expect(
    JSON.stringify(prepared.systemPrompt),
    "HANDOFF_STILL_DESCRIBES_THE_LEGACY_WRITABLE_AREA",
  ).toContain("is writable: clone, fetch and commit");
  expect(JSON.stringify(prepared.systemPrompt)).not.toContain("code-changes switch");
  expect(prepared.systemPrompt, "HANDOFF_PREPARATION_DOES_NOT_CHANGE_SYSTEM_PROMPT").toEqual(
    direct.systemPrompt,
  );
});

test("an interactive caller without a host switch prepares inspection, never writable code", async () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-default-sandbox-"));
  mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });
  try {
    const own = await prepareClaudeTurnSandbox({
      backend: { brainPath: brain } as never,
      req: {
        prompt: "Read Ithaca source.",
        bridge: { emit() {} },
        signal: new AbortController().signal,
      } as never,
      profile: {} as never,
      turnEnvironment: {},
    });
    expect(
      own!.workerSandbox.areas.find((area) => area.name === "workspaces")!.mount.writable,
      "HOSTLESS_CALLER_CANNOT_GRANT_CODE_WRITES",
    ).toBe(false);
    expect(own!.workerSandbox.codeChanges).toBe(false);
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

test("direct interactive assembly without a host grant describes inspection", async () => {
  const snapshot = await sdkOptionsSnapshot("hosted-typed", {
    populatedWorkspace: true,
    withoutHostSandbox: true,
  });
  expect(
    JSON.stringify(snapshot.systemPrompt),
    "HOSTLESS_ASSEMBLY_HAS_NO_WRITABLE_WORKSPACE",
  ).not.toContain("is writable: clone, fetch and commit");
  expect(JSON.stringify(snapshot.contextTail)).toContain("code-changes switch");
  expect(
    JSON.stringify(snapshot.contextTail),
    "HOSTLESS_CONTEXT_USES_THE_READ_ONLY_MOUNT",
  ).not.toContain("is writable: clone, fetch and commit");
});

test("prepared handoff rendering never prepares the worker synchronously again", async () => {
  const preparation = spyOn(worker, "prepareWorkerSandbox");
  try {
    const snapshot = await sdkOptionsSnapshot("autonomous-summary", {
      populatedWorkspace: true,
      prepareSandbox: true,
    });
    expect(JSON.stringify(snapshot.systemPrompt)).toContain("is writable: clone, fetch and commit");
    expect(preparation, "HANDOFF_REUSES_THE_PREPARED_SANDBOX").not.toHaveBeenCalled();
  } finally {
    preparation.mockRestore();
  }
});

test("Claude handoff retains an actually refused legacy workspace qualification", async () => {
  const snapshot = await sdkOptionsSnapshot("autonomous-summary", {
    populatedWorkspace: true,
    aliasWorkspace: true,
    prepareSandbox: true,
  });
  expect(JSON.stringify(snapshot.systemPrompt), "HANDOFF_PRESERVES_LEGACY_ALIAS_REFUSAL").toContain(
    "hard-linked to files outside workspaces/",
  );
  expect(JSON.stringify(snapshot.systemPrompt)).not.toContain(
    "is writable: clone, fetch and commit",
  );
});
