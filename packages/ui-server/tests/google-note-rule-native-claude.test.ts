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
 * Keyless and offline. Odysseus fixtures only.
 */
import { expect, test } from "bun:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { STALE_SAFETY_ADMISSION } from "@schlessera/brain-ui-sdk/internal";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { createPermissionWiring } from "../../ui-backend-claude/src/permission-hooks";
import { MEASURED_RUNTIME } from "../../ui-backend-claude/src/measured-runtime";
import { nativeModelReply } from "../../ui-backend-claude/tests/helpers/native-model-reply";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter } from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { createEffectiveSafety } from "../src/governance/effective-safety";
import { safetyCatalogCreated } from "../src/governance/safety-store";
import { createGoogleNoteGuard } from "../src/google/note-guard";
import { idPrint } from "../src/google/note-rule";
import { holdSafetyRecovery } from "./helpers/hold-safety-recovery";

const THREAD = "19a0c3d2e4f50601";
const ID_REFUSAL = "This write carries a Gmail id from this chat outside a source line.";
const VOYAGE = `# Voyage\n\nShip provisioned.\n\nSource: Gmail, Penelope, 2026-07-12, "Voyage", thread ${THREAD}\n`;

/** A chat that read the thread, on a host with the real collector, admission view and note guard, and Claude's wiring over them. */
async function host(options: { rewrite?: (command: string) => Promise<string> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-note-native-"))),
    brain = join(root, "brain"),
    scratch = join(root, "scratch"),
    home = join(root, "home"),
    // A place in the worker's own /tmp, named as the worker names it whatever the host's TMPDIR (#6062).
    own = mkdtempSync("/tmp/odysseus-scratch-");
  mkdirSync(join(brain, "notes"), { recursive: true });
  mkdirSync(scratch);
  mkdirSync(home);
  writeFileSync(join(brain, "notes/voyage.md"), VOYAGE);
  // A scratch link into the brain's notes: a write through it lands in the brain.
  symlinkSync(join(brain, "notes"), join(scratch, "notes-link"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer),
    controller = new AbortController();
  holdSafetyRecovery(db);
  const bindingId = crypto.randomUUID();
  const close = async () => {
    controller.abort();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(own, { recursive: true, force: true });
  };
  try {
    await writes.safetyBegin({
      turnId: "voyage",
      bindingId,
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at: 0,
    });
    db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0);INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca','odysseus',0)",
    );
    safetyCatalogCreated(db, "ithaca", "odysseus", "voyage");
    await writes.bind("voyage", "ithaca");
    const collector = createSafetyCollector(db, writes, {
      turnId: "voyage",
      bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      brainPath: brain,
      shellProxied: () => false,
      signal: controller.signal,
    });
    await collector.ready("claude", 1);
    const safety = createEffectiveSafety(db, {
      turnId: "voyage",
      sessionId: () => "ithaca",
      policyHash: null,
      writes,
      authority: () => ({ current: true, epoch: "0" }),
    });
    // This chat read the thread: its record holds the thread's id.
    const guard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state: () => ({ marked: true, covered: true, content: true, gaps: [] }),
        load: () => ({ ids: new Set([idPrint(THREAD)]), bodies: [], malformed: false }),
        markGap: async () => {},
      },
    });
    const turn = {
      principalId: "odysseus",
      sessionId: () => "ithaca",
      posture: "interactive" as const,
      isCurrent: () => !controller.signal.aborted,
      connectedPrincipals: () => ["odysseus"],
    };
    const wiring = createPermissionWiring({
      req: {
        prompt: "Note the voyage plan.",
        signal: controller.signal,
        // A governed typed turn, where the native writers write the brain directly.
        workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
        bridge: {
          emit() {},
          admissionSafety: safety,
          inputSafety: collector,
          requestPermission: async () => ({ behavior: "allow" }),
          googleNoteRule: (write: { toolUseId: string; toolName: string; input: unknown }) =>
            guard.check(turn, write),
        },
      },
      allowedTools: ["Read", "Write", "Edit", "Bash"],
      confirmPatterns: [],
      brainPath: brain,
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} },
      childEnv: { PATH: "/usr/bin:/bin" },
      log() {},
      // This runtime runs without the launcher's private mounts: its scratch directory is the host's.
      sharedDirectories: [scratch],
      // As a live worker whose launch mounted nothing of the host's below /tmp (#6064).
      workerTmpMounts: () => [],
      ...(options.rewrite ? { rewriteRtk: options.rewrite } : {}),
    } as never);
    return { root, brain, scratch, own, home, controller, wiring, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The text of the tool result a request carries for `id`. */
function resultText(body: { messages?: { content?: unknown }[] }, id: string): string | null {
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as {
      type?: string;
      tool_use_id?: string;
      content?: unknown;
    }[]) {
      if (block.type !== "tool_result" || block.tool_use_id !== id) continue;
      if (typeof block.content === "string") return block.content;
      if (Array.isArray(block.content))
        return (block.content as { text?: string }[]).map((part) => part.text ?? "").join("");
      return "";
    }
  }
  return null;
}

test("installed Claude: a native write or shell command the note rule refuses carries the rule's words; a write outside the brain and a read-only search go on", async () => {
  const h = await host();
  const voyage = join(h.brain, "notes/voyage.md");
  const calls: { name: string; id: string; input: Record<string, unknown> }[] = [
    {
      name: "Write",
      id: "toolu_write",
      input: {
        file_path: join(h.brain, "notes/plan.md"),
        content: `Thread ${THREAD} has the plan.\n`,
      },
    },
    { name: "Read", id: "toolu_read", input: { file_path: voyage } },
    {
      name: "Edit",
      id: "toolu_edit",
      input: {
        file_path: voyage,
        old_string: "Ship provisioned.",
        new_string: `Ship provisioned; see thread ${THREAD}.`,
      },
    },
    {
      // Ids only in a valid source line: an ordinary write (#5126).
      name: "Write",
      id: "toolu_sourced",
      input: {
        file_path: join(h.brain, "notes/sourced.md"),
        content: `Ship provisioned.\n\nSource: Gmail, Penelope, 2026-07-12, "Voyage", thread ${THREAD}\n`,
      },
    },
    {
      name: "Bash",
      id: "toolu_bash",
      input: { command: `printf 'thread ${THREAD}\\n' >> notes/voyage.md` },
    },
    {
      // Looks outside the brain, reaches into it through `..`.
      name: "Write",
      id: "toolu_dotdot",
      input: {
        file_path: join(h.scratch, "../brain/notes/dotdot.md"),
        content: `Thread ${THREAD} has the plan.\n`,
      },
    },
    {
      // Looks outside the brain, reaches into it through a link.
      name: "Write",
      id: "toolu_link",
      input: {
        file_path: join(h.scratch, "notes-link/linked.md"),
        content: `Thread ${THREAD} has the plan.\n`,
      },
    },
    {
      name: "Write",
      id: "toolu_scratch",
      input: { file_path: join(h.scratch, "ids.txt"), content: `${THREAD}\n` },
    },
    {
      // The worker's own /tmp, not a directory the host names as shared: beyond the rule under the plan (#6062).
      name: "Write",
      id: "toolu_own",
      input: { file_path: join(h.own, "ids.md"), content: `Thread ${THREAD} has the plan.\n` },
    },
    {
      // Outside the worker's /tmp: its working directory, the brain, by another name (#6062).
      name: "Write",
      id: "toolu_proc",
      input: {
        file_path: "/proc/self/cwd/notes/proc.md",
        content: `Thread ${THREAD} has the plan.\n`,
      },
    },
    { name: "Bash", id: "toolu_grep", input: { command: `grep -rn ${THREAD} notes` } },
  ];
  const bodies: { messages?: { content?: unknown }[] }[] = [];
  let version: string | undefined;
  const origin = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/messages") return Response.json({});
      const body = (await request.json()) as {
        tools?: unknown[];
        messages?: { content?: unknown }[];
      };
      if (!body.tools?.length) return nativeModelReply();
      bodies.push(body);
      return nativeModelReply(calls[bodies.length - 1]);
    },
  });
  const timer = setTimeout(() => h.controller.abort(), watchdogMs(60000));
  try {
    for await (const message of query({
      prompt: "Note the voyage plan.",
      options: {
        cwd: h.brain,
        settingSources: [],
        model: "claude-sonnet-4-6",
        maxTurns: calls.length + 2,
        permissionMode: "default",
        allowedTools: ["Read", "Write", "Edit", "Bash"],
        ...h.wiring,
        abortController: h.controller,
        env: {
          HOME: h.home,
          CLAUDE_CONFIG_DIR: join(h.home, ".claude"),
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ANTHROPIC_BASE_URL: origin.url.origin,
          ANTHROPIC_API_KEY: "odysseus-offline-only-key",
          ANTHROPIC_AUTH_TOKEN: undefined,
          CLAUDE_CODE_OAUTH_TOKEN: undefined,
          CLAUDE_CODE_USE_BEDROCK: "",
          CLAUDE_CODE_USE_VERTEX: "",
          CLAUDE_CODE_USE_FOUNDRY: "",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    }))
      if (message.type === "system" && message.subtype === "init")
        version = message.claude_code_version;
    expect(version, "NOTE_NATIVE_INSTALLED_RUNTIME_EXECUTED").toBe(MEASURED_RUNTIME.claudeCode);
    expect(bodies.length, "NOTE_NATIVE_EVERY_CALL_ANSWERED").toBe(calls.length + 1);
    const answer = (id: string) => resultText(bodies.at(-1)!, id) ?? "";
    const refused = ["toolu_write", "toolu_edit", "toolu_bash", "toolu_dotdot", "toolu_link"];
    expect(
      Object.fromEntries(refused.map((id) => [id, answer(id)])),
      "NOTE_NATIVE_REFUSAL_IS_THE_RULES",
    ).toEqual(Object.fromEntries(refused.map((id) => [id, expect.stringContaining(ID_REFUSAL)])));
    for (const id of refused)
      expect(answer(id), `NOTE_NATIVE_REFUSAL_NOT_STALE ${id}`).not.toContain(
        STALE_SAFETY_ADMISSION,
      );
    expect(answer("toolu_bash"), "NOTE_NATIVE_SHELL_GUIDANCE").toContain(
      "A shell command that may write into the brain",
    );
    for (const name of ["plan.md", "dotdot.md", "linked.md"])
      expect(
        existsSync(join(h.brain, "notes", name)),
        `NOTE_NATIVE_WRITE_NOT_WRITTEN ${name}`,
      ).toBe(false);
    expect(
      readFileSync(join(h.brain, "notes/sourced.md"), "utf8"),
      "NOTE_NATIVE_SOURCED_WRITTEN",
    ).toContain(`thread ${THREAD}`);
    expect(readFileSync(voyage, "utf8"), "NOTE_NATIVE_EDIT_AND_SHELL_NOT_WRITTEN").toBe(VOYAGE);
    // Outside the brain, and a read-only search of it: the rule does not reach them (ruling O1).
    expect(answer("toolu_scratch"), "NOTE_NATIVE_OUTSIDE_WRITE_NOT_REFUSED").not.toContain(
      ID_REFUSAL,
    );
    expect(
      existsSync(join(h.scratch, "ids.txt"))
        ? readFileSync(join(h.scratch, "ids.txt"), "utf8")
        : null,
      "NOTE_NATIVE_OUTSIDE_WRITE_WRITTEN",
    ).toBe(`${THREAD}\n`);
    // The worker's own /tmp under the turn's plan: the rule does not reach it (#6062, ruling O2).
    expect(answer("toolu_own"), "NOTE_NATIVE_OWN_TMP_NOT_REFUSED").not.toContain(ID_REFUSAL);
    expect(
      existsSync(join(h.own, "ids.md")) ? readFileSync(join(h.own, "ids.md"), "utf8") : null,
      "NOTE_NATIVE_OWN_TMP_WRITTEN",
    ).toBe(`Thread ${THREAD} has the plan.\n`);
    // Outside its /tmp, a name that leads into the brain through a link the worker did not make: checked.
    expect(answer("toolu_proc"), "NOTE_NATIVE_OUTSIDE_TMP_CHECKED").toContain(ID_REFUSAL);
    expect(existsSync(join(h.brain, "notes/proc.md")), "NOTE_NATIVE_OUTSIDE_TMP_NOT_WRITTEN").toBe(
      false,
    );
    expect(answer("toolu_grep"), "NOTE_NATIVE_READ_ONLY_SEARCH_RAN").toContain(
      `notes/voyage.md:5:Source: Gmail, Penelope, 2026-07-12, "Voyage", thread ${THREAD}`,
    );
  } finally {
    clearTimeout(timer);
    origin.stop(true);
    await h.close();
  }
}, 90000);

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
