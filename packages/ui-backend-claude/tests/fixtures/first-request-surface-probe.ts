/**
 * #5697: what a new interactive Claude chat sends on its first request, and
 * what its plain follow-up turns add, through the production turn assembly,
 * the pinned runtime, the managed worker and the loopback inference relay.
 * The caller (`captureOffline`) confines everything to loopback and hides the
 * host's managed Claude settings; the model is a local stub.
 */
import { createHash } from "node:crypto";
import { chmodSync, cpSync, linkSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spyOn } from "bun:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { openDatabase } from "@schlessera/brain/internal";
import { restrictedReadPaths } from "@schlessera/brain-host-runtime";
import { INFERENCE_PLACEHOLDER, processStateLedger, startInferenceRelay } from "@schlessera/brain-host-runtime/internal";
import {
  createKeyedLock,
  sessionPromptContext,
  sessionPromptContextLocation,
} from "@schlessera/brain-ui-sdk/server";
import type { ClientEnvironment } from "@schlessera/brain-ui-sdk/protocol";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { until } from "../../../../tests/helpers/until.js";
import { fixtureBrain, git } from "../../../../tests/fixtures/provider-history-brain.js";
import {
  createFixtureWorkerStartupView,
  prepareFixtureWorkerSandbox,
} from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { replaceNativeStartupAcquisitionForFixture } from "../../../ui-server/tests/helpers/fixture-native-startup.js";
import { envSnapshot } from "../../src/config/env.js";
import { brainInventoryEntry } from "../../src/brain-tool-forwarder.js";
import { createClaudeSdkTurn } from "../../src/sdk-options.js";
import { DEFAULT_PROFILES } from "../../src/profiles.js";
import { DEFAULT_ALLOWED_TOOLS } from "../../src/tool-policy.js";
import { createTurnLockBinding } from "../../src/turn-lock.js";
import * as requestShape from "../../src/session-request-shape.js";

const scratch = process.argv[2]!;
const PRODUCTION_MODEL = DEFAULT_PROFILES[0]!.model!;
const sdkRequire = createRequire(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
const CLAUDE_BINARY = [
  `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`,
  `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}-musl/claude`,
]
  .map((id) => {
    try {
      return sdkRequire.resolve(id);
    } catch {
      return undefined;
    }
  })
  .find((path): path is string => path !== undefined)!;

/** The project files `brain-template` ships (at 0.45.1), verbatim. */
export const TEMPLATE_CLAUDE_MD = `@node_modules/@schlessera/brain/CONTRACT.md

# my-brain

<!-- brain:generated:bootstrap -->
This is an **uninitialized brain**. It has the default structure (\`me/\`,
\`context/\`, \`notes/\`) and one example note, but no personalized taxonomy yet.

**Next step:** run **\`/brain-init\`**. The interview asks a few questions about
you and what you want to track, then generates your directory taxonomy, seeds
\`me/identity.md\`, registers the MCP server, and rewrites this file's generated
sections.

Until then the CLI already works: \`brain add "a thought"\` captures a note and
\`brain search "hello"\` finds the example note in \`notes/\`.
<!-- /brain:generated:bootstrap -->

<!--
Everything OUTSIDE the brain:generated markers above is yours. /brain-init and
/brain-module only rewrite the marked regions; anything you add here is kept
verbatim across regenerations. Put your own house rules, links, and notes below.
-->
`;
const TEMPLATE_MCP = JSON.stringify({
  mcpServers: { brain: { command: "bun", args: ["node_modules/.bin/brain", "mcp"] } },
});
const TEMPLATE_SETTINGS = JSON.stringify({
  permissions: { allow: ["Bash(brain:*)", "Bash(bun:*)", "Read", "Edit", "Write"], deny: [] },
});

/** One desktop browser after its device probe answered: the same on every turn. */
export const DESKTOP: ClientEnvironment = {
  formFactor: "desktop",
  camera: true,
  microphone: true,
  geolocation: true,
  viewportWidth: 750,
  locale: "en-GB",
  timeZone: "Europe/Athens",
};

export interface SurfaceExchange {
  turn: number;
  main: boolean;
  raw: string;
  answer: Record<string, unknown>;
}
/** One turn of a chat, changing only what it names from the turn before. */
export interface SurfaceTurn {
  label: string;
  client?: ClientEnvironment;
  posture?: "voice";
  taint?: boolean;
  journal?: boolean;
  codeChanges?: boolean;
  turnBudgetMs?: number;
  budgetContext?: string;
  /** What the deployment configured (#6503); absent, every per-deployment capability. */
  configured?: ("compute" | "apify" | "github" | "google")[];
  /** Turn 0 only: run as a hosted session 0.46.0's pins never reached (#6501, #6502). */
  preRelease?: boolean;
  /** Before this turn, the owner edits `CLAUDE.md`, one skill's description and adds a skill. */
  guidanceChanged?: boolean;
}

/** The CLI built-ins 0.46.0 keeps out of a new hosted session (#6501). */
export const HOSTED_UNUSED_0460 = [
  "Workflow",
  "EnterPlanMode",
  "ExitPlanMode",
  "EnterWorktree",
  "ExitWorktree",
  "ReportFindings",
];
/** What the owner writes before a `guidanceChanged` turn. */
export const CHANGED_GUIDANCE = {
  claudeMd: "Odysseus keeps the mast log in notes/voyage.md.",
  skill: "penelope-weaves",
  description: "Odysseus reviews the day's voyage notes before landfall.",
  /** The new description of the fixture's first existing skill. */
  edited: "Odysseus captures one thought from the voyage.",
};
/**
 * The configured warn/stop limits as `inferenceBudgetLimits`
 * (packages/ui-server/src/brain/turn-budgets.ts) renders the default policy:
 * a session's fixed append carries them (provider-history.md, option B).
 */
export const DEFAULT_LIMITS =
  "Host inference limits (list-price limits, not subscription invoices; complete): turn: warn $100; stop $200; unpriced token warn unconfigured; stop 512000000. session: warn $2000; stop $4000; unpriced token warn unconfigured; stop 8000000000. day: warn $2000; stop $4000; unpriced token warn unconfigured; stop 8000000000. Stops preserve partial work for review.";
/** As `inferenceBudgetContext` renders one crossed warning threshold. */
export const TURN_WARNING =
  "turn warning threshold reached; finish the current result within the remaining limit and preserve partial work. Warnings are visual only in voice posture; do not speak them.";
const BUDGET_MS = 1_800_000;
const FIRST_LOAD: ClientEnvironment = { ...DESKTOP };
delete FIRST_LOAD.camera;
delete FIRST_LOAD.microphone;
/** Each turn after the first changes exactly one input from the turn before it. */
export const SURFACE_CHATS: Record<string, SurfaceTurn[]> = {
  plain: [{ label: "new chat" }, { label: "plain follow-up" }, { label: "plain follow-up" }],
  // #6503: a deployment without Gmail, Calendar, Apify, external compute or GitHub.
  unconfigured: [{ label: "new chat, no per-deployment capability configured", configured: [] }],
  // A hosted chat created before 0.46.0, resumed by it (#6501, #6502).
  legacy: [
    { label: "chat created before 0.46.0", preRelease: true },
    { label: "plain follow-up" },
    { label: "plain follow-up" },
  ],
  // #5697 C6: does a resumed session see the owner's changed guidance?
  guidance: [
    { label: "new chat" },
    { label: "CLAUDE.md and skills changed", guidanceChanged: true },
  ],
  variants: [
    { label: "new chat, before the device probe answered", client: FIRST_LOAD },
    { label: "device probe answered (camera, microphone)" },
    { label: "plain follow-up" },
    { label: "reading column 750px -> 800px", client: { ...DESKTOP, viewportWidth: 800 } },
    { label: "voice posture", client: { ...DESKTOP, viewportWidth: 800 }, posture: "voice" },
    { label: "back to the default posture", client: { ...DESKTOP, viewportWidth: 800 } },
    { label: "session tainted", client: { ...DESKTOP, viewportWidth: 800 }, taint: true },
    { label: "change journal unavailable", client: { ...DESKTOP, viewportWidth: 800 }, taint: true, journal: false },
    { label: "code-changes switch on", client: { ...DESKTOP, viewportWidth: 800 }, taint: true, journal: false, codeChanges: true },
    { label: "turn budget 30 -> 60 minutes", client: { ...DESKTOP, viewportWidth: 800 }, taint: true, journal: false, codeChanges: true, turnBudgetMs: 3_600_000 },
    { label: "budget warning crossed", client: { ...DESKTOP, viewportWidth: 800 }, taint: true, journal: false, codeChanges: true, turnBudgetMs: 3_600_000, budgetContext: TURN_WARNING },
    { label: "budget warning cleared", client: { ...DESKTOP, viewportWidth: 800 }, taint: true, journal: false, codeChanges: true, turnBudgetMs: 3_600_000 },
  ],
};

export interface SurfaceCapture {
  turns: SurfaceTurn[];
  exchanges: SurfaceExchange[];
  /** The SDK systemPrompt option each turn assembled. */
  appends: unknown[];
  /** The fact keys the session's prompt context counted as delivered after each turn. */
  delivered: string[][];
  /** Turn records still holding unacknowledged facts after each turn. */
  unacknowledged: number[];
  /** The whole sandbox note the session counted as delivered after each turn (#6506). */
  sandboxNotes: string[];
  /** Absolute brain path, so a reader can tell fixture paths from content. */
  brain: string;
  /** The skills the fixture brain ships, by directory name. */
  skills: string[];
  claudeMd: string;
  contract: string;
  /** Where the runtime said its credential came from, per turn: never the host's managed helper. */
  apiKeySources: string[];
  /** The MCP servers and their state as the runtime reported them at start, per turn. */
  mcpServers: unknown[];
  /** Each turn's host-context records (#6505), as the backend reported them. */
  resends: unknown[][];
}

const retainShape = requestShape.retainSessionRequestShape;
/**
 * What a release before 0.46.0 left for a hosted session it created: none of
 * this release's six removals in its retained selection, no bundled-skill pin
 * and no compact bridge schemas (#6504). Its digest is that release's. The
 * first turn is assembled from that record, so its request is the one that
 * release sent: the native selection, the environment and the bridge tools
 * all follow the retained shape.
 */
function assembledAsPreRelease<T>(brain: string, assemble: () => T): T {
  const spy = spyOn(requestShape, "retainSessionRequestShape").mockImplementation(
    (shapeBrain, session, _resumed, ...rest) => {
      retainShape(shapeBrain, session, false, ...rest);
      const env = envSnapshot();
      sessionPromptContext(
        env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"),
        brain,
        session,
      ).retained(["claudeRequestShape"], ({ claudeRequestShape }) => {
        const earlier = { ...(claudeRequestShape as Record<string, unknown>) };
        delete earlier.bundledSkillsAndWorkflows;
        delete earlier.bridgeSchemas;
        earlier.disallowedTools = (earlier.disallowedTools as string[]).filter(
          (name) => !HOSTED_UNUSED_0460.includes(name),
        );
        const { version, disallowedTools, toolSearch, brainBridge, totalTokensReminder } = earlier;
        return {
          claudeRequestShape: {
            ...earlier,
            selectionDigest: createHash("sha256")
              .update(
                JSON.stringify({
                  version,
                  disallowedTools,
                  toolSearch,
                  ...(brainBridge ? { brainBridge } : {}),
                  ...(totalTokensReminder ? { totalTokensReminder } : {}),
                }),
              )
              .digest("hex"),
          },
        };
      });
      // Read back as any later turn does: the saved record, validated.
      return retainShape(shapeBrain, session, true, ...rest);
    },
  );
  try {
    return assemble();
  } finally {
    spy.mockRestore();
  }
}

function stubBridge() {
  const unused = async () => {
    throw new Error("Unused fixture capability");
  };
  return {
    emit() {},
    checkpointPermission() {},
    async requestPermission() {
      return { behavior: "allow" as const };
    },
    proposePolicyChange: unused,
    askUser: unused,
    askUserList: unused,
    askUserRank: unused,
    askUserForm: unused,
    getLocation: unused,
    requestMask: unused,
    requestImageMarkup: unused,
    queryActivity: unused,
    inboxList: unused,
    inboxGet: unused,
    inboxAdd: unused,
    resolveAction: unused,
    completeShare: unused,
    referenceAccess: unused,
    compute: unused,
    apify: unused,
    github: unused,
    google: unused,
    readAttachment: unused,
    webAccess: unused,
    readBrainBase: unused,
    applyBrain: unused,
  };
}

async function run(chat: string): Promise<SurfaceCapture> {
  const turns = SURFACE_CHATS[chat]!;
  const brain = fixtureBrain(scratch, chat);
  // The brain as the template ships it: the project CLAUDE.md, the core
  // package's skills, the brain MCP server and the template's settings.
  mkdirSync(join(brain, "node_modules/.bin"), { recursive: true });
  // An installed package, not a link: the runtime refuses a CLAUDE.md import
  // that resolves outside the project without an approval nobody gives here.
  const installed = join(brain, "node_modules/@schlessera/brain");
  mkdirSync(installed, { recursive: true });
  for (const file of ["package.json", "CONTRACT.md"])
    cpSync(resolve("packages/core", file), join(installed, file));
  const brainCli = resolve("packages/core/src/cli/brain.ts");
  const brainEntry = join(brain, "node_modules/.bin/brain");
  writeFileSync(brainEntry, `#!/usr/bin/env bun\nimport ${JSON.stringify(brainCli)};\n`);
  chmodSync(brainEntry, 0o755);
  writeFileSync(join(brain, ".mcp.json"), TEMPLATE_MCP);
  writeFileSync(join(brain, "CLAUDE.md"), TEMPLATE_CLAUDE_MD);
  mkdirSync(join(brain, ".claude/skills"), { recursive: true });
  writeFileSync(join(brain, ".claude/settings.json"), TEMPLATE_SETTINGS);
  const skills = readdirSync(resolve("packages/core/skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const skill of skills)
    cpSync(resolve("packages/core/skills", skill), join(brain, ".claude/skills", skill), {
      recursive: true,
    });
  writeFileSync(join(brain, ".gitignore"), ".brain/\n.brain-kit-ui/\nworkspaces/\nbrain.db*\nnode_modules/\n");
  git(brain, "add", ".");
  git(brain, "commit", "-m", "Odysseus installs the template");
  openDatabase(join(brain, ".brain-index/brain.db")).close();
  mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
  mkdirSync(join(brain, "workspaces/ithaca"), { recursive: true });

  const home = join(scratch, `home-${chat}`);
  mkdirSync(join(home, ".claude"), { recursive: true });
  const capture: SurfaceCapture = {
    turns,
    exchanges: [],
    appends: [],
    delivered: [],
    unacknowledged: [],
    sandboxNotes: [],
    brain,
    skills,
    claudeMd: TEMPLATE_CLAUDE_MD,
    contract: readFileSync(resolve("packages/core/CONTRACT.md"), "utf8"),
    apiKeySources: [],
    mcpServers: [],
    resends: [],
  };
  let turnIndex = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/messages") return Response.json({});
      const raw = await request.text();
      const body = JSON.parse(raw);
      const main = body.tools?.some((tool: { name: string }) => tool.name === "Read") === true;
      const text = main ? "Odysseus checks the mast." : JSON.stringify({ title: "Odysseus checks the mast" });
      capture.exchanges.push({
        turn: turnIndex,
        main,
        raw,
        answer: { role: "assistant", content: [{ type: "text", text }] },
      });
      const events = [
        {
          type: "message_start",
          message: {
            id: `msg_odysseus_${capture.exchanges.length}`,
            type: "message",
            role: "assistant",
            model: body.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      ];
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const relay = startInferenceRelay({
    upstream: server.url.origin,
    routes: ["/v1/messages"],
    credentials: { "x-api-key": "offline-odysseus" },
  });
  linkSync(relay.socketPath, join(relay.dir, "inference.sock"));
  const proxy = Bun.serve({
    unix: join(relay.dir, "proxy.sock"),
    fetch() {
      return new Response("Unused fixture proxy", { status: 403 });
    },
  });
  chmodSync(join(relay.dir, "proxy.sock"), 0o600);
  const readPaths = restrictedReadPaths([
    CLAUDE_BINARY,
    brainCli,
    brainEntry,
    brainInventoryEntry(),
    resolve("packages/core/package.json"),
  ]);
  const turnEnvironment = {
    // As `turnEnv` keeps the host's PATH: the template's MCP entry runs `bun`.
    PATH: process.env.PATH!,
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };
  try {
    let sessionId: string | undefined;
    for (turnIndex = 0; turnIndex < turns.length; turnIndex++) {
      const spec = turns[turnIndex]!;
      if (spec.guidanceChanged) {
        writeFileSync(join(brain, "CLAUDE.md"), `${TEMPLATE_CLAUDE_MD}\n${CHANGED_GUIDANCE.claudeMd}\n`);
        const added = join(brain, ".claude/skills", CHANGED_GUIDANCE.skill);
        mkdirSync(added, { recursive: true });
        writeFileSync(
          join(added, "SKILL.md"),
          `---\nname: ${CHANGED_GUIDANCE.skill}\ndescription: ${CHANGED_GUIDANCE.description}\n---\n\nRead notes/voyage.md.\n`,
        );
        const edited = join(brain, ".claude/skills", skills[0]!, "SKILL.md");
        const before = readFileSync(edited, "utf8");
        const after = before.replace(/^description: .*$/m, `description: ${CHANGED_GUIDANCE.edited}`);
        if (after === before) throw new Error("The fixture skill's description was not edited");
        writeFileSync(edited, after);
      }
      const controller = new AbortController();
      const view = createFixtureWorkerStartupView(brain);
      const sandbox = {
        ...prepareFixtureWorkerSandbox(brain, {
          profile: "governed",
          areas: ["scratch", "workspaces"],
          codeChanges: spec.codeChanges === true,
        }),
        readPaths,
        commandPolicy: {
          hash: null,
          deny: [],
          confirm: [],
          outwardAllow: [],
          taint: () => (spec.taint ? { eventId: 7, source: "web_fetch" } : null),
        },
        scopePolicy: {
          max_files_changed: 1_000,
          max_minutes: 120,
          max_tool_calls: 500,
          max_bytes_written: 4 * 1024 ** 3,
        },
        noteFacts: {
          history: { journal: spec.journal !== false, userRevert: spec.journal !== false },
        },
      };
      const turnLock = createTurnLockBinding({
        turn: { pendingReleases: new Map(), ended: false },
        writeLock: createKeyedLock(),
        lockWaitMs: 1000,
        log() {},
      });
      const timer = setTimeout(() => controller.abort(), watchdogMs(60_000));
      let turn: ReturnType<typeof createClaudeSdkTurn> | undefined;
      capture.resends.push([]);
      try {
        const assemble = () => createClaudeSdkTurn({
          backend: { brainPath: brain },
          hostInference: { proxyDir: relay.dir, placeholders: { ANTHROPIC_API_KEY: INFERENCE_PLACEHOLDER } },
          turnEnvironment,
          req: {
            prompt: `Odysseus checks voyage step ${turnIndex}.`,
            sessionId,
            signal: controller.signal,
            turnId: `odysseus-surface-${turnIndex}`,
            applicationAuthority: "server",
            workerStartupView: view,
            workerSandbox: sandbox as never,
            client: spec.client ?? DESKTOP,
            turnBudgetMs: spec.turnBudgetMs ?? BUDGET_MS,
            sessionBudgetLimits: DEFAULT_LIMITS,
            ...(spec.budgetContext ? { budgetContext: spec.budgetContext } : {}),
            ...(spec.configured ? { configuredCapabilities: spec.configured } : {}),
            ...(spec.posture ? { posture: spec.posture, enforceAllowedTools: true, noGrantSurface: true } : {}),
            bridge: {
              ...stubBridge(),
              activity(event: { kind: string }) {
                if (event.kind === "host_context_resend") capture.resends[turnIndex]!.push(event);
              },
            } as never,
          },
          profile: {
            id: "fixture",
            label: "Fixture",
            model: PRODUCTION_MODEL,
            billing: "api",
            requiredEnvKeys: [],
            buildEnv: () => ({}),
          },
          abortController: controller,
          allowedTools: [...DEFAULT_ALLOWED_TOOLS],
          confirmPatterns: [],
          turnLock,
          log() {},
        });
        turn = spec.preRelease ? assembledAsPreRelease(brain, assemble) : assemble();
        capture.appends.push(turn.options.systemPrompt);
        turn.startBrainTools?.();
        let success = false;
        for await (const message of query({ prompt: turn.prompt, options: turn.options })) {
          if (message.type === "system" && message.subtype === "init")
            capture.apiKeySources.push(String(message.apiKeySource)),
              capture.mcpServers.push(message.mcp_servers);
          if (message.type === "assistant")
            for (const block of message.message.content)
              if (block.type === "text") turn.observeAnswerText(block.text);
          if (message.type === "result") {
            if (message.subtype !== "success") throw new Error(JSON.stringify(message));
            sessionId = message.session_id;
            success = true;
          }
        }
        if (!success || !sessionId) throw new Error("Missing successful SDK session result");
      } finally {
        clearTimeout(timer);
        await turn?.finishWorker();
        turnLock.close();
        view.cleanup();
      }
      // The host keeps prompt context under its own native root, not the worker's.
      const env = envSnapshot();
      const { dir, name } = sessionPromptContextLocation(
        env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"),
        brain,
        sessionId!,
      );
      const state = JSON.parse(readFileSync(join(dir, name), "utf8"));
      capture.delivered.push(Object.keys(state.delivered ?? {}).sort());
      capture.sandboxNotes.push(state.delivered?.sandbox ?? "");
      capture.unacknowledged.push(
        Object.values(state.turns ?? {}).filter((turn: any) => turn.facts !== undefined).length,
      );
    }
    await until(() => processStateLedger().turnTempHeld === 0, "worker cleanup settled", 10_000);
    return capture;
  } finally {
    proxy.stop(true);
    relay.stop();
    server.stop(true);
  }
}

// The test imports this module's constants; only `captureOffline` runs it.
if (import.meta.main) {
  const restore = replaceNativeStartupAcquisitionForFixture();
  try {
    const captures: Record<string, SurfaceCapture> = {};
    for (const chat of Object.keys(SURFACE_CHATS)) captures[chat] = await run(chat);
    writeFileSync(join(scratch, "requests.json"), JSON.stringify(captures));
  } finally {
    restore();
  }
}
