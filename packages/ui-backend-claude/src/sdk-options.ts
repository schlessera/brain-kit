import { BRIDGE_MCP_PREFIX } from "@schlessera/brain-ui-sdk/tool-contracts";
import { addAskDeferralBackstop, createAskDeferral, type AskDeferral } from "./ask-deferral.js";
import { createBridgedTurnReservation } from "./brain-tool-reservation.js";
import type { BrainBridgeInventory } from "./brain-module-tools.js";
import {
  BRAIN_BRIDGE_INSTRUCTIONS,
  createBrainToolForwarder,
  startBrainToolWorker,
} from "./brain-tool-forwarder.js";
import { HOST_UNUSED_BUILTINS, retainSessionRequestShape } from "./session-request-shape.js";
import {
  workerProviderCredentials,
  INFERENCE_PLACEHOLDER,
  TURN_TEMP_LEFT_FACT,
  turnTempLeftFact,
  WORKER_EGRESS_DIR,
  RTK_WORKER_ENV,
  workerCommandPolicyNote,
  workerOutwardNote,
  prepareWorkerSandbox,
  prepareWorkerSandboxAsync,
  workerSandboxNote,
  workerSandboxWarnings,
  WORKER_SCRATCH,
  WORKER_XDG_DIRS,
  outputStagingLimit,
  turnTempLimit,
  launchLimits,
  resolveTurnTempLimits,
  workerNoteLimits,
  type WorkerLimitReport,
  WORKER_STATE,
  resolveWorkerStateLimits,
} from "@schlessera/brain-host-runtime";
import { mergeLimitReports } from "./limit-reports.js";
import { AGENT_INFERENCE_CREDENTIAL_ENV } from "@schlessera/brain-ui-sdk/server";
import { promptPrefixFingerprint } from "@schlessera/brain-ui-sdk/server";
import { createClaudeTitleUsageCollector } from "./title-usage.js";
import {
  NATIVE_WRITE_TOOLS,
  outsideSessionCapabilities,
  toolAvailabilityRefusal,
} from "./tool-availability.js";
import { claudePromptContext, acknowledgeClaudeContext } from "./prompt-context.js";
import { describeClient } from "@schlessera/brain-ui-sdk/server";
import { autonomousSystemPrompt } from "./autonomous-prompt.js";
import { ASK_USER_FORM_TOOL_NAME } from "./ask-user-form-tool.js";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  CalendarRoster,
  ChatImageAttachment,
  ClientEnvironment,
  StartTurnRequest,
  TurnFailure,
} from "@schlessera/brain-ui-sdk/server";
import {
  buildSystemPromptAppend,
  FastOutputUnavailableError,
} from "@schlessera/brain-ui-sdk/server";
import { type TurnTempAccess } from "@schlessera/brain-ui-sdk/server";
import {
  isThinkingLevel,
  stateRoomCopy,
  stateRoomWarning,
} from "@schlessera/brain-ui-sdk/protocol";
import type { HostContextMiss } from "@schlessera/brain-ui-sdk/protocol";
import { QUERY_ACTIVITY_TOOL_NAME } from "./activity-tool.js";
import {
  APIFY_TOOL_NAMES,
  COMPUTE_TOOL_CONTRACTS,
  DEPLOYMENT_CAPABILITIES,
  type DeploymentCapability,
  GITHUB_READ_TOOL_NAMES,
  GITHUB_TOOL_NAMES,
  CALENDAR_TOOL_NAMES,
  GMAIL_TOOL_NAMES,
  GOOGLE_TOOL_NAMES,
  READ_ATTACHMENT_TOOL_NAME,
  REQUEST_SECRET_TOOL_NAME,
  SCHEDULE_TOOL_NAMES,
  UNNAMED_DEPLOYMENT_CAPABILITIES,
  visibleToolName,
} from "@schlessera/brain-ui-sdk/server";
import {
  HOSTED_APPLICATION_TOOL_NAMES,
  hostedApplicationToolName,
  LEGACY_APPLICATION_TOOL_NAMES,
} from "./application-tool-names.js";
import { DEFAULT_ALLOWED_TOOLS } from "./tool-policy.js";
import { createBrainUiMcpServer, ASK_USER_TOOL_NAME } from "./ask-user-tool.js";
import { ASK_USER_LIST_TOOL_NAME } from "./ask-user-list-tool.js";
import { ASK_USER_RANK_TOOL_NAME } from "./ask-user-rank-tool.js";
import { envSnapshot, ambientExecConfig, operatorAdmittedEnvNames } from "./config/env.js";
import { GET_LOCATION_TOOL_NAME } from "./location-tool.js";
import { MASK_TOOL_NAME } from "./mask-tool.js";
import { MARKUP_TOOL_NAME } from "./markup-tool.js";
import { userMessage } from "./turn-input.js";
import { SHOW_BLOCK_TOOL_NAME, withShowBlockTerminal } from "./show-block-tool.js";
import type { BackendLogFn, ClaudeBackendOptions } from "./options.js";
import type { InferenceProfile } from "./profiles.js";
import { createPermissionWiring } from "./permission-hooks.js";
import { CLAUDE_INFERENCE_ENV, createWorkerSpawn, turnPromotion } from "./worker-spawn.js";
import {
  createTurnTempPressureHook,
  createTurnTempTool,
  TURN_TEMP_TOOL_NAME,
} from "./turn-temp-tool.js";
import { workerStateLimit } from "./worker-state.js";
import { claudeAutonomousEnvelope } from "./autonomous-envelope.js";
import { claudeEffort } from "./effort.js";
import { CLEARED_API_CREDENTIALS, NEUTRALISED_SETTINGS } from "./subscription.js";
import {
  RELAYED_TURN_SETTINGS,
  RELAYED_TURN_TRAFFIC_ENV,
  telemetryConfigured,
} from "./relayed-turn-traffic.js";
import type { TurnLockBinding } from "./turn-lock.js";

/**
 * The in-worker brain MCP server's compute tools (#3107). A hosted turn
 * reaches external compute only through the host's `mcp__brain-ui__brain_compute_*`
 * tools, which bind its caller, policy, approval and credentials; the worker
 * copies would admit without any of them. Disallowed in every session, so the
 * tool list never depends on configuration (provider-history.md).
 */
export const IN_WORKER_COMPUTE_TOOLS: readonly string[] = Object.freeze(
  COMPUTE_TOOL_CONTRACTS.map((contract) => `mcp__brain__${contract.name}`),
);
/**
 * The in-worker brain MCP server's fixed Apify tools (#3788). That server
 * registers `brain_apify_*` unconditionally, but a worker holds neither the
 * token nor the ledger (`HOST_ONLY_SECRET_ENV`), so every call there refuses
 * with `ledger_unset`, under the same names and descriptions as the host's
 * working `mcp__brain-ui__brain_apify_*` tools. Disallowed in every session,
 * like compute, so the tool list never depends on configuration.
 */
const IN_WORKER_APIFY_TOOLS: readonly string[] = Object.freeze(
  Object.values(APIFY_TOOL_NAMES).map((name) => `mcp__brain__${name}`),
);
/** The prompt-brief keys of the compute contracts, as `SurfaceTools` names them. */
const COMPUTE_SURFACE_KEYS = [
  ["computeHealth", "brain_compute_health"],
  ["computePlan", "brain_compute_plan"],
  ["computeRun", "brain_compute_run"],
  ["computeStatus", "brain_compute_status"],
  ["computeCancel", "brain_compute_cancel"],
  ["computeCollect", "brain_compute_collect"],
] as const;

export interface ClaudeSdkTurn {
  options: Options;
  prompt: string | AsyncIterable<SDKUserMessage>;
  /**
   * The turn is held to the subscription (subscription.ts): its prompt may be
   * released only after the account the CLI selected has been checked.
   */
  subscriptionOnly: boolean;
  /** Flag-settings env values the host pinned itself; the settings check accepts exactly these. */
  pinnedSettingsEnv?: Readonly<Record<string, string>>;
  /** The session's fixed speed, which the prompt gate holds the runtime to (#4310). */
  outputSpeed?: import("@schlessera/brain-ui-sdk/protocol").OutputSpeed;
  /** Starts the owned forwarding worker alongside native runtime initialization. */
  startBrainTools?(): void;
  finishWorker(): Promise<void>;
  sdkInitialized(): void;
  /** The resource limits this turn's workers hit (#1660): so far, and once they have exited. */
  workerLimits: { current(): WorkerLimitReport; settled(): Promise<WorkerLimitReport> };
  /** A worker-state refusal or stop (#1625), reported as the turn's failure. */
  workerFailure(): TurnFailure | undefined;
  /** Why an ordinary worker did not start (#2790): the error its spawn once threw to the SDK. */
  workerStartFailure(): unknown;
  workerStateRoom(): import("@schlessera/brain-ui-sdk/protocol").StateRoomObservation | undefined;
  /** Each streamed piece of the answer, for the turn-temp purge's linked-file guard (#1703). */
  observeAnswerText(text: string): void;
}

/**
 * One environment for everything a turn on `profile` spawns: the profile's
 * declared credential names are part of the agent audience (config/env.ts),
 * and the rtk hook shells out before the SDK does, so both must see the same
 * filtered set rather than the server's own. The boot probe uses it too.
 */
export function turnEnv(profile: InferenceProfile): Record<string, string | undefined> {
  const env = { ...envSnapshot(profile.requiredEnvKeys), ...profile.buildEnv(), ...RTK_WORKER_ENV };
  // After the profile's own env, so nothing a profile builds can put an API
  // credential back under a turn that is not declared as API-billed.
  if (profile.billing !== "api") Object.assign(env, CLEARED_API_CREDENTIALS);
  return env;
}

/**
 * The route the server selects for a turn: the profile's baseUrl (built into
 * its environment), else the host's `ANTHROPIC_BASE_URL`, else first-party
 * inference. Turn admission names the recipient from its origin (#2695).
 */
export function selectedInferenceUpstream(
  turnEnvironment: Readonly<Record<string, string | undefined>> | undefined,
): string {
  return (turnEnvironment?.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
}

/** Origin qualification happens before replacing the selected route with the relay. */
export function firstPartyInferenceUpstream(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  try {
    const url = new URL(selectedInferenceUpstream(env));
    return (
      url.origin === "https://api.anthropic.com" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/**
 * The provider and transport selectors the subscription guard already clears
 * (`CLEARED_API_CREDENTIALS`): every `CLAUDE_CODE_USE_*` provider switch and
 * the Unix-socket transport. Used only to name an early refusal; the
 * runtime's own provider policy is the guard on a direct turn.
 */
const ROUTE_SELECTOR_ENV = Object.keys(CLEARED_API_CREDENTIALS).filter(
  (name) => name.startsWith("CLAUDE_CODE_USE_") || name === "ANTHROPIC_UNIX_SOCKET",
);

/** The one provider a fast session may use, enforced by the runtime itself (#4310, ruling 2026-11-27). */
const FAST_PROVIDER_PIN = Object.freeze({
  allowedProviders: Object.freeze(["anthropic"] as const),
});

/**
 * Why a fast session cannot be served on this turn's route (#4310), before
 * anything persists or starts; undefined when the route qualifies. The pinned
 * runtime serves fast output through the relay (keyless qualification:
 * `speed: "fast"` on the wire, `fast_mode_state: "on"`). Here the inherited
 * upstream must be the first-party origin, and a selector the host can see
 * that routes elsewhere is named early. On a direct turn the runtime's own
 * provider policy (`FAST_PROVIDER_PIN`) is the guard, proven in force at the
 * prompt gate; a relayed turn's route is qualified by the relay.
 */
function fastOutputRouteRefusal(
  inheritedEnv: Readonly<Record<string, string | undefined>>,
  autonomous: boolean,
): string | undefined {
  if (autonomous) return "autonomous turns run at standard speed";
  const selector = ROUTE_SELECTOR_ENV.find((name) => {
    const value = inheritedEnv[name];
    return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
  });
  if (selector)
    return `not_first_party: ${selector} routes this profile away from the provider's first-party API`;
  if (!firstPartyInferenceUpstream(inheritedEnv))
    return "not_first_party: this profile's upstream is not the provider's first-party origin";
  return undefined;
}

/**
 * Whether a direct fast turn runs under the runtime's first-party provider
 * policy, from the settings report the runtime itself returns (maintainer
 * ruling 2026-11-27 on #4310). Admission needs POSITIVE proof: a complete
 * report without errors whose effective policy is exactly the pin. brain-kit
 * names no route selector here; the runtime refuses every non-first-party
 * route (base URL, socket, cloud or gateway provider) under that policy.
 * Undefined means proven.
 */
export function directFastRouteRefusal(settings: unknown): string | undefined {
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    return "not_first_party: the runtime reported no settings";
  const report = settings as { effective?: unknown; sources?: unknown; errors?: unknown };
  if (!report.effective || typeof report.effective !== "object" || Array.isArray(report.effective))
    return "not_first_party: the runtime reported no effective settings";
  if (!Array.isArray(report.sources))
    return "not_first_party: the runtime reported no settings sources";
  if (report.errors !== undefined && (!Array.isArray(report.errors) || report.errors.length > 0))
    return "not_first_party: the runtime reported settings it could not read";
  const allowed = (report.effective as { allowedProviders?: unknown }).allowedProviders;
  if (!isFastProviderPin(allowed))
    return "not_first_party: the runtime's first-party provider policy is not in force (a managed policy tier may replace it)";
  // The runtime enforces the policy tier only, and the effective value can
  // come from project or user settings. The report names a source but not
  // its origin, so the policy tier must hold exactly the pin this turn set:
  // an admin tier that replaced or merged into it never reads as the pin
  // (#4894 round 4 F1).
  const policy = (report.sources as unknown[]).filter(
    (entry) =>
      !!entry &&
      typeof entry === "object" &&
      (entry as { source?: unknown }).source === "policySettings",
  );
  const pinned = policy.length === 1 ? (policy[0] as { settings?: unknown }).settings : undefined;
  if (
    !pinned ||
    typeof pinned !== "object" ||
    Array.isArray(pinned) ||
    Object.keys(pinned).length !== 1 ||
    !isFastProviderPin((pinned as { allowedProviders?: unknown }).allowedProviders)
  )
    return "not_first_party: the runtime's provider policy tier does not hold the first-party pin this turn set (a managed policy tier replaced it, or another settings source supplied it)";
  return undefined;
}

const isFastProviderPin = (value: unknown) =>
  Array.isArray(value) && value.length === 1 && value[0] === "anthropic";

/**
 * The tool-search setting a new bridged session retains, and so the one its
 * brain subprocesses evaluate configuration under: on only behind a relay to
 * the first-party origin (#4306, #4325 F23).
 */
export function bridgedToolSearch(
  hostInference: unknown,
  inheritedEnv: Readonly<Record<string, string | undefined>>,
): "true" | "false" {
  return hostInference && firstPartyInferenceUpstream(inheritedEnv) ? "true" : "false";
}

interface ClaudeSdkTurnOptions {
  /** Host-only resolved inventory; an absent or failed proof keeps project stdio. */
  brainBridgeInventory?: BrainBridgeInventory;
  identity?: import("@schlessera/brain-host-runtime").WorkerNoteFacts["identity"];
  /** Private single-turn handoff held strictly for launch-failure invalidation/re-probe (#4398). */
  hostQualification?: import("@schlessera/brain-host-runtime").WorkerHostQualificationHandoff;
  backend: ClaudeBackendOptions;
  /** One resolved environment selects both host observation storage and native runtime state. */
  turnEnvironment?: Record<string, string | undefined>;
  /** Concrete host-prepared transport only; ordinary selection/route/lifetime are owned by its caller. */
  hostInference?: {
    proxyDir: string;
    baseUrl?: string;
    /** An API-billed profile's placeholders; absent for the host Claude login. */
    placeholders?: Readonly<Record<string, string>>;
  };
  fileVersions?: import("@schlessera/brain-host-runtime").NativeFileVersions;
  req: StartTurnRequest;
  profile: InferenceProfile;
  abortController: AbortController;
  allowedTools: readonly string[];
  confirmPatterns: readonly RegExp[];
  turnLock: TurnLockBinding;
  log: BackendLogFn;
  /**
   * A restricted autonomous turn's relay observer (#5612 item 50): its refusals are the evidence the turn's failure
   * needs to be the host's.
   */
  relayObserve?: (event: import("@schlessera/brain-host-runtime").InferenceRelayEvent) => void;
  /**
   * Each request that relay sends upstream, before it leaves (#5612 F1 review F1): a refusal identity it carries to the
   * provider no longer binds the turn's failure.
   */
  relayForwarding?: (
    sent: import("@schlessera/brain-host-runtime").InferenceRelayForwarding,
  ) => void;
  /** A follow-up was sent that no turn has taken in yet (#6498); see `createAskDeferral`. */
  followUpUndelivered?: () => boolean;
}

export function createClaudeSdkTurn(options: ClaudeSdkTurnOptions): ClaudeSdkTurn {
  if (
    options.hostInference &&
    (options.req.autonomous ||
      (options.profile.billing === "api") !== Boolean(options.hostInference.placeholders))
  ) {
    throw new Error(
      "The prepared Claude inference transport requires an ordinary turn and its profile's own credential placeholders.",
    );
  }
  // An autonomous turn gets the restricted envelope (#676): only the relay
  // route out, a placeholder credential and no ambient project configuration.
  const envelope =
    options.req.autonomous?.containment === "restricted"
      ? claudeAutonomousEnvelope(
          options.profile,
          turnEnv(options.profile),
          (path) => {
            if (!path.endsWith("/count_tokens")) options.req.startupTiming?.received();
          },
          options.relayObserve,
          options.relayForwarding,
        )
      : undefined;
  try {
    const turn = assembleClaudeSdkTurn(options, envelope);
    if (options.req.autonomous) return turn;
    let collector: ReturnType<typeof createClaudeTitleUsageCollector> | undefined;
    const spawn = turn.options.spawnClaudeCodeProcess!;
    let attempted = false;
    turn.options.spawnClaudeCodeProcess = (input) => {
      if (!attempted) {
        attempted = true;
        // Respect operator telemetry and opt-outs in the actual launch env.
        // Merely assembling options never opens an observability listener.
        const configured = telemetryConfigured(
          input.env,
          options.hostInference ? (options.turnEnvironment ?? turnEnv(options.profile)) : undefined,
        );
        if (!configured) {
          try {
            collector = createClaudeTitleUsageCollector();
            Object.assign(input.env, collector.env);
            Object.assign((turn.options.env ??= {}), collector.env);
          } catch {
            /* Observability unavailable: retain unknown coverage. */
          }
        }
      }
      return spawn(input);
    };
    const finish = turn.finishWorker;
    let settled: Promise<void> | undefined;
    turn.finishWorker = () =>
      (settled ??= (async () => {
        try {
          await finish();
        } finally {
          const evidence = collector?.snapshot() ?? { receipts: [], coverage: "unknown" as const };
          collector?.stop();
          try {
            options.req.bridge.activity?.({ kind: "claude_title_usage", ...evidence });
          } catch {
            /* Observability must not fail the observed turn. */
          }
        }
      })());
    return turn;
  } catch (error) {
    envelope?.relay.stop();
    throw error;
  }
}

/** The bridge handlers a turn binds and the tools it auto-allows (#2519). */
interface ClaudeToolRoster {
  askUser: StartTurnRequest["bridge"]["askUser"];
  askUserList: StartTurnRequest["bridge"]["askUserList"];
  askUserRank: StartTurnRequest["bridge"]["askUserRank"];
  askUserForm: StartTurnRequest["bridge"]["askUserForm"];
  getLocation: StartTurnRequest["bridge"]["getLocation"];
  requestMask: StartTurnRequest["bridge"]["requestMask"];
  requestImageMarkup: StartTurnRequest["bridge"]["requestImageMarkup"];
  proposePolicyChange: StartTurnRequest["bridge"]["proposePolicyChange"];
  queryActivity: StartTurnRequest["bridge"]["queryActivity"];
  /** Whether the turn registers its own size-limited /tmp tool. */
  turnTempTool: boolean;
  /** Whether the server owns application, so legacy writers migrate to its tools. */
  hosted: boolean;
  /** The SDK `allowedTools`, in the order the provider sees them. */
  allowed: string[];
}

/** The host's application tools that the default allowlist already grants. */
const DEFAULT_APPLICATION_GRANTS: ReadonlySet<string> = new Set(
  DEFAULT_ALLOWED_TOOLS.map(hostedApplicationToolName),
);

export function computeToolRoster(
  req: StartTurnRequest,
  allowedTools: readonly string[],
): ClaudeToolRoster {
  // Bind current handlers; interactive schema presence never grants authority.
  const askUser = req.bridge.askUser;
  const getLocation = req.bridge.getLocation;
  // The mask editor is the one bridge tool that needs EYES: it opens an editor
  // and then blocks on a region someone has to paint. A turn that declared it
  // has no grant surface has nobody to paint it, so its handler is withheld.
  // The full interactive schema stays registered; mandatory call-time hooks
  // refuse it before permission cards, including settings auto-allows. See
  // docs/decisions/voice-permission.md. Location, activity,
  // show_block and ask_user ask nothing of a viewer, so they are unaffected.
  const requestMask = req.noGrantSurface === true ? undefined : req.bridge.requestMask;
  // The markup editor (#3975) needs eyes for the same reason, and is withheld
  // the same way: registered, refused at call time, never auto-allowed here.
  const requestImageMarkup =
    req.noGrantSurface === true ? undefined : req.bridge.requestImageMarkup;
  // The list card needs eyes for the same reason: up to thirty rows of chips
  // that someone has to read and tap. It is not in the voice posture, so it is
  // withheld here rather than appended into an allowlist that left it out.
  const askUserList = req.noGrantSurface === true ? undefined : req.bridge.askUserList;
  const askUserRank = req.noGrantSurface === true ? undefined : req.bridge.askUserRank;
  const askUserForm = req.noGrantSurface === true ? undefined : req.bridge.askUserForm;
  const proposePolicyChange =
    !req.autonomous && !req.noGrantSurface && req.posture !== "voice"
      ? req.bridge.proposePolicyChange
      : undefined;
  const queryActivity = req.bridge.queryActivity;
  // Usage and purge of the worker's own size-limited /tmp (#1703): scoped to
  // it by the server's held descriptor, so it needs no approval. Not in the
  // restricted envelope, whose roster is exact server authority.
  const turnTempTool = !req.autonomous;
  const hosted =
    (!req.autonomous && req.applicationAuthority === "server") || Boolean(req.bridge.applyBrain);
  // Registration is stable across interactive profiles/postures (#2048 A).
  // Native writers keep their auto-allow on governed typed turns; the hook
  // refuses them on strict/voice turns before any settings or remembered grant.
  // Keep server writers alongside the natives, with their existing authority.
  const allowed = [
    ...new Set(
      allowedTools.flatMap((name) => {
        if (!hosted) return [name];
        const migrated = hostedApplicationToolName(name);
        return !req.autonomous && (name === "Write" || name === "Edit")
          ? [name, migrated]
          : [migrated];
      }),
    ),
  ];
  if (req.bridge.readBrainBase) allowed.push(`${BRIDGE_MCP_PREFIX}brain_read_base`);
  // Application permission lives in the server. The operations the default
  // allowlist leaves out are callable tools here, never authority: every
  // executor goes through the server-owned route.
  if (req.bridge.applyBrain && !req.noGrantSurface)
    allowed.push(
      ...HOSTED_APPLICATION_TOOL_NAMES.filter((name) => !DEFAULT_APPLICATION_GRANTS.has(name)),
    );
  // An autonomous roster is exact server authority, including bridge tools.
  if (!req.autonomous) {
    // Auto-allow the in-process MCP tools so they never trip a permission
    // prompt (ask-user is itself the question channel; location consent is
    // handled by the browser's geolocation prompt).
    if (askUser) allowed.push(ASK_USER_TOOL_NAME);
    if (askUserList) allowed.push(ASK_USER_LIST_TOOL_NAME);
    if (askUserRank) allowed.push(ASK_USER_RANK_TOOL_NAME);
    if (askUserForm) allowed.push(ASK_USER_FORM_TOOL_NAME);
    if (getLocation) allowed.push(GET_LOCATION_TOOL_NAME);
    // Auto-allowed like the other bridge tools: the approval is the editor
    // itself — nothing happens unless the user paints and confirms.
    if (requestMask) allowed.push(MASK_TOOL_NAME);
    // The same: nothing is written unless the user draws and sends a layer.
    if (requestImageMarkup) allowed.push(MARKUP_TOOL_NAME);
    // Read-only over the host's own record — strictly narrower than the
    // file/tool access the model already has.
    if (queryActivity) allowed.push(QUERY_ACTIVITY_TOOL_NAME);
    if (turnTempTool) allowed.push(TURN_TEMP_TOOL_NAME);
    for (const [name, handler] of [
      ["inbox_list", "inboxList"],
      ["inbox_get", "inboxGet"],
    ] as const)
      if (req.bridge[handler]) allowed.push(visibleToolName(name, BRIDGE_MCP_PREFIX));
    if (!req.noGrantSurface && req.posture !== "voice")
      for (const [name, handler] of [
        ["inbox_add", "inboxAdd"],
        ["resolve_action", "resolveAction"],
        ["complete_share", "completeShare"],
      ] as const)
        if (req.bridge[handler]) allowed.push(visibleToolName(name, BRIDGE_MCP_PREFIX));
    // The host owns reference authority and refuses per call (#2432); an
    // approval card would add nothing a grant does not already decide.
    if (req.bridge.referenceAccess)
      allowed.push(
        visibleToolName("reference_source", BRIDGE_MCP_PREFIX),
        visibleToolName("reference_worktree", BRIDGE_MCP_PREFIX),
        visibleToolName("reference_read", BRIDGE_MCP_PREFIX),
      );
    // External compute (#3108): the host decides authority and shows its own
    // per-use approval card for a run, so a runtime card would ask twice.
    if (req.bridge.compute)
      allowed.push(
        ...COMPUTE_TOOL_CONTRACTS.map((contract) =>
          visibleToolName(contract.name, BRIDGE_MCP_PREFIX),
        ),
      );
    // Apify (#3162): the host decides every call and asks per exact run; a
    // tool-level card would add a rememberable grant that authorizes nothing.
    if (req.bridge.apify && !req.noGrantSurface && req.posture !== "voice")
      allowed.push(
        ...Object.values(APIFY_TOOL_NAMES).map((name) => visibleToolName(name, BRIDGE_MCP_PREFIX)),
      );
    // Attachment reads (#3154): the host authorizes each id against this
    // session's own references; a card would ask to read what the user sent.
    if (req.bridge.readAttachment)
      allowed.push(visibleToolName(READ_ATTACHMENT_TOOL_NAME, BRIDGE_MCP_PREFIX));
    // GitHub reads (#3797): the host holds the credential and taints the
    // session; like the web tools they run without a card.
    if (req.bridge.github)
      allowed.push(
        ...GITHUB_READ_TOOL_NAMES.map((name) => visibleToolName(name, BRIDGE_MCP_PREFIX)),
      );
    // GitHub writes (#3798): the host checks the policy allow-list and asks
    // per exact write on its own card; a runtime card would ask twice and
    // offer a rememberable grant. Voice and no-grant turns keep the runtime
    // gate, which refuses them before the host is reached.
    if (req.bridge.github && !req.noGrantSurface && req.posture !== "voice")
      allowed.push(
        visibleToolName(GITHUB_TOOL_NAMES.create, BRIDGE_MCP_PREFIX),
        visibleToolName(GITHUB_TOOL_NAMES.comment, BRIDGE_MCP_PREFIX),
      );
    // Gmail (#4207): the host decides every call under the turn's policy,
    // posture included (a voice turn runs only what standing admission
    // admits, ruling 6), and asks on its own card where one is needed; a
    // runtime card would ask twice and offer a rememberable grant.
    if (req.bridge.google)
      allowed.push(...GOOGLE_TOOL_NAMES.map((name) => visibleToolName(name, BRIDGE_MCP_PREFIX)));
    // The secret capture card (#5703): the card is the owner's own decision, so
    // a runtime card would only ask twice. Voice and no-grant turns keep the
    // runtime gate, which refuses them before the host is reached.
    if (req.bridge.requestSecret && !req.noGrantSurface && req.posture !== "voice")
      allowed.push(visibleToolName(REQUEST_SECRET_TOOL_NAME, BRIDGE_MCP_PREFIX));
    // The schedule tools (#916): listing reads the host's own store. Creating
    // and cancelling wait for the host's per-use card, so a runtime card would
    // ask twice and offer a rememberable grant. Voice and no-grant turns keep
    // the runtime gate, which refuses them before the host is reached.
    if (req.bridge.schedules && !req.noGrantSurface && req.posture !== "voice")
      allowed.push(
        ...Object.values(SCHEDULE_TOOL_NAMES).map((name) =>
          visibleToolName(name, BRIDGE_MCP_PREFIX),
        ),
      );
    // No side effect and no host handler: the block is part of the answer, and
    // an approval card for drawing a table would be the surface asking
    // permission to answer.
    allowed.push(SHOW_BLOCK_TOOL_NAME);
  }
  return {
    askUser,
    askUserList,
    askUserRank,
    askUserForm,
    getLocation,
    requestMask,
    requestImageMarkup,
    proposePolicyChange,
    queryActivity,
    turnTempTool,
    hosted,
    allowed,
  };
}

/**
 * The runtime's per-session token countdown, off (#5696). The environment
 * variable outranks the `totalTokensReminder` setting and the remote flag that
 * otherwise defaults it on.
 */
const TOKEN_REMINDER_OFF: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_TOTAL_TOKENS_REMINDER: "off",
});

/**
 * The runtime's bundled skills and its Workflow tool, off (#6502). A hosted brain
 * chat lists the brain's own skills from its project settings; the bundled ones
 * maintain the runtime itself. `plugin-authoring` is not covered by the switch.
 */
const BUNDLED_SKILLS_AND_WORKFLOWS_OFF: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
});

/** The environment a turn's subprocesses run with, and the provider keys its worker keeps. */
export function turnChildEnvironment(
  options: Pick<ClaudeSdkTurnOptions, "turnEnvironment" | "hostInference" | "profile">,
  envelope: ReturnType<typeof claudeAutonomousEnvelope> | undefined,
) {
  const { profile } = options;
  const inheritedEnv = envelope?.env ?? options.turnEnvironment ?? turnEnv(profile);
  // Only the explicitly selected internal transport changes inference auth.
  // Other provider/command environment compatibility remains #1666 work.
  const inferenceEnv = options.hostInference
    ? {
        ...CLEARED_API_CREDENTIALS,
        ...(options.hostInference.placeholders ?? {
          CLAUDE_CODE_OAUTH_TOKEN: INFERENCE_PLACEHOLDER,
        }),
        ANTHROPIC_UNIX_SOCKET: `${WORKER_EGRESS_DIR}/inference.sock`,
        ANTHROPIC_BASE_URL: options.hostInference.baseUrl ?? "http://localhost",
        ...RELAYED_TURN_TRAFFIC_ENV,
        // Retained session selection is applied after roster assembly.
        ENABLE_TOOL_SEARCH: "false",
      }
    : undefined;
  // The relay holds the profile's credential, so the variables it names stay on the host.
  const filteredEnv = inferenceEnv
    ? Object.fromEntries(
        Object.entries(inheritedEnv).filter(
          ([name]) =>
            !profile.requiredEnvKeys.includes(name) &&
            // An operator who admits an agent-only key explicitly keeps it.
            !(
              AGENT_INFERENCE_CREDENTIAL_ENV.includes(name) &&
              !operatorAdmittedEnvNames().includes(name)
            ),
        ),
      )
    : { ...inheritedEnv };
  const childEnv: Record<string, string | undefined> = { ...filteredEnv, ...inferenceEnv };
  // The provider keys a governed or strict worker keeps (#1666): the Claude
  // CLI's own inference variables (placeholders on a relayed turn), the
  // profile's declared credential and what an operator admits. The launcher
  // withholds every other provider key, and the note names what stays.
  const credentialEnv = [
    ...CLAUDE_INFERENCE_ENV,
    ...profile.requiredEnvKeys,
    ...operatorAdmittedEnvNames(),
  ];
  const providerKeys = workerProviderCredentials(childEnv, credentialEnv).kept.filter(
    (name) => !inferenceEnv || !(name in inferenceEnv),
  );
  return { inferenceEnv, inheritedEnv, filteredEnv, childEnv, credentialEnv, providerKeys };
}

/** The worker's writable areas and limits, and the note the agent reads about them. */
function prepareSandboxNote(
  options: ClaudeSdkTurnOptions,
  envelope: ReturnType<typeof claudeAutonomousEnvelope> | undefined,
  providerKeys: string[],
  turnTempTool: boolean,
) {
  const { backend, req, confirmPatterns, log } = options;
  // One resolution of the worker's writable areas feeds both its mounts and
  // the note the agent reads, so the two cannot disagree (#1626).
  const legacySummary =
    req.autonomous?.persistence === "none" &&
    !req.autonomous.containment &&
    req.autonomous.allowedTools.every((name) => ["Read", "Glob", "Grep"].includes(name));
  const sandbox = envelope
    ? {
        ...prepareWorkerSandbox(backend.brainPath, {
          restricted: true,
          maintenance: backend.maintenance,
        }),
        ...(req.workerProviderMasks ? { providerMasks: req.workerProviderMasks } : {}),
        ...(req.workerDataTree ? { dataTree: req.workerDataTree } : {}),
      }
    : (req.workerSandbox ??
      prepareWorkerSandbox(backend.brainPath, {
        maintenance: backend.maintenance,
        codeChanges: false,
        legacyWorkspaceNote: legacySummary,
      }));
  for (const warning of workerSandboxWarnings(sandbox)) log("warn", warning);
  // The same for its resource limits (#1660).
  const limits = launchLimits({});
  // The runtime-state allowance is one of the stated limits, from the same
  // resolved value the worker's tmpfs is mounted with (#1625).
  const stateLimits = resolveWorkerStateLimits(backend.workerState ?? {});
  // And so is turn temp's, next to the tool that frees it (#1703).
  const turnTempLimits = resolveTurnTempLimits(backend.turnTemp ?? {});
  // Only the nonpersistent read-only summary keeps its historical prompt text.
  // This rendering plan never becomes the launched sandbox or a write grant.
  const renderSandboxNote = (temp: typeof turnTempLimits) =>
    [
      workerSandboxNote(
        sandbox,
        {
          ...(options.identity ? { identity: options.identity } : {}),
          ...(options.hostInference ? { egress: true } : {}),
          providerKeys,
          // An interactive turn states its budget once, in the `timeout` fact (#6506).
          ...(!req.autonomous && req.turnBudgetMs && req.turnBudgetMs > 0
            ? { hardTimeoutFact: TIMEOUT_FACT }
            : { hardTimeoutMs: req.turnBudgetMs }),
          limits: [
            ...workerNoteLimits(limits.status),
            workerStateLimit(stateLimits),
            turnTempLimit(temp.allowanceBytes, turnTempTool ? TURN_TEMP_TOOL_NAME : undefined),
            outputStagingLimit(),
          ],
        },
        legacySummary,
      ),
      workerCommandPolicyNote(req.autonomous ? undefined : sandbox.commandPolicy, confirmPatterns),
      req.autonomous
        ? ""
        : workerOutwardNote(Boolean(options.hostInference), sandbox.commandPolicy?.taint?.()),
    ]
      .filter(Boolean)
      .join("\n\n");
  return {
    sandbox,
    limits,
    stateLimits,
    turnTempLimits,
    sandboxNote: renderSandboxNote(turnTempLimits),
    renderSandboxNote,
  };
}

/** The new-tail fact that states the turn's hard budget; the sandbox note names it (#6506). */
const TIMEOUT_FACT = "timeout";
/** The new-tail fact sent as its changed lines once delivered (#6506). */
const SANDBOX_FACT = "sandbox";
/** The owned new-tail fact that carries how the chat's previous turn ended (#5690). */
const PREVIOUS_TURN_FACT = "previousTurn";
/** The owned new-tail facts, numbered oldest first, for earlier stops' notes not yet known delivered (#5690). */
const EARLIER_TURN_FACT = "earlierTurn";

/**
 * The system prompt append and, for an interactive turn, the prompt context
 * its first user message carries (#2519). The append is snapshotted once per
 * session; live facts travel only on the new user message.
 */
export function assemblePromptContext(
  backend: ClaudeBackendOptions,
  req: StartTurnRequest,
  roster: ClaudeToolRoster,
  sandbox: NonNullable<StartTurnRequest["workerSandbox"]>,
  sandboxNote: string,
  beforePrepare?: (contextId: string) => string | void,
) {
  const {
    askUser,
    askUserList,
    askUserRank,
    askUserForm,
    getLocation,
    requestMask,
    requestImageMarkup,
    proposePolicyChange,
    queryActivity,
    turnTempTool,
  } = roster;
  const contextId = req.sessionId ?? crypto.randomUUID();
  const context = req.autonomous
    ? undefined
    : claudePromptContext(backend.brainPath, contextId, undefined, req.sessionId !== undefined);
  const calendarTools = !!context && (req.sessionId === undefined || context.calendarRoster());
  // The secret capture card (#5703): a new session lists it; one retained before it never does.
  const secretTools = !!context && (req.sessionId === undefined || context.secretTools());
  // The per-deployment capabilities (#6503): chosen once, when the session is
  // created, from what the deployment has configured; a resumed session keeps
  // its own, so configuring one later reaches new sessions only.
  const capabilities = !context
    ? undefined
    : req.sessionId === undefined
      ? DEPLOYMENT_CAPABILITIES.filter((capability) =>
          (req.configuredCapabilities ?? UNNAMED_DEPLOYMENT_CAPABILITIES).includes(capability),
        )
      : context.capabilities();
  let append: string;
  if (context) {
    append = context.retainAppend(
      [
        buildAppend(
          backend,
          undefined,
          {
            policyChange: true,
            askUser: true,
            askUserList: true,
            askUserRank: true,
            askUserForm: true,
            location: true,
            mask: true,
            markup: true,
            activity: true,
            inbox: true,
            block: true,
            turnTemp: true,
            reference: true,
            compute: capabilities!.includes("compute"),
            github: capabilities!.includes("github"),
            google: capabilities!.includes("google"),
            calendarTools,
            secretTool: secretTools,
            schedules: capabilities!.includes("schedules"),
          },
          undefined,
        ),
        req.sessionBudgetLimits,
      ]
        .filter(Boolean)
        .join("\n\n"),
      req.sessionBudgetLimits ? { limits: req.sessionBudgetLimits } : {},
      Boolean(calendarTools),
      secretTools,
      capabilities,
    );
  } else {
    const brief =
      req.autonomous?.systemPromptAppend ??
      buildAppend(
        backend,
        req.client,
        {
          policyChange: Boolean(proposePolicyChange),
          askUser: Boolean(askUser),
          askUserList: Boolean(askUserList),
          askUserRank: Boolean(askUserRank),
          askUserForm: Boolean(askUserForm),
          location: Boolean(getLocation),
          mask: Boolean(requestMask),
          markup: Boolean(requestImageMarkup),
          activity: Boolean(queryActivity),
          inbox: Boolean(req.bridge.inboxList),
          block: true,
          turnTemp: turnTempTool,
          reference: Boolean(req.bridge.referenceAccess),
          compute: Boolean(req.bridge.compute),
          github: Boolean(req.bridge.github),
          google: Boolean(req.bridge.google),
        },
        req.turnBudgetMs,
      );
    append = brief ? `${brief}\n\n${sandboxNote}` : sandboxNote;
  }
  if (context) sandboxNote = beforePrepare?.(contextId) ?? sandboxNote;
  const available = (name: string) =>
    toolAvailabilityRefusal({ ...req, workerSandbox: sandbox }, name, capabilities) === undefined;
  const prepare = context
    ? () => {
        // How the previous turn ended, once, in the new tail (#5690): queued in the owned store only as the prompt is
        // released, so a turn its settings gate refuses persists nothing, and replay strips it by ownership.
        // Oldest first, each under its own key, so a newer earlier note never replaces an undelivered one.
        const queue = [
          ...(req.hostNote?.earlier ?? []).map(({ id, text }, index) => ({
            key: `${EARLIER_TURN_FACT}${index + 1}`,
            id,
            text,
          })),
          ...(req.hostNote
            ? [{ key: PREVIOUS_TURN_FACT, id: req.hostNote.id, text: req.hostNote.text }]
            : []),
        ];
        return context.prepare(
          req.prompt,
          {
            device: req.client
              ? describeClient(req.client)
              : "Device unknown; hardware probe results are withheld until known.",
            [SANDBOX_FACT]: sandboxNote,
            capabilities: JSON.stringify({
              posture: req.posture ?? "default",
              noGrantSurface: req.noGrantSurface === true,
              askUser: available("ask_user"),
              askUserList: available("ask_user_list"),
              askUserRank: available("ask_user_rank"),
              askUserForm: available("ask_user_form"),
              location: available("get_current_location"),
              mask: available("request_image_mask"),
              markup: available("request_image_markup"),
              policyChange: available("propose_policy_change"),
              activity: available("query_activity"),
              inbox: {
                list: available("inbox_list"),
                get: available("inbox_get"),
                add: available("inbox_add"),
                resolveAction: available("resolve_action"),
                completeShare: available("complete_share"),
              },
              reference: available("reference_source"),
              compute: available("brain_compute_run"),
              apify: available("brain_apify_discover"),
              attachments: available("read_attachment"),
              github: available("brain_github_issue_read"),
              // Named only in a session opened with them, so another's fact keeps its bytes.
              ...(capabilities?.includes("schedules")
                ? {
                    schedules: {
                      create: available(SCHEDULE_TOOL_NAMES.create),
                      list: available(SCHEDULE_TOOL_NAMES.list),
                      cancel: available(SCHEDULE_TOOL_NAMES.cancel),
                    },
                  }
                : {}),
              turnTemp: Boolean(turnTempTool),
            }),
            ...(req.turnBudgetMs && req.turnBudgetMs > 0
              ? {
                  [TIMEOUT_FACT]: `The host hard budget for this turn is ${req.turnBudgetMs} ms (about ${Math.round(req.turnBudgetMs / 60000)} minutes); finish inside this cap.`,
                }
              : {}),
            ...(req.sessionBudgetLimits ? { limits: req.sessionBudgetLimits } : {}),
            ...(req.budgetContext ? { budget: req.budgetContext } : {}),
          },
          // When it was sent, only when that is news (#5713). A changed sandbox note carries only its changed lines (#6506).
          { sendTime: req.sendTime, timeZone: req.client?.timeZone, byLine: [SANDBOX_FACT], queue },
        );
      }
    : undefined;
  return { contextId, context, append, prepare, calendarTools, secretTools, capabilities };
}

function assembleClaudeSdkTurn(
  options: ClaudeSdkTurnOptions,
  envelope: ReturnType<typeof claudeAutonomousEnvelope> | undefined,
): ClaudeSdkTurn {
  const { backend, req, profile, abortController, confirmPatterns, turnLock, log } = options;
  const roster = computeToolRoster(req, options.allowedTools);
  const { turnTempTool, hosted } = roster;
  const { inferenceEnv, inheritedEnv, filteredEnv, childEnv, credentialEnv, providerKeys } =
    turnChildEnvironment(options, envelope);
  // A fast session is refused before anything persists, never run at another speed (#4310).
  const fastRefusal =
    req.outputSpeed === "fast"
      ? fastOutputRouteRefusal(inheritedEnv, Boolean(req.autonomous))
      : undefined;
  if (fastRefusal) throw new FastOutputUnavailableError(fastRefusal);
  const { sandbox, limits, stateLimits, turnTempLimits, sandboxNote, renderSandboxNote } =
    prepareSandboxNote(options, envelope, providerKeys, turnTempTool);
  const mandatory = [
    "AskUserQuestion",
    ...IN_WORKER_COMPUTE_TOOLS,
    ...IN_WORKER_APIFY_TOOLS,
    ...(hosted || req.autonomous ? LEGACY_APPLICATION_TOOL_NAMES : []),
    ...(hosted && req.autonomous && (sandbox.profile !== "governed" || req.posture === "voice")
      ? NATIVE_WRITE_TOOLS
      : []),
  ];
  const inventory = options.brainBridgeInventory;
  const bridged = typeof inventory === "object" ? inventory : undefined,
    moduleTools = bridged?.moduleTools;
  const bridgeEligible =
    hosted &&
    (inventory === "core-only" || bridged !== undefined) &&
    turnTempLimits.allowanceBytes >= 8192;
  if (hosted && req.sessionId === undefined && !bridgeEligible) {
    // The original stdio server stays; this owner diagnostic never enters model inputs.
    const reason =
      inventory === "core-only" || bridged
        ? "temp_allowance"
        : inventory === "module-tools"
          ? "module_tools"
          : inventory === "module-writes"
            ? "module_writes"
            : "inventory_unavailable";
    try {
      log(
        "warn",
        `brain_bridge_fallback_${reason}: keeping the project brain stdio entry and tool search off.`,
      );
    } catch {
      /* Owner diagnostics never change the selected execution path. */
    }
  }
  let retained: ReturnType<typeof retainSessionRequestShape> | undefined;
  let bridgeReservation: ReturnType<typeof createBridgedTurnReservation> | undefined;
  const { contextId, context, append, prepare, calendarTools, secretTools, capabilities } =
    assemblePromptContext(backend, req, roster, sandbox, sandboxNote, (id) => {
      // Validate before prepare() persists this turn. Refused retries must leave
      // the saved prompt and pending-turn journal byte-identical.
      retained = retainSessionRequestShape(
        backend.brainPath,
        id,
        req.sessionId !== undefined,
        [...mandatory, ...(hosted ? HOST_UNUSED_BUILTINS : [])],
        mandatory,
        undefined,
        // Another project MCP server's late tools break the discovery rule (#4415).
        bridgeEligible && !bridged?.otherServers
          ? bridgedToolSearch(options.hostInference, inheritedEnv)
          : "false",
        bridgeEligible ? 1 : undefined,
        hosted,
        bridgeEligible ? moduleTools : undefined,
        bridgeEligible ? BRAIN_BRIDGE_INSTRUCTIONS : undefined,
      );
      if (retained.toolSearch === "true") {
        // Only the relay qualifies the route tool search needs; a direct turn's
        // inherited URL does not show where its native settings send it. Turning
        // the setting off would change the session's retained roster, so the
        // resume is refused by name instead (#4306, #4894 round 4 F2).
        if (!options.hostInference)
          throw new Error(
            "This session's tool search requires its relay to the first-party inference upstream, which this turn does not have.",
          );
        if (!firstPartyInferenceUpstream(inheritedEnv))
          throw new Error(
            "This session's tool search requires its qualified first-party inference upstream.",
          );
        if (!retained.brainBridge)
          throw new Error(
            "This session's tool search is not qualified for production MCP startup (#4306).",
          );
      }
      if (retained.brainBridge === 1) {
        bridgeReservation = createBridgedTurnReservation(stateLimits, turnTempLimits);
        return renderSandboxNote(bridgeReservation.runtimeTemp);
      }
    });
  const subscriptionOnly = profile.billing !== "api";
  const secretToolName = visibleToolName(REQUEST_SECRET_TOOL_NAME, BRIDGE_MCP_PREFIX);
  const allowed = roster.allowed.filter(
    (name) =>
      !(
        context &&
        !calendarTools &&
        name.startsWith(`${BRIDGE_MCP_PREFIX}brain_google_calendar_`)
      ) &&
      // A capability the session did not retain is no member of its roster (#6503).
      !outsideSessionCapabilities(name, capabilities) &&
      // Only a session that lists the card may auto-allow it (#5703).
      !(!secretTools && name === secretToolName),
  );
  // An unanswered question ends an interactive turn (#5691): the model stops,
  // guarded and backstopped by hooks. Voice keeps the blocking ask.
  const askDeferral =
    !req.autonomous && req.posture !== "voice"
      ? createAskDeferral(options.followUpUndelivered)
      : undefined;
  const sdkOptions: Options = {
    ...(req.autonomous ? { persistSession: false } : {}),
    // Only the server's own MCP server; no project .mcp.json, user or plugin
    // server. Tool membership stays the enforced roster, as in every posture:
    // an out-of-roster call escalates to a durable decision (AE3).
    ...(envelope ? { strictMcpConfig: true } : {}),
    cwd: backend.brainPath,
    includePartialMessages: true,
    // Forward subagent text/thinking tagged with parent_tool_use_id so
    // drill-in views get full transcripts. The adapter keeps this OFF the
    // chat surface (activity side channel only) — a regression here degrades
    // gracefully to activity-only subagent visibility.
    forwardSubagentText: true,
    abortController,
    // Load CLAUDE.md and project skills from the brain repo (not for a
    // restricted turn; see below).
    settingSources: ["project"],
    // The brain repo's CLAUDE.md says what the agent is working ON; this says
    // what it is rendering INTO. Interactive turns append to the preset;
    // restricted turns use the package-owned static prompt and boundary.
    systemPrompt: envelope
      ? autonomousSystemPrompt(allowed, sandboxNote)
      : {
          type: "preset",
          preset: "claude_code",
          snapshot: true,
          append,
        },
    // Preserve manual approvals across SDK versions that leave an omitted
    // mode to the CLI (claude-code-runtime.md, #1213). Enforcement hooks
    // remain the every-call boundary, including no-grant and voice turns.
    permissionMode: "default",
    allowedTools: allowed,
    // The built-in AskUserQuestion picker needs a TTY; keep it disabled even
    // when no ask-user handler is present.
    disallowedTools: mandatory,
    ...createPermissionWiring({
      req: { ...req, workerSandbox: sandbox },
      ...(capabilities ? { capabilities } : {}),
      denyNativeWrites:
        hosted && !req.autonomous && (sandbox.profile !== "governed" || req.posture === "voice"),
      allowedTools: allowed,
      confirmPatterns,
      brainPath: backend.brainPath,
      fileVersions: options.fileVersions,
      observeFile: (path) => worker.observeFile(path),
      rewriteRtk: (command) => worker.rewriteRtk(command),
      turnLock,
      childEnv,
      configurationRoot: () => worker.configurationRoot(),
      workerTmpMounts: () => worker.tmpMounts(),
      maintenance: backend.maintenance,
      log,
      ...(askDeferral ? { askDeferralGuard: askDeferral.hooks.preToolUse } : {}),
    }),
  };

  if (profile.model !== undefined) sdkOptions.model = profile.model;
  const effort = claudeEffort(profile, req.thinkingLevel);
  if (effort !== undefined) sdkOptions.effort = effort;
  if (req.thinkingLevel !== undefined) observeEffectiveEffort(sdkOptions, req);
  if (backend.claudeCodePath !== undefined) {
    sdkOptions.pathToClaudeCodeExecutable = backend.claudeCodePath;
  }
  // Every runtime-owned executor enters the worker. An optional host exec
  // wrapper runs inside it and can never replace the filesystem boundary.
  const worker = createWorkerSpawn(
    backend.brainPath,
    backend.exec ?? ambientExecConfig(),
    abortController.signal,
    envelope ? { inferenceDir: envelope.relay.dir } : undefined,
    sandbox,
    limits,
    // Files the answer links in turn temp are promoted into scratch and the
    // saved answer links the copies (#1655), each checked by the note rule first
    // (#6062); a turn that saves nothing has no answer to keep.
    // A chat learns once that turn temp from an earlier answer is gone (#5715).
    turnPromotion(
      req,
      (level, message) => log(level, message),
      context
        ? (read) => {
            context.queueOnce(TURN_TEMP_LEFT_FACT, () => turnTempLeftFact(read()));
          }
        : undefined,
    ),
    {
      limits: stateLimits,
      turnTempLimits: bridgeReservation?.runtimeTemp ?? turnTempLimits,
      reservation: bridgeReservation?.runtime,
      startupTiming: req.startupTiming,
      reportCleanup: (notice) => req.bridge.activity?.({ kind: "worker_cleanup", ...notice }),
      ...(options.hostQualification ? { hostQualification: options.hostQualification } : {}),
    },
    req.workerLock,
    req.workerStarted,
    req.workerStartupView,
    req.persistClaudeMemory,
    options.hostInference,
    credentialEnv,
  );
  sdkOptions.spawnClaudeCodeProcess = worker.spawn;
  if (!req.autonomous) addStateRoomWarning(sdkOptions, req, worker);
  /** This turn's answer text so far: what it links in turn temp is promoted, so a purge keeps it. */
  let answerText = "";
  const turnTemp: TurnTempAccess = {
    root: worker.turnTempRoot,
    allowanceBytes: worker.turnTempBytes,
    scratch: WORKER_SCRATCH,
    exclude: [WORKER_STATE],
    keep: [WORKER_SCRATCH, ...Object.values(WORKER_XDG_DIRS)],
    linkedText: () => answerText,
  };
  if (turnTempTool) addTurnTempPressure(sdkOptions, turnTemp);
  if (req.sessionId !== undefined) sdkOptions.resume = req.sessionId;
  else if (context) sdkOptions.sessionId = contextId;
  // Interactive schema membership is session-stable, even without a live
  // handler. The mandatory hook refuses unavailable calls; fallback tool
  // bodies also return model-readable errors instead of acquiring authority.
  let assembledTools: unknown[] | undefined;
  if (askDeferral) addAskDeferralBackstop(sdkOptions, askDeferral);
  sdkOptions.mcpServers = {
    "brain-ui": turnMcpServer(
      backend,
      req,
      askDeferral ? deferrableAsks(roster, askDeferral) : roster,
      turnTemp,
      calendarTools,
      secretTools,
      // Only a session that retained them is listed the compact schemas (#6504).
      retained?.bridgeSchemas === "compact",
      capabilities,
      (tools) => {
        assembledTools = tools;
      },
    ),
  };
  const brainTools =
    retained?.brainBridge === 1
      ? createBrainToolForwarder(
          startBrainToolWorker({
            brainPath: backend.brainPath,
            exec: backend.exec ?? ambientExecConfig(),
            sandbox,
            startupView: req.workerStartupView,
            env: childEnv,
            limits,
            turnTempLimits,
            reservation: bridgeReservation?.brain,
            req,
            egress: options.hostInference,
            credentialEnv,
          }),
          abortController.signal,
          (error) => log("warn", `Sandboxed brain tool forwarding: ${String(error)}`),
          undefined,
          retained.brainModuleTools,
          retained.brainInstructions,
        )
      : undefined;
  // An explicit SDK entry overrides the project's brain stdio entry. Other
  // project MCP servers keep their existing non-blocking startup behavior.
  if (brainTools) sdkOptions.mcpServers.brain = brainTools.server;
  let selectionPin: string | undefined;
  if (retained) {
    // Retention already refused any incompatible mandatory exclusions. Never
    // rewrite the provider roster to adapt an existing session's authority.
    sdkOptions.disallowedTools = retained.disallowedTools;
    selectionPin = retained.toolSearch ?? undefined;
    if (selectionPin === undefined) {
      // The original legacy setting is unknown. Keep its pre-upgrade behavior:
      // use this turn's already-filtered environment and add no host flag pin.
      // Never restore a variable that the relay withheld as a credential.
      if (inferenceEnv) delete (inferenceEnv as Record<string, string>).ENABLE_TOOL_SEARCH;
      if (filteredEnv.ENABLE_TOOL_SEARCH === undefined) delete childEnv.ENABLE_TOOL_SEARCH;
      else childEnv.ENABLE_TOOL_SEARCH = filteredEnv.ENABLE_TOOL_SEARCH;
    } else {
      childEnv.ENABLE_TOOL_SEARCH = selectionPin;
      if (inferenceEnv) inferenceEnv.ENABLE_TOOL_SEARCH = selectionPin;
    }
  }
  // #5696: the runtime's `<total_tokens>` countdown is budget text brain-kit never
  // meant the model to see, restated in the system prompt and after every user
  // prompt and tool-result batch. A run that persists nothing and every session
  // created since carry the pin for their whole life; an older session keeps the
  // system prompt it was created with.
  const tokenReminderOff = Boolean(req.autonomous) || retained?.totalTokensReminder === "off";
  if (tokenReminderOff) Object.assign(childEnv, TOKEN_REMINDER_OFF);
  // #6502: only a hosted session created since carries this pin; an older one
  // keeps the skill listing and tools it was created with.
  const bundledOff = retained?.bundledSkillsAndWorkflows === "off";
  if (bundledOff) Object.assign(childEnv, BUNDLED_SKILLS_AND_WORKFLOWS_OFF);
  // A drawn block counts as the turn's visible output (#6030).
  withShowBlockTerminal(childEnv);
  sdkOptions.env = childEnv;
  applyTurnSettings(sdkOptions, envelope, subscriptionOnly, inferenceEnv);
  // The session's speed, fixed by the host for its whole life (#4310), as a
  // flag setting that outranks project settings. A session that predates the
  // choice keeps the runtime's own default.
  if (req.outputSpeed && !envelope)
    sdkOptions.settings = {
      ...(sdkOptions.settings as object),
      fastMode: req.outputSpeed === "fast",
    };
  // A direct fast turn runs under the runtime's own first-party provider
  // policy, which the prompt gate proves in force (ruling 2026-11-27 on
  // #4310). Never on a relayed turn: the list would refuse the relay's socket.
  if (req.outputSpeed === "fast" && !envelope && !options.hostInference) {
    sdkOptions.managedSettings = { allowedProviders: [...FAST_PROVIDER_PIN.allowedProviders] };
    // A refused provider then ends with a result naming why, not stderr alone.
    childEnv.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = "1";
  }
  if (brainTools)
    sdkOptions.settings = { ...(sdkOptions.settings as object), disabledMcpjsonServers: ["brain"] };
  if (selectionPin !== undefined) {
    sdkOptions.settings = {
      ...(sdkOptions.settings as object),
      env: {
        ...(sdkOptions.settings as { env?: Record<string, string> }).env,
        ENABLE_TOOL_SEARCH: selectionPin,
      },
    };
  }
  // A flag setting outranks a project setting's env, which the runtime would
  // otherwise apply over the process environment.
  if (tokenReminderOff)
    sdkOptions.settings = {
      ...(sdkOptions.settings as object),
      env: {
        ...(sdkOptions.settings as { env?: Record<string, string> }).env,
        ...TOKEN_REMINDER_OFF,
      },
    };
  if (bundledOff)
    sdkOptions.settings = {
      ...(sdkOptions.settings as object),
      env: {
        ...(sdkOptions.settings as { env?: Record<string, string> }).env,
        ...BUNDLED_SKILLS_AND_WORKFLOWS_OFF,
      },
    };
  if (!req.autonomous)
    reportPromptPrefix(
      req,
      sdkOptions,
      assembledTools,
      // A session from before the bridge had instructions keeps the digest it reported.
      retained?.brainInstructions === undefined ? undefined : brainTools?.assembled,
    );

  // The selected relay origin makes the CLI coalesce custom system blocks.
  // Keep all per-item context in the user message, after the marked prefix.
  const prompt = envelope ? `${req.autonomous!.systemPromptAppend}\n\n${req.prompt}` : req.prompt;
  // Persist ownership only when the gated input actually releases this prompt.
  // A native-settings refusal never pulls this inner iterable.
  let owned: ReturnType<NonNullable<typeof prepare>> | undefined;
  // Which facts the released prompt carried and why acknowledgement missed
  // (#6505): keys and sizes only, once per turn, never provider content.
  let hostContextReported = false;
  const reportHostContext = (missed: HostContextMiss | undefined) => {
    if (!owned || hostContextReported) return;
    hostContextReported = true;
    try {
      req.bridge.activity?.({
        kind: "host_context_resend",
        facts: owned.resent,
        ...(missed ? { missed } : {}),
      });
    } catch {
      /* Observability must not fail the observed turn. */
    }
  };
  return {
    options: sdkOptions,
    subscriptionOnly,
    ...(brainTools ? { startBrainTools: brainTools.start } : {}),
    ...(req.outputSpeed && !envelope ? { outputSpeed: req.outputSpeed } : {}),
    ...(envelope
      ? { pinnedSettingsEnv: envelope.pinned }
      : inferenceEnv || selectionPin !== undefined
        ? {
            pinnedSettingsEnv: {
              ...inferenceEnv,
              ...(selectionPin === undefined ? {} : { ENABLE_TOOL_SEARCH: selectionPin }),
            },
          }
        : {}),
    finishWorker: envelope
      ? () => worker.finish().finally(() => envelope.relay.stop())
      : async () => {
          // Run forwarder teardown and worker completion concurrently while
          // preserving #4325 F26: a forwarder cleanup failure never withholds
          // the acknowledgement of a transcript the runtime saved.
          let forwarderResult: PromiseSettledResult<void>;
          let workerResult: PromiseSettledResult<void>;
          try {
            [forwarderResult, workerResult] = await Promise.allSettled([
              brainTools ? Promise.resolve().then(() => brainTools.close()) : Promise.resolve(),
              Promise.resolve().then(() => worker.finish()),
            ]);
          } finally {
            bridgeReservation?.close();
          }
          if (workerResult.status === "rejected") {
            reportHostContext("worker_finish_failed");
            throw workerResult.reason;
          }
          if (owned) {
            let missed: HostContextMiss | undefined;
            try {
              missed = acknowledgeClaudeContext(backend.brainPath, contextId, owned, childEnv);
            } catch (error) {
              // A transcript the host refuses still fails the turn; the record says why.
              reportHostContext("transcript_refused");
              throw error;
            }
            reportHostContext(missed);
          }
          if (forwarderResult.status === "rejected") throw forwarderResult.reason;
        },
    workerLimits: brainTools
      ? {
          current: () => mergeLimitReports([worker.limits(), ...brainTools.limitReports()]),
          settled: async () =>
            mergeLimitReports([await worker.settledLimits(), ...brainTools.limitReports()]),
        }
      : { current: worker.limits, settled: worker.settledLimits },
    sdkInitialized: worker.sdkInitialized,
    workerFailure: worker.failure,
    workerStartFailure: worker.startFailure,
    workerStateRoom: worker.stateRoom,
    /** Each streamed piece of the answer, for the turn-temp purge's linked-file guard (#1703). */
    observeAnswerText: (text: string) => {
      answerText += text;
    },
    prompt: prepare
      ? (async function* () {
          owned = prepare();
          yield {
            ...userMessage(owned.text, req.attachments),
            uuid: owned.id as SDKUserMessage["uuid"],
          };
        })()
      : req.attachments && req.attachments.length > 0
        ? buildAttachmentPrompt(prompt, req.attachments)
        : prompt,
  };
}

/**
 * Options are a request, not evidence: managed CLI settings can clamp them.
 * Stop reports the main turn's active effort after that clamp. Preserve all
 * permission hooks and never let this observation decide tool permission.
 */
function observeEffectiveEffort(sdkOptions: Options, req: StartTurnRequest): void {
  sdkOptions.hooks = {
    ...sdkOptions.hooks,
    Stop: [
      ...(sdkOptions.hooks?.Stop ?? []),
      {
        hooks: [
          async (input) => {
            const effective = input.effort?.level;
            if (isThinkingLevel(effective)) {
              req.bridge.emit({
                type: "status",
                status: "thinking",
                sessionId: input.session_id,
                thinkingLevel: req.thinkingLevel,
                effectiveThinkingLevel: effective,
              });
            }
            return {};
          },
        ],
      },
    ],
  };
}

/** Warn the agent, once its runtime state is nearly full, to continue in a new conversation. */
function addStateRoomWarning(
  sdkOptions: Options,
  req: StartTurnRequest,
  worker: ReturnType<typeof createWorkerSpawn>,
): void {
  sdkOptions.hooks = {
    ...sdkOptions.hooks,
    UserPromptSubmit: [
      ...(sdkOptions.hooks?.UserPromptSubmit ?? []),
      {
        hooks: [
          async () => {
            const observation = worker.stateRoom();
            return observation && stateRoomWarning(observation)
              ? {
                  hookSpecificOutput: {
                    hookEventName: "UserPromptSubmit" as const,
                    additionalContext:
                      `${stateRoomCopy(observation)} Continue in a new conversation before it is full. This one stays available.` +
                      (req.posture === "voice"
                        ? " This is a visual host notice only: do not speak it or treat it as a spoken grant."
                        : ""),
                  },
                }
              : {};
          },
        ],
      },
    ],
  };
}

/** The roster's ask handlers, each asking with its deferrability (#5691). */
function deferrableAsks(roster: ClaudeToolRoster, deferral: AskDeferral): ClaudeToolRoster {
  const { askUser, askUserList, askUserRank, askUserForm } = roster;
  return {
    ...roster,
    askUser: askUser && ((id, questions) => deferral.ask(id, (o) => askUser(id, questions, o))),
    askUserList:
      askUserList && ((id, request) => deferral.ask(id, (o) => askUserList(id, request, o))),
    askUserRank:
      askUserRank && ((id, request) => deferral.ask(id, (o) => askUserRank(id, request, o))),
    askUserForm:
      askUserForm && ((id, request) => deferral.ask(id, (o) => askUserForm(id, request, o))),
  };
}

/** The in-process brain-ui MCP server, with the bridge handlers the roster bound. */
function turnMcpServer(
  backend: ClaudeBackendOptions,
  req: StartTurnRequest,
  roster: ClaudeToolRoster,
  turnTemp: TurnTempAccess,
  calendarTools: CalendarRoster,
  secretTools: boolean,
  compactSchemas: boolean,
  capabilities: readonly DeploymentCapability[] | undefined,
  observeTools: (tools: unknown[]) => void,
) {
  const {
    askUser,
    askUserList,
    askUserRank,
    askUserForm,
    getLocation,
    requestMask,
    requestImageMarkup,
    proposePolicyChange,
    queryActivity,
    turnTempTool,
  } = roster;
  return createBrainUiMcpServer({
    observeTools,
    stableRoster: !req.autonomous,
    compactSchemas,
    ...(capabilities ? { capabilities } : {}),
    proposePolicyChange,
    application: req.bridge,
    askUser,
    askUserList,
    askUserRank,
    askUserForm,
    askUserFormLimits: req.bridge.askUserFormLimits,
    getLocation,
    requestMask,
    requestImageMarkup,
    queryActivity,
    ...(!req.autonomous || req.bridge.inboxList ? { inbox: req.bridge } : {}),
    ...(!req.autonomous || req.bridge.referenceAccess ? { reference: req.bridge } : {}),
    // Compute, Apify, GitHub and Google: interactive sessions only, and only
    // the capabilities the session retained at its creation (#6503). Within
    // one, a provider that cannot serve refuses at call time (#3797, #4207).
    // Never in an autonomous roster: its membership is exact server authority.
    ...(!req.autonomous ? { compute: req.bridge } : {}),
    ...(!req.autonomous ? { apify: req.bridge } : {}),
    ...(!req.autonomous ? { github: req.bridge } : {}),
    ...(!req.autonomous ? { google: req.bridge, calendarTools } : {}),
    // Every interactive session, with or without attachments, so a file never changes the roster.
    ...(!req.autonomous ? { attachments: req.bridge } : {}),
    // Every new interactive session, whether or not the host holds a secret (#5703).
    ...(!req.autonomous && secretTools ? { secret: req.bridge } : {}),
    ...(!req.autonomous ? { schedules: req.bridge } : {}),
    ...(turnTempTool
      ? {
          turnTemp: createTurnTempTool(turnTemp, (event) => {
            try {
              req.bridge.activity?.(event);
            } catch {
              /* Observability must not fail the observed turn. */
            }
          }),
        }
      : {}),
    brainPath: backend.brainPath,
  });
}

/** Once past 80% of the allowance and once when full, after the step that did it. */
function addTurnTempPressure(sdkOptions: Options, turnTemp: TurnTempAccess): void {
  const pressure = createTurnTempPressureHook(turnTemp);
  sdkOptions.hooks = {
    ...sdkOptions.hooks,
    PostToolUse: [...(sdkOptions.hooks?.PostToolUse ?? []), { hooks: [pressure] }],
    PostToolUseFailure: [...(sdkOptions.hooks?.PostToolUseFailure ?? []), { hooks: [pressure] }],
  };
}

/** Flag settings outrank project settings; managed policy is checked before prompt release. */
function applyTurnSettings(
  sdkOptions: Options,
  envelope: ReturnType<typeof claudeAutonomousEnvelope> | undefined,
  subscriptionOnly: boolean,
  inferenceEnv: Readonly<Record<string, string>> | undefined,
): void {
  if (envelope) {
    // A restricted turn reads no settings, instructions, skills or hooks from
    // the brain: its instructions are the server's immutable snapshot (R29).
    sdkOptions.settingSources = [];
    // Flag settings outrank project settings; startup checks managed policy.
    sdkOptions.settings = { apiKeyHelper: "", env: { ...envelope.pinned } };
  } else if (subscriptionOnly || inferenceEnv) {
    // Flag settings outrank project settings. The prompt gate verifies that
    // managed policy did not reroute inference or replace its credentials.
    sdkOptions.settings = {
      ...NEUTRALISED_SETTINGS,
      ...(inferenceEnv ? RELAYED_TURN_SETTINGS : {}),
      env: { ...NEUTRALISED_SETTINGS.env, ...(inferenceEnv ?? {}) },
    };
  }
  if (!envelope) {
    // A resumed preset must extend the same cached prefix even after Git
    // changes. This also removes the CLI's commit/PR guidance; a brain can
    // keep its own guidance in CLAUDE.md. Apply after both billing branches.
    sdkOptions.settings = { ...(sdkOptions.settings as object), includeGitInstructions: false };
  }
}

/** The prompt-prefix fingerprint an interactive turn reports as activity. */
function reportPromptPrefix(
  req: StartTurnRequest,
  sdkOptions: Options,
  assembledTools: unknown[] | undefined,
  brainBridge: (() => unknown) | undefined,
): void {
  try {
    req.bridge.activity?.({
      kind: "prompt_prefix",
      resumed: req.sessionId !== undefined,
      prefix: promptPrefixFingerprint({
        // These are SDK assembly inputs. CLI built-ins/project MCP schemas are
        // opaque here; this digest must never be called a complete wire roster.
        tools:
          assembledTools === undefined
            ? undefined
            : {
                builtinSelection: sdkOptions.tools ?? "runtime_default",
                disallowed: sdkOptions.disallowedTools,
                bridge: assembledTools,
                ...(brainBridge === undefined ? {} : { brain: brainBridge() }),
              },
        system: sdkOptions.systemPrompt,
        model: sdkOptions.model,
        thinking: sdkOptions.effort,
        gitStatusIncluded: false,
      }),
    });
  } catch {
    /* Observability must not fail the observed turn. */
  }
}

function buildAppend(
  options: ClaudeBackendOptions,
  client: ClientEnvironment | undefined,
  tools: {
    policyChange: boolean;
    askUser: boolean;
    askUserList: boolean;
    askUserRank: boolean;
    askUserForm: boolean;
    location: boolean;
    mask: boolean;
    markup: boolean;
    activity: boolean;
    inbox: boolean;
    block: boolean;
    turnTemp: boolean;
    reference: boolean;
    compute: boolean;
    github: boolean;
    google: boolean;
    calendarTools?: CalendarRoster;
    secretTool?: boolean;
    schedules?: boolean;
  },
  turnBudgetMs: number | undefined,
): string {
  // The interactive caller snapshots the fixed brief once. Live facts travel
  // only on the new user message; restricted envelopes keep their own policy.
  return (
    options.systemPromptAppend ??
    buildSystemPromptAppend({
      execution: { parallelToolCalls: true },
      ...(client ? { client } : {}),
      ...(turnBudgetMs ? { turnBudgetMs } : {}),
      // The host GitHub tools (#3797), in a session that retained them (#6503).
      ...(tools.github
        ? {
            githubTools: {
              read: visibleToolName(GITHUB_TOOL_NAMES.read, BRIDGE_MCP_PREFIX),
              search: visibleToolName(GITHUB_TOOL_NAMES.search, BRIDGE_MCP_PREFIX),
              create: visibleToolName(GITHUB_TOOL_NAMES.create, BRIDGE_MCP_PREFIX),
              comment: visibleToolName(GITHUB_TOOL_NAMES.comment, BRIDGE_MCP_PREFIX),
            },
          }
        : {}),
      // The host Gmail tools (#4207), in a session that retained them (#6503).
      ...(tools.google
        ? {
            googleTools: {
              search: visibleToolName(GMAIL_TOOL_NAMES.search, BRIDGE_MCP_PREFIX),
              read: visibleToolName(GMAIL_TOOL_NAMES.read, BRIDGE_MCP_PREFIX),
              modify: visibleToolName(GMAIL_TOOL_NAMES.modify, BRIDGE_MCP_PREFIX),
              trash: visibleToolName(GMAIL_TOOL_NAMES.trash, BRIDGE_MCP_PREFIX),
              draft: visibleToolName(GMAIL_TOOL_NAMES.draft, BRIDGE_MCP_PREFIX),
              send: visibleToolName(GMAIL_TOOL_NAMES.send, BRIDGE_MCP_PREFIX),
              calendar: tools.calendarTools
                ? {
                    read: visibleToolName(CALENDAR_TOOL_NAMES.read, BRIDGE_MCP_PREFIX),
                    event: visibleToolName(CALENDAR_TOOL_NAMES.event, BRIDGE_MCP_PREFIX),
                    respond: visibleToolName(CALENDAR_TOOL_NAMES.respond, BRIDGE_MCP_PREFIX),
                  }
                : undefined,
            },
          }
        : {}),
      // The secret capture card (#5703), in every new interactive roster.
      ...(tools.secretTool
        ? { secretTool: visibleToolName(REQUEST_SECRET_TOOL_NAME, BRIDGE_MCP_PREFIX) }
        : {}),
      // The schedule tools (#916), in a session opened with them.
      ...(tools.schedules
        ? { scheduleTools: (name: string) => visibleToolName(name, BRIDGE_MCP_PREFIX) }
        : {}),
      tools: {
        policyChange: tools.policyChange ? `${BRIDGE_MCP_PREFIX}propose_policy_change` : undefined,
        askUser: tools.askUser && ASK_USER_TOOL_NAME,
        askUserList: tools.askUserList && ASK_USER_LIST_TOOL_NAME,
        askUserRank: tools.askUserRank && ASK_USER_RANK_TOOL_NAME,
        askUserForm: tools.askUserForm && ASK_USER_FORM_TOOL_NAME,
        location: tools.location && GET_LOCATION_TOOL_NAME,
        mask: tools.mask && MASK_TOOL_NAME,
        markup: tools.markup && MARKUP_TOOL_NAME,
        activity: tools.activity && QUERY_ACTIVITY_TOOL_NAME,
        inboxList: tools.inbox && visibleToolName("inbox_list", BRIDGE_MCP_PREFIX),
        inboxGet: tools.inbox && visibleToolName("inbox_get", BRIDGE_MCP_PREFIX),
        inboxAdd: tools.inbox && visibleToolName("inbox_add", BRIDGE_MCP_PREFIX),
        resolveAction: tools.inbox && visibleToolName("resolve_action", BRIDGE_MCP_PREFIX),
        completeShare: tools.inbox && visibleToolName("complete_share", BRIDGE_MCP_PREFIX),
        block: tools.block && SHOW_BLOCK_TOOL_NAME,
        turnTemp: tools.turnTemp && TURN_TEMP_TOOL_NAME,
        referenceSource: tools.reference && visibleToolName("reference_source", BRIDGE_MCP_PREFIX),
        referenceWorktree:
          tools.reference && visibleToolName("reference_worktree", BRIDGE_MCP_PREFIX),
        referenceRead: tools.reference && visibleToolName("reference_read", BRIDGE_MCP_PREFIX),
        ...Object.fromEntries(
          COMPUTE_SURFACE_KEYS.map(([key, name]) => [
            key,
            tools.compute && visibleToolName(name, BRIDGE_MCP_PREFIX),
          ]),
        ),
      },
    })
  );
}

/**
 * Fold a text prompt plus image attachments into the single streamed
 * SDKUserMessage the SDK accepts for multimodal turns.
 */
async function* buildAttachmentPrompt(
  text: string,
  attachments: ChatImageAttachment[],
): AsyncIterable<SDKUserMessage> {
  yield userMessage(text, attachments);
}

/**
 * The sandbox an ordinary turn prepares for itself when its host supplied
 * none (#2796), awaiting the scratch area's git check instead of blocking the
 * event loop while a loaded host starts its maintenance worker. Without a
 * relayed transport or the restricted envelope, `assembleClaudeSdkTurn`'s
 * `childEnv` is the turn's environment: it is resolved once here and returned,
 * so the turn's options are built from the same one. Undefined when the host
 * supplied a sandbox or the assembly prepares its own.
 */
export async function prepareClaudeTurnSandbox(
  options: Pick<
    ClaudeSdkTurnOptions,
    "backend" | "req" | "profile" | "turnEnvironment" | "hostInference"
  >,
) {
  const { backend, req } = options;
  if (req.workerSandbox || options.hostInference || req.autonomous?.containment === "restricted")
    return undefined;
  const legacySummary =
    req.autonomous?.persistence === "none" &&
    !req.autonomous.containment &&
    req.autonomous.allowedTools.every((name) => ["Read", "Glob", "Grep"].includes(name));
  const turnEnvironment = options.turnEnvironment ?? turnEnv(options.profile);
  return {
    turnEnvironment,
    workerSandbox: await prepareWorkerSandboxAsync(backend.brainPath, {
      maintenance: backend.maintenance,
      codeChanges: false,
      legacyWorkspaceNote: legacySummary,
    }),
  };
}
