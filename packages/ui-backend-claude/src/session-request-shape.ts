/** Host-owned native selection, fixed before a session's first provider request. */
import { sessionPromptContext } from "@schlessera/brain-ui-sdk/server";
import { moduleToolDefinitions, type ModuleToolDefinition } from "./brain-module-tools.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { envSnapshot } from "./config/env.js";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";

export class SessionRosterIncompatibleError extends BackendRequestError {
  readonly errorClass = FIRST_PARTY_FAILURE_CLASSES.session_roster_incompatible;
  constructor() {
    super(
      "session_roster_incompatible: this session's retained tools conflict with current mandatory exclusions. Resume under its compatible authority or start a new conversation.",
    );
  }
}

export const HOST_UNUSED_BUILTINS = Object.freeze([
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "RemoteTrigger",
  "SendMessage",
  "ListAgents",
  // #6501: no hosted surface uses these. Plan mode resets to `default` at the
  // next turn and has no plan-review card; the runtime's own worktrees sit
  // outside the host's managed ones; a Workflow outlives the turn's worker;
  // and no hosted view renders ReportFindings.
  "Workflow",
  "EnterPlanMode",
  "ExitPlanMode",
  "EnterWorktree",
  "ExitWorktree",
  "ReportFindings",
]);
export interface ClaudeSessionRequestShape {
  version: 4 | 5;
  /** Present only on sessions created with the static hosted read bridge. */
  brainBridge?: 1;
  /**
   * The module tools a bridged session was created with (#4381), listed
   * unchanged on resume whatever the brain's configuration selects by then.
   */
  brainModuleTools?: readonly ModuleToolDefinition[];
  /**
   * The bridge's instructions a session was created with (#4416), sent
   * unchanged on resume. Absent on a bridged session created before them.
   */
  brainInstructions?: string;
  selectionDigest: string;
  disallowedTools: string[];
  /** null means the original setting is unknown: retain legacy unpinned behavior. */
  toolSearch: "true" | "false" | null;
  /**
   * Present only on sessions created with the runtime's token countdown pinned
   * off (#5696). A session created before keeps the runtime's own default, so
   * its system prompt stays byte-identical on resume.
   */
  totalTokensReminder?: "off";
  /**
   * Present only on hosted sessions created with the runtime's bundled skills
   * and its Workflow tool pinned off (#6502). A session created before keeps
   * the runtime's own default, so its tools stay byte-identical on resume.
   */
  bundledSkillsAndWorkflows?: "off";
  /**
   * Present only on sessions created with the compact `show_block`,
   * `ask_user_form` and `ask_user_list` schemas (#6504). A session created
   * before keeps the original ones, so its tools stay byte-identical on resume.
   */
  bridgeSchemas?: "compact";
}
const invalid = () => new Error("Invalid saved Claude session request shape");
const digest = (
  roster: string[],
  toolSearch: ClaudeSessionRequestShape["toolSearch"],
  brainBridge?: 1,
  totalTokensReminder?: "off",
  bundledSkillsAndWorkflows?: "off",
  bridgeSchemas?: "compact",
  brainModuleTools?: readonly ModuleToolDefinition[],
  brainInstructions?: string,
) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        version: brainBridge ? 5 : 4,
        disallowedTools: roster,
        toolSearch,
        ...(brainBridge ? { brainBridge } : {}),
        // Absent from the digest of a record that predates it (#5696).
        ...(totalTokensReminder ? { totalTokensReminder } : {}),
        // Absent from the digest of a record that predates it (#6502).
        ...(bundledSkillsAndWorkflows ? { bundledSkillsAndWorkflows } : {}),
        // Absent from the digest of a record that predates it (#6504).
        ...(bridgeSchemas ? { bridgeSchemas } : {}),
        // Absent from the digest of a record that predates it (#4381).
        ...(brainModuleTools ? { brainModuleTools } : {}),
        // Absent from the digest of a record that predates it (#4416).
        ...(brainInstructions ? { brainInstructions } : {}),
      }),
    )
    .digest("hex");
const shapeKeys = (shape: ClaudeSessionRequestShape) =>
  [
    "disallowedTools",
    "selectionDigest",
    "toolSearch",
    "version",
    ...(shape.version === 5 ? ["brainBridge"] : []),
    ...("totalTokensReminder" in shape ? ["totalTokensReminder"] : []),
    ...("bundledSkillsAndWorkflows" in shape ? ["bundledSkillsAndWorkflows"] : []),
    ...("bridgeSchemas" in shape ? ["bridgeSchemas"] : []),
    ...(shape.version === 5 && "brainModuleTools" in shape ? ["brainModuleTools"] : []),
    ...(shape.version === 5 && "brainInstructions" in shape ? ["brainInstructions"] : []),
  ]
    .sort()
    .join(",");

/**
 * The selection and its presence marker live atomically beside the retained
 * append, not in an independently losable sidecar. The prompt-context store
 * reads and writes them for this module (`retained`); neither field is sent to
 * the provider.
 */
export function retainSessionRequestShape(
  brain: string,
  session: string,
  resumed: boolean,
  candidate: string[],
  legacy: string[],
  env: Readonly<Record<string, string | undefined>> = envSnapshot(),
  toolSearch: "true" | "false" | null = null,
  brainBridge?: 1,
  /** Whether a new session pins the runtime's bundled skills and workflows off (#6502). */
  bundledOff = false,
  brainModuleTools?: readonly ModuleToolDefinition[],
  brainInstructions?: string,
): ClaudeSessionRequestShape {
  const root = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  const validate = (value: unknown): ClaudeSessionRequestShape => {
    const shape = value as ClaudeSessionRequestShape | undefined;
    if (
      !shape ||
      typeof shape !== "object" ||
      Array.isArray(shape) ||
      ![4, 5].includes(shape.version) ||
      Object.keys(shape).sort().join(",") !== shapeKeys(shape) ||
      (shape.version === 5 && shape.brainBridge !== 1) ||
      ("totalTokensReminder" in shape && shape.totalTokensReminder !== "off") ||
      ("bundledSkillsAndWorkflows" in shape && shape.bundledSkillsAndWorkflows !== "off") ||
      ("bridgeSchemas" in shape && shape.bridgeSchemas !== "compact") ||
      ("brainModuleTools" in shape && !moduleToolDefinitions(shape.brainModuleTools)) ||
      ("brainInstructions" in shape &&
        (typeof shape.brainInstructions !== "string" || !shape.brainInstructions)) ||
      !Array.isArray(shape.disallowedTools) ||
      shape.disallowedTools.length === 0 ||
      !shape.disallowedTools.every((name) => typeof name === "string" && name.length > 0) ||
      new Set(shape.disallowedTools).size !== shape.disallowedTools.length ||
      !shape.disallowedTools.includes("AskUserQuestion") ||
      shape.selectionDigest !==
        digest(
          shape.disallowedTools,
          shape.toolSearch,
          shape.brainBridge,
          shape.totalTokensReminder,
          shape.bundledSkillsAndWorkflows,
          shape.bridgeSchemas,
          shape.brainModuleTools,
          shape.brainInstructions,
        ) ||
      ![null, "true", "false"].includes(shape.toolSearch)
    )
      throw invalid();
    return shape;
  };
  let selected: ClaudeSessionRequestShape | undefined;
  sessionPromptContext(root, brain, session).retained(
    ["claudeRequestShapeInitialized", "claudeRequestShape"],
    (state) => {
      if (state.claudeRequestShapeInitialized !== undefined) {
        if (state.claudeRequestShapeInitialized !== true) throw invalid();
        const saved = validate(state.claudeRequestShape);
        if (!legacy.every((name) => saved.disallowedTools.includes(name)))
          throw new SessionRosterIncompatibleError();
        selected = saved;
        return undefined;
      }
      if (state.claudeRequestShape !== undefined) throw invalid();
      const selectedRoster = resumed ? legacy : candidate;
      if (!legacy.every((name) => selectedRoster.includes(name))) throw invalid();
      const selectedPin = resumed ? null : toolSearch;
      const bridge = resumed ? undefined : brainBridge;
      const modules = bridge ? brainModuleTools : undefined;
      const instructions = bridge ? brainInstructions : undefined;
      // Only a session this release creates is pinned: a legacy snapshot
      // already sent the runtime's countdown in its system prompt (#5696).
      const reminder = resumed ? undefined : ("off" as const);
      // Likewise: a legacy snapshot already listed the bundled skills and the
      // Workflow tool (#6502).
      const bundled = resumed || !bundledOff ? undefined : ("off" as const);
      // And the original bridge schemas (#6504).
      const schemas = resumed ? undefined : ("compact" as const);
      selected = validate({
        version: bridge ? 5 : 4,
        selectionDigest: digest(
          selectedRoster,
          selectedPin,
          bridge,
          reminder,
          bundled,
          schemas,
          modules,
          instructions,
        ),
        disallowedTools: selectedRoster,
        toolSearch: selectedPin,
        ...(bridge ? { brainBridge: bridge } : {}),
        ...(reminder ? { totalTokensReminder: reminder } : {}),
        ...(bundled ? { bundledSkillsAndWorkflows: bundled } : {}),
        ...(schemas ? { bridgeSchemas: schemas } : {}),
        ...(modules ? { brainModuleTools: modules } : {}),
        ...(instructions ? { brainInstructions: instructions } : {}),
      });
      return { claudeRequestShapeInitialized: true, claudeRequestShape: selected };
    },
  );
  return selected!;
}
