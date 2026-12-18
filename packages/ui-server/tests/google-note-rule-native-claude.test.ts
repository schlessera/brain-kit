/**
 * The Google note rule on Claude's native path (#6028): the backend's real
 * permission wiring, the host's real safety collector and admission view, and
 * the host's note guard answering `googleNoteRule`; once through the installed
 * Claude runtime with a loopback model, once calling the hooks the way that
 * runtime does.
 *
 * A native writer or shell command the note rule refuses reaches the model
 * with the note rule's own words, never the stale-admission text. The runtime
 * runs a call's PreToolUse hooks in parallel and keeps the reason of the last
 * deny it receives. The backend's own deny marks the call refused in the
 * collector, which takes the call's admission view out of recording; a
 * sibling hook that finishes after that deny answers with the deny's own
 * reason instead of reading the call's refusal as a safety change.
 *
 * The rule reaches only writes into the brain (ruling O1): a file in a
 * directory the host names as shared with the worker, outside the brain, and a
 * read-only search of it may carry a Gmail id. The runtime here runs without
 * the launcher's private mounts, so its scratch directory is shared (review
 * F2). Under the turn's sandbox plan a file in the worker's own `/tmp`, outside
 * every place the launcher mounts there, may carry one too (#6062, ruling
 * O2); a name outside `/tmp` is checked. A read-only command RTK rewrites is
 * checked in its rewritten form and still goes on (review F3).
 *
 * Keyless and offline: the installed runtime starts only in its probe, inside
 * `captureOffline`, with a loopback-only network and a private /etc (#6119).
 * Odysseus fixtures only.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { STALE_SAFETY_ADMISSION } from "@schlessera/brain-ui-sdk/internal";
import { MEASURED_RUNTIME } from "../../ui-backend-claude/src/measured-runtime";
import {
  captureOffline,
  UNREACHABLE_MANAGED_SETTINGS,
} from "../../../tests/helpers/provider-history";
import {
  host,
  ID_REFUSAL,
  type NoteNativeOutcome,
  THREAD,
  VOYAGE,
} from "./helpers/google-note-native-host";

test("installed Claude: a native write or shell command the note rule refuses carries the rule's words; a write outside the brain and a read-only search go on", async () => {
  // The installed runtime starts only inside captureOffline: loopback only, and
  // a private /etc. Its stand-in host carries managed settings that point the
  // CLI at an unreachable model, so a runtime that read a host's managed
  // settings would answer nothing here (#6119).
  const outcome = (await captureOffline(
    join(import.meta.dir, "helpers/google-note-native-claude-probe.ts"),
    { isolateManagedSettings: true, hostManagedSettings: UNREACHABLE_MANAGED_SETTINGS },
  )) as unknown as NoteNativeOutcome;
  const { version, files } = outcome;
  expect(version, "NOTE_NATIVE_INSTALLED_RUNTIME_EXECUTED").toBe(MEASURED_RUNTIME.claudeCode);
  // The stand-in host's key helper never reached the runtime.
  expect(outcome.apiKeySource, "NOTE_NATIVE_NO_MANAGED_KEY_HELPER").not.toBe("apiKeyHelper");
  expect(outcome.requests, "NOTE_NATIVE_EVERY_CALL_ANSWERED").toBe(outcome.calls + 1);
  const answer = (id: string) => outcome.answers[id] ?? "";
  const refused = ["toolu_write", "toolu_edit", "toolu_bash", "toolu_dotdot", "toolu_link"];
  expect(
    Object.fromEntries(refused.map((id) => [id, answer(id)])),
    "NOTE_NATIVE_REFUSAL_IS_THE_RULES",
  ).toEqual(Object.fromEntries(refused.map((id) => [id, expect.stringContaining(ID_REFUSAL)])));
  for (const id of refused)
    expect(answer(id), `NOTE_NATIVE_REFUSAL_NOT_STALE ${id}`).not.toContain(STALE_SAFETY_ADMISSION);
  expect(answer("toolu_bash"), "NOTE_NATIVE_SHELL_GUIDANCE").toContain(
    "A shell command that may write into the brain",
  );
  for (const [name, file] of [
    ["plan.md", "plan"],
    ["dotdot.md", "dotdot"],
    ["linked.md", "linked"],
  ] as const)
    expect(files[file] !== null, `NOTE_NATIVE_WRITE_NOT_WRITTEN ${name}`).toBe(false);
  expect(files.sourced, "NOTE_NATIVE_SOURCED_WRITTEN").toContain(`thread ${THREAD}`);
  expect(files.voyage, "NOTE_NATIVE_EDIT_AND_SHELL_NOT_WRITTEN").toBe(VOYAGE);
  // Outside the brain, and a read-only search of it: the rule does not reach them (ruling O1).
  expect(answer("toolu_scratch"), "NOTE_NATIVE_OUTSIDE_WRITE_NOT_REFUSED").not.toContain(
    ID_REFUSAL,
  );
  expect(files.scratch, "NOTE_NATIVE_OUTSIDE_WRITE_WRITTEN").toBe(`${THREAD}\n`);
  // The worker's own /tmp under the turn's plan: the rule does not reach it (#6062, ruling O2).
  expect(answer("toolu_own"), "NOTE_NATIVE_OWN_TMP_NOT_REFUSED").not.toContain(ID_REFUSAL);
  expect(files.own, "NOTE_NATIVE_OWN_TMP_WRITTEN").toBe(`Thread ${THREAD} has the plan.\n`);
  // Outside its /tmp, a name that leads into the brain through a link the worker did not make: checked.
  expect(answer("toolu_proc"), "NOTE_NATIVE_OUTSIDE_TMP_CHECKED").toContain(ID_REFUSAL);
  expect(files.proc !== null, "NOTE_NATIVE_OUTSIDE_TMP_NOT_WRITTEN").toBe(false);
  expect(answer("toolu_grep"), "NOTE_NATIVE_READ_ONLY_SEARCH_RAN").toContain(
    `notes/voyage.md:5:Source: Gmail, Penelope, 2026-07-12, "Voyage", thread ${THREAD}`,
  );
}, 180_000);

/** A deny's reason, or null for an answer that denies nothing. */
const denial = (output: unknown): string | null => {
  const specific = (output as { hookSpecificOutput?: Record<string, unknown> })?.hookSpecificOutput;
  return specific?.permissionDecision === "deny" ? String(specific.permissionDecisionReason) : null;
};

test("every hook of a call the note rule refuses answers with the rule's words, whichever finishes last", async () => {
  const h = await host();
  try {
    const cases = [
      [
        "Write",
        {
          file_path: join(h.brain, "notes/plan.md"),
          content: `Thread ${THREAD} has the plan.\n`,
        },
      ],
      [
        "Edit",
        {
          file_path: join(h.brain, "notes/voyage.md"),
          old_string: "Ship provisioned.",
          new_string: `Ship provisioned; see thread ${THREAD}.`,
        },
      ],
      ["Bash", { command: `printf 'thread ${THREAD}\\n' >> notes/voyage.md` }],
    ] as const;
    /** The PreToolUse hooks the runtime runs for `tool`, in their registered order. */
    const hooksFor = (tool: string) =>
      h.wiring
        .hooks!.PreToolUse!.filter(
          (group) => group.matcher === undefined || new RegExp(group.matcher).test(tool),
        )
        .flatMap((group) => group.hooks);
    for (const order of ["one after another", "all at once"] as const)
      for (const [tool, input] of cases) {
        const id = `toolu_${tool.toLowerCase()}_${order === "all at once" ? "parallel" : "serial"}`;
        const run = (hook: ReturnType<typeof hooksFor>[number]) =>
          hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: tool,
              tool_input: input,
              tool_use_id: id,
            } as never,
            id,
            { signal: new AbortController().signal },
          );
        const hooks = hooksFor(tool);
        const outputs: unknown[] = [];
        if (order === "all at once") outputs.push(...(await Promise.all(hooks.map(run))));
        else for (const hook of hooks) outputs.push(await run(hook));
        const reasons = outputs.map(denial).filter((reason) => reason !== null);
        expect(reasons.length, `NOTE_HOOKS_DENY ${tool} ${order}`).toBeGreaterThan(0);
        expect(reasons, `NOTE_HOOKS_EVERY_DENY_IS_THE_RULES ${tool} ${order}`).toEqual(
          reasons.map(() => expect.stringContaining(ID_REFUSAL)),
        );
      }
  } finally {
    await h.close();
  }
}, 60000);

test("a read-only command RTK rewrites is checked as it will run, and its rtk form still goes on (review F3)", async () => {
  // What RTK 0.51's `rtk hook claude` answers for each, and one form no rewrite gives: the rewrite is what runs.
  const rewrites: Record<string, string> = {
    [`cat drafts/${THREAD}.md`]: `rtk read drafts/${THREAD}.md`,
    [`cat -n drafts/${THREAD}.md`]: `rtk read -n drafts/${THREAD}.md`,
    [`head -n 5 drafts/${THREAD}.md`]: `rtk read drafts/${THREAD}.md --head-lines 5`,
    [`tail -n 5 drafts/${THREAD}.md`]: `rtk read drafts/${THREAD}.md --tail-lines 5`,
    [`grep -rn ${THREAD} notes`]: `rtk grep -rn ${THREAD} notes`,
    [`ls drafts/${THREAD}`]: `rtk proxy ls drafts/${THREAD}`,
  };
  const h = await host({ rewrite: async (command) => rewrites[command] ?? command });
  try {
    const hooks = h.wiring
      .hooks!.PreToolUse!.filter(
        (group) => group.matcher === undefined || new RegExp(group.matcher).test("Bash"),
      )
      .flatMap((group) => group.hooks);
    for (const [at, [command, rewritten]] of Object.entries(rewrites).entries()) {
      const id = `toolu_rtk_${at}`;
      const outputs = await Promise.all(
        hooks.map((hook) =>
          hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: { command },
              tool_use_id: id,
            } as never,
            id,
            { signal: new AbortController().signal },
          ),
        ),
      );
      const ran = outputs
        .map(
          (output) =>
            (output as { hookSpecificOutput?: { updatedInput?: { command?: string } } })
              .hookSpecificOutput?.updatedInput?.command,
        )
        .filter(Boolean);
      const reasons = outputs.map(denial).filter((reason) => reason !== null);
      if (rewritten.startsWith("rtk proxy ")) {
        // Read-only as written, but not as rewritten: the rewrite is what the rule checks.
        expect(reasons.length, `NOTE_RTK_REWRITE_DENIED ${command}`).toBeGreaterThan(0);
        expect(reasons, `NOTE_RTK_REWRITE_CHECKED ${command}`).toEqual(
          reasons.map(() => expect.stringContaining(ID_REFUSAL)),
        );
        continue;
      }
      expect(reasons, `NOTE_RTK_READ_GOES_ON ${command}`).toEqual([]);
      expect(ran, `NOTE_RTK_REWRITTEN ${command}`).toEqual([rewritten]);
    }
  } finally {
    await h.close();
  }
}, 60000);
