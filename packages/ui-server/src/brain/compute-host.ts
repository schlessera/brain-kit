/**
 * Hosted external compute (#3108): admission and observation of compute jobs
 * that a hosted turn starts, through the same core operation set as
 * `brain compute` and the governance a turn's other effects already pass.
 *
 * The host supplies everything a tool argument must never decide: the
 * caller (principal, session and turn of the authenticated turn), the turn's
 * frozen data-to-provider rules, its posture and approval surface, the
 * budget ledger, the provider mask guard and the credentials. A call carries
 * only the instance id, the command and the job.
 *
 * - Configuration is read as data, never run: `brain config check --json`'s
 *   `compute` summary, from a masked credential-free worker that sees only
 *   the policy's protected paths. Only built-in providers run on the host;
 *   an instance whose provider is a value is `provider_unavailable`.
 * - Credentials come only from names the operator binds on the host
 *   (BRAIN_UI_COMPUTE_KEYS; a built-in's own default variable is bound
 *   implicitly once the operator lists its provider there, ruling R6). A
 *   bound name that would also reach a worker stops every new admission and
 *   is withheld. A job admitted under another name keeps going (#3347). Each
 *   provider call gets only its own instance's bound credential.
 * - A run is approved per use on an interactive typed turn and never
 *   remembered; a turn that cannot show a card is refused without one. Each
 *   decision is recorded as an `outward_action` (`compute_run`).
 * - Budget and concurrency are reserved together: core's cross-process
 *   admission lock holds the slot count while the ledger reserves in one
 *   immediate transaction. Unknown accounting refuses; no ceiling admits
 *   with the cost unknown (ruling 4).
 * - A job outlives a normal turn end and is driven by the host until it is
 *   settled, its reservation included; a cancelled, timed-out,
 *   budget-stopped or revoked turn cancels its jobs, including one its
 *   in-flight run is still admitting (ruling R7). A job belongs to its
 *   conversation, whichever principal the host authorized for it. Restart
 *   reattaches every unsettled job and settles any reservation left without
 *   one, as unknown.
 * - Each job is its own Activity root run `compute:<job id>` with origin
 *   `compute`; an uncertain job stays open, flagged stuck (ruling R8).
 *
 * docs/decisions/external-compute.md ("Settled by #3108").
 */
import { hostedCleanup } from "@schlessera/brain-common/internal/compute-cleanup";
import { coreFailureText, requireCore } from "../core-peer.js";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import type { Database } from "bun:sqlite";
import { lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { z } from "zod";

import { isEnvName, PROTECTED_TIER_A } from "@schlessera/brain-common/internal/protected-paths";
import type { EffectiveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { hostComputeCredential } from "@schlessera/brain-ui-sdk/internal";
import { AGENT_INFERENCE_CREDENTIAL_ENV } from "@schlessera/brain-ui-sdk/server";
import { privateStateRefusalOf } from "@schlessera/brain-host-runtime/internal";
import {
  filterSubprocessEnv,
  type PermissionDecision,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import type {
  ComputeHealthToolInput,
  ComputeJobToolInput,
  ComputeRequestToolInput,
  ComputeToolCall,
  ComputeToolResult,
  ComputeToolRefusalCode,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { SystemStatus } from "@schlessera/brain-ui-sdk/protocol";
import type { Logger } from "@opentelemetry/api-logs";

import type { ActivityRuntime } from "../activity/runtime.js";
import { COMPUTE_RUN_PREFIX } from "../activity/stream.js";
import type { EndSpanInput, SpanOutcome, StartSpanInput } from "../activity/store.js";
import { getActivityBatchOps } from "../activity/store-capabilities.js";
import type { GovernanceEventInput } from "../governance/events.js";
import { sessionTaint } from "../governance/session-taint.js";
import { ProviderMaskRefusedError } from "./provider-mask-refusal.js";
import type { TurnBudgets } from "./turn-budgets.js";
import { procedureCaller, trackedCaller, type SqliteWriter } from "../db/write-worker.js";
import {
  ComputeCredentialError,
  computeFailureKind,
  ComputeSettlementError,
  ComputeVerificationError,
  settlementMessage,
  type SettlementSite,
} from "./compute-failure.js";
import * as computeHostWrites from "./compute-host-writes.js";

type CoreHost = typeof import("@schlessera/brain/host");
type ComputeCaller = import("@schlessera/brain/host").ComputeCaller;
type ComputeOps = import("@schlessera/brain/host").HostedComputeOps;
type ComputeJobOutput = import("@schlessera/brain/host").ComputeJobOutput;
type HostServiceOverrides = {
  registry?: Record<
    string,
    { load(): Promise<{ provider: { capabilities: { remoteExpiry?: boolean } }; keyEnv?: string }> }
  >;
};
type ComputePlan = import("@schlessera/brain/host").ComputePlan;
type ComputeBudget = import("@schlessera/brain/host").ComputeBudget;
type HostedCaller = Extract<ComputeCaller, { kind: "hosted" }>;
type RequestCall = { input: ComputeRequestToolInput };
type JobCall = { input: ComputeJobToolInput };
type HealthCall = { input: ComputeHealthToolInput };

/** One instance of `brain config check --json`'s `compute` summary, parsed as untrusted data. */
const InstanceSummary = z.strictObject({
  provider: z.string().min(1).max(100).nullable(),
  byValue: z.boolean(),
  apiKeyEnv: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .max(128)
    .nullable(),
  options: z.record(z.string(), z.unknown()).nullable(),
  lease: z.strictObject({ maxSeconds: z.number().int().positive() }),
  maxConcurrent: z.number().int().positive().max(1000).nullable(),
  hourlyCeilingUsd: z.number().positive().finite().nullable(),
  retainOnRelease: z.boolean().nullable(),
});
/** The `compute` field of `brain config check --json` (#3108). */
const HostedComputeSummary = z.strictObject({
  enabled: z.boolean(),
  providers: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), InstanceSummary),
});
export type HostedComputeConfig = z.infer<typeof HostedComputeSummary>;
type InstanceConfig = z.infer<typeof InstanceSummary>;
type InstanceBinding = Pick<InstanceConfig, "provider" | "byValue" | "apiKeyEnv">;

/** A configuration read: the summary, or why it could not be established. */
type ComputeConfigRead = { ok: true; config: HostedComputeConfig } | { ok: false; reason: string };

/** What one turn's compute calls are bound to. Supplied by the host's turn bridge, never by input. */
export interface ComputeTurnContext {
  turnId: string;
  principalId: string;
  sessionId(): string | undefined;
  /** The data-to-provider and protection rules frozen at this turn's admission. */
  policy: Pick<EffectiveGovernancePolicy, "providers" | "protect" | "release">;
  /** The frozen policy's hash; null under built-in defaults. */
  policyHash: string | null;
  posture: "interactive" | "voice";
  /** True when no person can answer a card for this turn. */
  noGrantSurface: boolean;
  autonomous: boolean;
  /** A client is connected to show the approval card. */
  hasClient(): boolean;
  /** The turn's provider mask guard (#2690), refusing masked paths with a governance record. */
  maskGuard?: { assert(tool: string, paths: readonly string[]): void };
  /** The name the model sees for a compute tool on this backend. */
  toolName(name: string): string;
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
  /** Live authority: the turn is current, authorized and not cancelled. */
  isCurrent(): boolean;
  /** Record a governance event with this turn's identity, actor, model and profile. */
  govern(event: Pick<GovernanceEventInput, "kind" | "payload">): void;
}

/** Readiness of hosted compute, for `/api/status` `runtime.compute`. No vendor is called to produce it. */
interface ComputeReadiness {
  enabled: boolean;
  /** Why hosted compute refuses every run, or null. */
  reason: string | null;
  core: "present" | "missing" | "unknown";
  stateDir: string | null;
  /** The state directory is among the paths every worker has masked. */
  stateMasked: boolean;
  bindings: Array<{
    provider: string;
    /** The built-in is installed and loads; `unknown` until the first check. */
    package: "present" | "missing" | "unknown";
    remoteExpiry: boolean | null;
    defaultKeyEnv: string | null;
    credentials: Array<{
      name: string;
      implicit: boolean;
      present: boolean;
      leakedToWorkers: boolean;
    }>;
  }>;
  /** The last configuration a turn read, by instance. */
  instances: Array<{
    id: string;
    provider: string | null;
    builtin: boolean;
    credential: string | null;
    bound: boolean;
    present: boolean;
    refusal: string | null;
  }> | null;
  openJobs: number;
}

export interface ComputeHostOptions {
  db: Database;
  /** Where the host's job records commit; without one they run on `db` (#5262). */
  writer?: SqliteWriter;
  brainPath: string;
  /** Host compute state directory; null disables hosted compute (an ephemeral database). */
  stateDir: string | null;
  /** Whether `stateDir` is masked from every worker. */
  stateMasked: boolean;
  /** BRAIN_UI_COMPUTE_KEYS: credential variable names bound per built-in provider. */
  keys: Readonly<Record<string, readonly string[]>>;
  /** Names the operator forwards to child processes (BRAIN_UI_SUBPROCESS_ENV_EXTRA). */
  workerEnvExtra: readonly string[];
  /** Reads the compute summary as data, once per turn. */
  readConfig(ctx: ComputeTurnContext): Promise<ComputeConfigRead>;
  budgets?: Pick<TurnBudgets, "compute">;
  activity?: Pick<ActivityRuntime, "store" | "stream" | "governance">;
  log?: Logger;
  /**
   * Core's host entry. Tests inject it and production resolves the optional
   * peer lazily. Typed opaquely so published declarations never reference the
   * optional core peer.
   */
  core?: () => Promise<unknown>;
  /**
   * Test overrides for the core service (registry, clock, transport,
   * timeouts), passed through as core's service options. Opaque for the same
   * reason as `core`.
   */
  serviceOptions?: Readonly<Record<string, unknown>>;
  /** Host driver cadence. */
  driver?: {
    initialDelayMs?: number;
    maxDelayMs?: number;
    visitsPerPass?: number;
    maxFailures?: number;
  };
  /** Credential reader; defaults to the ui-sdk env chokepoint. */
  credential?: (name: string) => string | undefined;
  clock?: () => number;
}

export interface ComputeHost {
  /** The bridge handler for one turn. */
  forTurn(ctx: ComputeTurnContext): (call: ComputeToolCall) => Promise<ComputeToolResult>;
  /** A cancelled, timed-out, budget-stopped or revoked turn: cancel its jobs (R7). */
  cancelTurn(turnId: string, reason: string): Promise<void>;
  /** A turn that ended normally: its jobs keep running under the host driver (R7). */
  endTurn(turnId: string): void;
  /** Host HTTP only. The callback commits the current owner's decision. */
  abandon(
    jobId: string,
    authorize: (accepts: "uncertain" | "lost_record") => Promise<boolean>,
    acceptLostRecord?: boolean,
  ): Promise<
    | { jobId: string; state: string; cleanup: string; settled: boolean }
    | "unknown"
    | "conflict"
    | "record_lost"
    | "record_unusable"
    | "unavailable"
  >;
  /** A deleted conversation: cancel its jobs. */
  cancelSession(sessionId: string): Promise<void>;
  /** Boot: reattach every unsettled hosted job before any turn starts. No vendor call unless a job needs one. */
  recover(): Promise<void>;
  /** Shutdown: stop driving; cancel jobs whose provider has no remote expiry. */
  close(): Promise<void>;
  status(): ComputeReadiness;
  /** Owner-only diagnostic, independent of Activity detail retention. */
  recoveryStatus(): NonNullable<SystemStatus["computeRecovery"]>;
  /** Visit tracked jobs now (tests). */
  drive(): Promise<void>;
}

interface JobRow {
  job_id: string;
  principal_id: string;
  session_id: string;
  turn_id: string;
  tool_use_id: string | null;
  instance: string;
  instance_config: string;
  run_id: string;
  created_at: number;
  settled_at: number | null;
  observed: string | null;
}

const refusal = (code: ComputeToolRefusalCode, message: string): ComputeToolResult => ({
  ok: false,
  error: { code, message },
});
const MAX_RECORDED_INPUT = 8192;

/** Outcome of a settled job's Activity run. Unknown is never success. */
function spanOutcome(job: ComputeJobOutput): SpanOutcome {
  switch (job.terminal?.state) {
    case "succeeded":
      return job.cleanup.state === "unknown" ? "error" : "success";
    case "cancelled":
      return "cancelled";
    case "expired":
      return "timeout";
    default:
      return "error";
  }
}

export function createComputeHost(options: ComputeHostOptions): ComputeHost {
  const { db, brainPath } = options;
  const now = options.clock ?? Date.now;
  function credential(name: string) {
    try {
      return (options.credential ?? hostComputeCredential)(name);
    } catch {
      throw new ComputeCredentialError();
    }
  }

  // An unreadable credential is unavailable. A failed readiness probe
  // must not suppress the owner's recovery status for the affected job.
  function credentialPresent(name: string): boolean {
    try {
      return Boolean(credential(name));
    } catch {
      return false;
    }
  }
  const loadCore =
    (options.core as (() => Promise<CoreHost>) | undefined) ??
    (async () => requireCore<CoreHost>("host", ["computeBuiltinInfo", "createHostedComputeOps"]));
  const turnConfigs = new Map<string, Promise<ComputeConfigRead>>();
  let core: CoreHost | null | undefined;
  /** Why the last load failed. Meaningful only while `core` is null. */
  let coreProblem = coreFailureText("host", undefined);
  let lastInstances: (InstanceBinding & { id: string })[] | null = null;
  const builtins = new Map<
    string,
    { package: "present" | "missing"; remoteExpiry: boolean | null; defaultKeyEnv: string | null }
  >();
  let closed = false;

  const log = (
    severity: "WARN" | "INFO" | "ERROR",
    body: string,
    attributes?: Record<string, string | number | boolean>,
  ) => options.log?.emit({ severityText: severity, body, ...(attributes ? { attributes } : {}) });

  /** A failure as log attributes: its class and code, never its text. */
  const failureKind = (error: unknown): Record<string, string> => {
    const { errorClass, errorCode } = computeFailureKind(error);
    return { errorClass, ...(errorCode ? { errorCode } : {}) };
  };

  async function coreModule(): Promise<CoreHost | null> {
    // A missing optional peer can return. Only a successful load is final.
    if (core) return core;
    try {
      core = await loadCore();
    } catch (error) {
      coreProblem = coreFailureText("host", error);
      core ??= null;
    }
    return core;
  }

  const serviceOverrides = options.serviceOptions as HostServiceOverrides | undefined;
  const registry = () => serviceOverrides?.registry;

  /** What a bound built-in is, learned without any vendor call: its package, default variable and remote expiry. */
  async function builtin(provider: string): Promise<{
    package: "present" | "missing";
    remoteExpiry: boolean | null;
    defaultKeyEnv: string | null;
  }> {
    const known = builtins.get(provider);
    if (known?.package === "present") return known;
    const host = await coreModule();
    let found: {
      package: "present" | "missing";
      remoteExpiry: boolean | null;
      defaultKeyEnv: string | null;
    } = { package: "missing", remoteExpiry: null, defaultKeyEnv: null };
    if (host) {
      try {
        const overrides = registry();
        if (overrides) {
          const loaded = await overrides[provider]?.load();
          if (loaded)
            found = {
              package: "present",
              remoteExpiry: loaded.provider.capabilities.remoteExpiry === true,
              defaultKeyEnv: loaded.keyEnv ?? null,
            };
        } else {
          const info = await host.computeBuiltinInfo(provider);
          if (info) found = { package: "present", ...info };
        }
      } catch {
        /* missing package: provider_unavailable */
      }
    }
    // Missing is a readiness observation, not a permanent cache entry.
    // A concurrent load may already have discovered the default credential.
    const current = builtins.get(provider);
    if (current?.package === "present") return current;
    if (host) builtins.set(provider, found);
    return found;
  }

  /**
   * Every bound name of a provider the operator listed in
   * BRAIN_UI_COMPUTE_KEYS: its explicit names and its built-in default
   * variable. An unlisted provider has none, so with the setting unset
   * hosted compute holds no credential at all.
   */
  function boundNames(provider: string): Set<string> {
    if (!Object.hasOwn(options.keys, provider)) return new Set();
    const names = new Set(options.keys[provider]);
    const implicit = builtins.get(provider)?.defaultKeyEnv;
    if (implicit) names.add(implicit);
    return names;
  }

  /** A bound name some child process would be given: it could reach a worker. */
  function leaked(name: string): boolean {
    if (options.workerEnvExtra.includes(name) || AGENT_INFERENCE_CREDENTIAL_ENV.includes(name))
      return true;
    return (["agent", "brainCli", "cron"] as const).some(
      (audience) =>
        name in filterSubprocessEnv({ [name]: "probe" }, audience, options.workerEnvExtra),
    );
  }

  /** Only the providers the operator listed, even after a later successful load. */
  const providersOfInterest = () => Object.keys(options.keys).sort();

  /** Why this host can act on no job at all, or null. */
  function hostUnusable(): string | null {
    if (!options.stateDir)
      return "hosted compute needs durable host state: the server database is ephemeral";
    if (!options.stateMasked) {
      // An unconfigured host creates no state directory at all (app.ts).
      return Object.keys(options.keys).length === 0
        ? "no compute credential is bound (BRAIN_UI_COMPUTE_KEYS)"
        : "the host compute state directory is not masked from workers";
    }
    if (core === null) return coreProblem;
    return null;
  }

  const leakReason = (name: string) =>
    `the compute credential variable ${name} would also reach worker processes (BRAIN_UI_SUBPROCESS_ENV_EXTRA or an agent credential); hosted compute is off until it is not forwarded`;

  /** Why hosted compute refuses every new admission, or null: any forwarded name is enough. */
  function disabledReason(): string | null {
    const unusable = hostUnusable();
    if (unusable) return unusable;
    for (const provider of providersOfInterest())
      for (const name of boundNames(provider)) if (leaked(name)) return leakReason(name);
    return null;
  }

  /**
   * Why the host cannot act on a job it already admitted, or null. Only the
   * job's own credential counts: another binding's forwarded name says nothing
   * about this job, and holding it would leave its sandbox running unattended.
   */
  function jobUnusable(instance: InstanceConfig | null): string | null {
    const unusable = hostUnusable();
    if (unusable) return unusable;
    const name = instance ? keyEnvOf(instance) : null;
    return name && boundNames(instance!.provider!).has(name) && leaked(name)
      ? leakReason(name)
      : null;
  }

  /** The variable an instance reads its credential from, or null. */
  function keyEnvOf(instance: InstanceBinding): string | null {
    if (instance.byValue || instance.provider === null) return null;
    return instance.apiKeyEnv ?? builtins.get(instance.provider)?.defaultKeyEnv ?? null;
  }

  /**
   * The env core reads one instance's credential from: that instance's own
   * variable, when it is bound for its provider, and nothing else, so a
   * call can never carry a key bound for another provider or instance.
   */
  function credentialEnvFor(
    instance: InstanceConfig | undefined,
    onRead?: () => void,
  ): NodeJS.ProcessEnv {
    const name = instance ? keyEnvOf(instance) : null;
    if (!instance || !name || !boundNames(instance.provider!).has(name)) return {};
    // Resolve only when core needs the provider. Local settlement after
    // abandonment must work even when the credential store is unavailable.
    return {
      get [name]() {
        // A retry can discover a forwarded default after the initial check.
        const value = jobUnusable(instance) ? undefined : credential(name);
        if (value) onRead?.();
        return value;
      },
    };
  }

  /** Every bound credential value, for redaction of anything a provider echoed. */
  function secrets(): string[] {
    const values: string[] = [];
    for (const provider of providersOfInterest())
      for (const name of boundNames(provider)) {
        const value = credential(name);
        if (typeof value === "string" && value.length >= 4) values.push(value);
      }
    return values;
  }

  function redact<T>(value: T): T {
    const values = secrets();
    if (!values.length) return value;
    const walk = (v: unknown): unknown => {
      if (typeof v === "string")
        return values.reduce((text, secret) => text.split(secret).join("[redacted]"), v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object")
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
      return v;
    };
    return walk(value) as T;
  }

  /** An instance as core's config schema takes it. Credentials are named, never present. */
  function coreEntry(instance: InstanceConfig): Record<string, unknown> {
    return {
      provider: instance.provider,
      ...(instance.apiKeyEnv ? { apiKeyEnv: instance.apiKeyEnv } : {}),
      ...(instance.options ? { options: instance.options } : {}),
      lease: { maxSeconds: instance.lease.maxSeconds },
      ...(instance.maxConcurrent !== null ? { maxConcurrent: instance.maxConcurrent } : {}),
      ...(instance.hourlyCeilingUsd !== null
        ? { hourlyCeilingUsd: instance.hourlyCeilingUsd }
        : {}),
      ...(instance.retainOnRelease !== null ? { retainOnRelease: instance.retainOnRelease } : {}),
    };
  }

  /** Why the host refuses an instance before core sees it, or null. */
  async function instanceRefusal(
    id: string,
    instance: InstanceConfig,
  ): Promise<ComputeToolResult | null> {
    if (instance.byValue || instance.provider === null) {
      return refusal(
        "provider_unavailable",
        `"${id}" names a provider value; hosted runs accept only built-in providers, because the host never runs brain code`,
      );
    }
    const known = await builtin(instance.provider);
    const disabled = disabledReason();
    if (disabled)
      return refusal("compute_disabled", `Hosted external compute is off: ${disabled}.`);
    if (known.package === "missing") return null; // core reports the missing package as provider_unavailable
    const keyEnv = keyEnvOf(instance);
    if (keyEnv && !boundNames(instance.provider).has(keyEnv)) {
      return refusal(
        "provider_unavailable",
        `"${id}" reads its credential from ${keyEnv}, which the host operator has not bound for hosted compute (BRAIN_UI_COMPUTE_KEYS)`,
      );
    }
    return null;
  }

  function instanceReadiness(): ComputeReadiness["instances"] {
    if (!lastInstances) return null;
    return lastInstances.map((instance) => {
      const keyEnv = keyEnvOf(instance);
      const bound =
        instance.provider !== null && keyEnv !== null && boundNames(instance.provider).has(keyEnv);
      return {
        id: instance.id,
        provider: instance.provider,
        builtin: !instance.byValue && instance.provider !== null,
        credential: keyEnv,
        bound,
        present: bound && credentialPresent(keyEnv!),
        refusal: instance.byValue ? "provider value" : !bound ? "credential not bound" : null,
      };
    });
  }

  /** The turn's configuration, read once per turn. */
  function turnConfig(ctx: ComputeTurnContext): Promise<ComputeConfigRead> {
    let read = turnConfigs.get(ctx.turnId);
    if (!read) {
      read = options.readConfig(ctx).then(
        async (result) => {
          if (!result.ok) return result;
          const parsed = HostedComputeSummary.safeParse(result.config);
          if (!parsed.success)
            return {
              ok: false as const,
              reason: "the brain's compute configuration summary did not parse",
            };
          for (const instance of Object.values(parsed.data.providers))
            if (instance.provider && !instance.byValue) await builtin(instance.provider);
          // Retain names only. A later successful load can supply a default
          // for a configuration this turn has already read.
          lastInstances = Object.entries(parsed.data.providers).map(
            ([id, { provider, byValue, apiKeyEnv }]) => ({ id, provider, byValue, apiKeyEnv }),
          );
          return { ok: true as const, config: parsed.data };
        },
        (error) => {
          // A launch refused for private state is neither a failed read nor
          // cached: the typed refusal reaches the turn and the next call checks
          // again (#4973 r4 F47).
          if (privateStateRefusalOf(error)) {
            if (turnConfigs.get(ctx.turnId) === read) turnConfigs.delete(ctx.turnId);
            throw error;
          }
          return {
            ok: false as const,
            reason: "the brain's compute configuration could not be read",
          };
        },
      );
      turnConfigs.set(ctx.turnId, read);
    }
    return read;
  }

  /** A core operation set for one caller over the given instances, with `env` as its only credentials. */
  async function opsFor(
    caller: ComputeCaller,
    providers: Record<string, InstanceConfig>,
    env: NodeJS.ProcessEnv,
    budget: ComputeBudget = ledger,
    hosted?: {
      sourcePolicy: Pick<EffectiveGovernancePolicy, "providers">;
      approve: (plan: ComputePlan) => Promise<"approved" | "required" | "denied">;
      recheck: () => boolean;
    },
  ): Promise<ComputeOps | null> {
    const host = await coreModule();
    if (!host) return null;
    const config = {
      compute: {
        providers: Object.fromEntries(
          Object.entries(providers).map(([id, instance]) => [id, coreEntry(instance)]),
        ),
      },
    };
    return host.createHostedComputeOps({
      root: brainPath,
      config: config as never,
      caller,
      env,
      serviceOptions: { ...serviceOverrides, stateDir: options.stateDir! },
      hosted: {
        sourcePolicy: { providers: hosted?.sourcePolicy.providers ?? [] },
        approve: hosted ? (plan) => hosted.approve(plan) : () => "denied",
        budget,
        ...(hosted ? { recheck: () => hosted.recheck() } : {}),
      },
    });
  }

  // The host state root is trusted. Job IDs can also come from damaged
  // ledger rows, so never interpret one as a path.
  function jobFile(jobId: string): string {
    if (!options.stateDir || !/^[a-zA-Z0-9_-]+$/.test(jobId))
      throw new ComputeSettlementError("visit", "AdmissionUnreadable");
    return join(options.stateDir, "jobs", jobId, "job.json");
  }

  // Older peers return job_unknown even on a transient read failure.
  // An inaccessible entry or a dangling link is not evidence of absence.
  function hasJobFile(jobId: string): boolean {
    try {
      lstatSync(jobFile(jobId));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new ComputeSettlementError("visit", { error });
    }
  }

  function hostedRecord(jobId: string) {
    const record = JSON.parse(readFileSync(jobFile(jobId), "utf8"));
    if (
      record?.schema !== 1 ||
      record.id !== jobId ||
      record.caller?.kind !== "hosted" ||
      !(record.reservation?.usd === null || Number.isFinite(record.reservation?.usd))
    )
      throw new ComputeVerificationError("Cannot verify hosted compute record");
    return record;
  }

  // An older core can settle through its two-argument callback or return
  // a shell-settled view without invoking it. Check the durable record at
  // both boundaries. Only a genuinely lost allocation can end as unknown.
  function terminalRecord(jobId: string) {
    const record = hostedRecord(jobId);
    if (
      !record.terminal ||
      record.terminal.state !== record.state ||
      hostedCleanup(record) !== "final"
    )
      throw new ComputeSettlementError("visit", "CleanupUnverified");
    return record;
  }

  /**
   * The host ledger behind core's `ComputeBudget`. Without one, or without
   * the turn's frozen admission, accounting is unavailable and nothing
   * starts. A warning the reservation crosses is recorded for the turn.
   */
  const ledgerFor = (ctx?: ComputeTurnContext, orphan = false): ComputeBudget => ({
    async reserve(jobId, usd, caller) {
      if (!options.budgets) throw new Error("this host has no budget ledger");
      if (caller.kind !== "hosted")
        throw new Error("only a hosted caller reserves against turn budgets");
      let reserved;
      try {
        reserved = await options.budgets.compute.reserve(jobId, caller.turn, caller.session, usd);
      } catch (error) {
        // Core includes the reason in the refusal it returns to the caller.
        throw new ComputeSettlementError("budget", { error });
      }
      for (const item of reserved.warnings) {
        const unit = item.costUsd !== null && item.costUsd >= item.warnUsd ? "usd" : "tokens";
        try {
          ctx?.govern({
            kind: "budget_warning",
            payload: {
              scope: item.scope,
              unit,
              limit: unit === "usd" ? item.warnUsd : item.warnTokens!,
              observed: unit === "usd" ? item.costUsd! : item.tokens!,
              source: ctx.policyHash ? "policy" : "default",
            } as never,
          });
        } catch (error) {
          log("WARN", "compute budget warning not recorded", failureKind(error));
        }
      }
      return reserved.verdict;
    },
    async settle(jobId, actualUsd, reservedUsd) {
      if (!options.budgets) throw new Error("this host has no budget ledger");
      try {
        // Older peers pass only two arguments and can price abandonment
        // before returning the view to observe(). Under their owner lock,
        // verify the terminal record before accepting any provider reading.
        if (reservedUsd === undefined && actualUsd === null) {
          // Unknown actual spend still has an original reservation, possibly
          // itself null. The admission charge survives failed publication,
          // including a failed first publish with no job file to read.
          if (!ctx || hasJobFile(jobId)) terminalRecord(jobId);
          const charge = db
            .query<{ reserved_usd: number | null }, [string]>(
              "SELECT reserved_usd FROM compute_budget_charges WHERE job_id = ?",
            )
            .get(jobId);
          if (!charge) throw new ComputeVerificationError("Missing compute budget charge");
          reservedUsd = charge.reserved_usd;
        } else if (reservedUsd === undefined) {
          const record = terminalRecord(jobId);
          reservedUsd = record.reservation.usd;
          if (record.terminal.state === "abandoned") actualUsd = null;
        }
        // Zero changes can mean a replay, a missing reservation or a suppressed write.
        const orphanRunId = orphan ? COMPUTE_RUN_PREFIX + jobId : undefined;
        if (!(await options.budgets.compute.settle(jobId, actualUsd, reservedUsd, orphanRunId))) {
          computeHostWrites.requireSettledReservation(db, jobId, actualUsd, reservedUsd);
        }
      } catch (error) {
        // Both current and older peers persist the thrown message in a
        // receipt. Never pass through database, file or credential errors.
        throw new ComputeSettlementError("budget", { error });
      }
    },
  });
  const ledger = ledgerFor();
  const orphanLedger = ledgerFor(undefined, true);
  // Job records commit on the writer; every read of them waits for the
  // records submitted before it.
  const writes = trackedCaller(procedureCaller(db, computeHostWrites, undefined, options.writer));

  const jobRow = async (jobId: string): Promise<JobRow | null> => {
    await writes.tail();
    return db
      .query("SELECT * FROM compute_hosted_jobs WHERE job_id = ?")
      .get(jobId) as JobRow | null;
  };
  const callerOf = (row: JobRow): ComputeCaller => ({
    kind: "hosted",
    principal: row.principal_id,
    session: row.session_id,
    turn: row.turn_id,
  });

  /** The configuration a job was admitted under, or null when it cannot be read. */
  function admittedInstance(row: JobRow): InstanceConfig | null {
    try {
      return InstanceSummary.parse(JSON.parse(row.instance_config));
    } catch {
      return null;
    }
  }

  /** The job's admitted instance, its credential only, and the caller: the turn's, or the job's own for the driver. */
  async function opsForJob(
    row: JobRow,
    caller: ComputeCaller = callerOf(row),
    budget: ComputeBudget = ledger,
    onCredentialRead?: () => void,
  ): Promise<ComputeOps | null> {
    const instance = admittedInstance(row);
    if (!instance) return null;
    if (instance.provider) await builtin(instance.provider);
    const ops = await opsFor(
      caller,
      { [row.instance]: instance },
      credentialEnvFor(instance, onCredentialRead),
      budget,
    );
    // Peers predating hosted abandonment may otherwise issue a usage read
    // and save over damaged evidence before the host sees the callback.
    if (ops && !ops.abandonHosted && hostedCleanup(hostedRecord(row.job_id)) === "invalid")
      throw new ComputeSettlementError("visit", "CleanupUnverified");
    return ops;
  }

  // ---------------------------------------------------------------- Activity

  const activityWrite = (what: string, write: () => unknown) => {
    try {
      const result = write();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void Promise.resolve(result)
          .then(() => options.activity?.stream.pump())
          .catch((error) => log("WARN", `compute activity ${what} failed`, failureKind(error)));
      } else options.activity?.stream.pump();
    } catch (error) {
      log("WARN", `compute activity ${what} failed`, failureKind(error));
    }
  };

  function rootSpan(row: JobRow, attrs: Record<string, unknown>): StartSpanInput {
    return {
      spanId: row.run_id,
      runId: row.run_id,
      name: computeHostWrites.COMPUTE_SPAN_NAME,
      kind: "tool",
      origin: "compute",
      sessionId: row.session_id,
      jobName: row.instance,
      principalId: row.principal_id,
      startedAt: row.created_at,
      attrs: {
        "brain.compute.job": row.job_id,
        "brain.compute.turn": row.turn_id,
        ...(row.tool_use_id ? { "brain.compute.tool_use": row.tool_use_id } : {}),
        ...attrs,
      },
    };
  }

  function startRun(row: JobRow, attrs: Record<string, unknown>): void {
    const store = options.activity?.store;
    if (store) activityWrite("start", () => store.startSpan(rootSpan(row, attrs)));
  }

  /**
   * A stale writer can lose its span to the Activity sweep before recovery.
   * Keep that write-once interruption and its rollup. With retained detail,
   * record the job's later result separately in the host settlement transaction.
   */
  async function finishActivity(
    store: ActivityRuntime["store"],
    row: JobRow,
    end: EndSpanInput,
  ): Promise<boolean> {
    const id = row.run_id;
    if (id !== COMPUTE_RUN_PREFIX + row.job_id)
      throw new ComputeVerificationError("Inconsistent compute run identity");
    let { span, rollup } = computeHostWrites.readComputeActivity(store, row, end, "resume");

    // A failed start must not turn a no-op finish into success. Never
    // recreate pruned detail when the durable rollup already exists.
    if (!span && !rollup) {
      await store.startSpan(rootSpan(row, {}));
      ({ span, rollup } = computeHostWrites.readComputeActivity(store, row, end, "resume"));
    }
    if (span && span.outcome === null) {
      const batch = getActivityBatchOps(store);
      if (batch) {
        await batch.finishRun(id, id, end, {
          outcome: end.outcome,
          reason: end.reason ?? "compute job ended",
        });
      } else {
        await store.endSpan(id, end);
        await store.rollupRun(id);
      }
    } else if (span && !rollup) {
      // The end may have committed before a failed standalone rollup.
      await store.rollupRun(id);
    }

    const finished = computeHostWrites.readComputeActivity(store, row, end, "finished");
    return finished.span?.outcome === "interrupted";
  }

  /**
   * The open host row is the durable retry signal. Leave it open until the
   * terminal span and rollup commit, including on the missing-job path. A
   * crash after Activity commits can safely repeat the idempotent finish.
   */
  async function finishRun(
    row: JobRow,
    end: EndSpanInput,
    reservedUsd: number | null,
    job?: { state: string; cleanup: { state: string } },
    bound = true,
  ): Promise<ComputeSettlementError | undefined> {
    const activity = options.activity;
    let interrupted = false;
    try {
      if (activity) interrupted = await finishActivity(activity.store, row, end);
    } catch (error) {
      return new ComputeSettlementError("activity", { error });
    }
    const actualUsd = end.usage?.costUsd ?? null;
    const result = activity
      ? {
          end,
          interrupted,
          state: job?.state ?? null,
          cleanup: job?.cleanup.state ?? null,
        }
      : undefined;
    try {
      row.settled_at = bound
        ? await writes.call("settled", row, now(), actualUsd, reservedUsd, result)
        : await writes.call(
            "settledUnbound",
            row.job_id,
            row,
            now(),
            actualUsd,
            reservedUsd,
            result,
          );
    } catch (error) {
      return new ComputeSettlementError("host", { error });
    }
    try {
      activity?.stream.pump();
    } catch (error) {
      log("WARN", "compute Activity notification failed", failureKind(error));
    }
  }

  /**
   * Record what a visit saw: a new state as one event, uncertainty as a
   * stuck flag, settlement as the run's end. A job is settled only once core
   * reports it settled, its reservation included, and the host ledger has
   * committed the settlement. A failed ledger or Activity write leaves it open
   * and tracked, so the next visit retries it. A settled row is never
   * rewritten.
   */
  async function observe(
    row: JobRow,
    job: ComputeJobOutput,
    bound = true,
  ): Promise<ComputeSettlementError | undefined> {
    // Older shell reconcilers can publish a provider reading even after
    // abandonment. Normalize the host view, including subsequent tool reads,
    // before either the ledger or Activity sees it. Leave the CLI record alone.
    if (job.terminal?.state === "abandoned")
      job.cost = {
        estimate: job.cost.estimate,
        actual: { usd: null, coverage: "unknown", source: "none" },
      };
    if (row.settled_at !== null) return;
    // A shell may have settled the core record without a host ledger.
    // Every early return, including a failed observation, is still pending
    // for the turn until the host stamp commits.
    const coreSettled = job.settled;
    job.settled = false;
    const store = options.activity?.store;
    const key = `${job.state}/${job.cleanup.state}`;
    const changed = row.observed !== key;
    if (changed) {
      try {
        // Without a hosted row there is no observation to keep. The marker
        // holds the retry open once the ledger has settled.
        if (bound) await writes.call("observed", row.job_id, key);
        else await writes.call("unfinished", row.job_id);
        row.observed = key;
      } catch (error) {
        return new ComputeSettlementError("observation", { error });
      }
    }
    if (store) {
      activityWrite("heartbeat", () => store.heartbeat(row.run_id, now()));
      if (changed) {
        activityWrite("event", () =>
          store.appendEvent(
            row.run_id,
            "compute_state",
            {
              state: job.state,
              cleanup: job.cleanup.state,
              ...(job.exit ? { exit: job.exit } : {}),
              ...(job.uncertain ? { uncertain: job.uncertain } : {}),
              // A package loader's exception can include credential values.
              ...(job.blocked ? { blocked: settlementMessage("visit") } : {}),
            },
            now(),
          ),
        );
        if (job.state === "uncertain") {
          // Never read as success or failure: open, flagged, and left for reconciliation.
          activityWrite("stuck", () =>
            store.patchSpan(row.run_id, {
              attrs: {
                "brain.compute.stuck": true,
                "brain.compute.uncertain": job.uncertain?.reason ?? "unknown",
              },
            }),
          );
        }
      }
    }
    if (!coreSettled || !job.terminal) return;
    try {
      const record = terminalRecord(row.job_id);
      if (record.state !== job.state || record.cleanup.state !== job.cleanup.state)
        return new ComputeSettlementError("visit", "CleanupUnverified");
    } catch (error) {
      return new ComputeSettlementError("visit", { error });
    }
    // Core settled the reservation through the ledger it was given. A process
    // without this host's ledger (a shell reconcile over a shared pool) settles
    // the job without it, so the host settles here too; the ledger keeps the
    // first settlement, whichever process reaches it.
    try {
      await ledger.settle(
        row.job_id,
        job.cost.actual.coverage === "complete" ? job.cost.actual.usd : null,
        job.cost.estimate.usd,
      );
    } catch (error) {
      return new ComputeSettlementError("budget", { error });
    }
    const complete = job.cost.actual.coverage === "complete" && job.cost.actual.usd !== null;
    const failure = await finishRun(
      row,
      {
        outcome: spanOutcome(job),
        endedAt: now(),
        reason: `${job.terminal.state}: ${job.terminal.reason}; cleanup ${job.cleanup.state}`,
        attrs: {
          "brain.compute.cleanup": job.cleanup.state,
          "brain.compute.stuck": false,
          "brain.compute.cost_coverage": job.cost.actual.coverage,
          ...(job.cleanup.retainedUntil
            ? { "brain.compute.retained_until": job.cleanup.retainedUntil }
            : {}),
        },
        ...(complete ? { usage: { costUsd: job.cost.actual.usd! } } : {}),
      },
      job.cost.estimate.usd,
      job,
      bound,
    );
    job.settled = row.settled_at !== null;
    return failure;
  }

  /**
   * The finished view of a job whose admission is lost or unreadable, or null
   * while anything about it is still open. The record must say core settled
   * it with a verified release: then nothing is left to call, choose or
   * accept, and the host only copies the result (#3347).
   */
  function finishedJob(
    jobId: string,
  ): { record: ReturnType<typeof hostedRecord>; job: ComputeJobOutput } | null {
    const record = hostedRecord(jobId);
    if (
      !record.terminal ||
      record.terminal.state !== record.state ||
      hostedCleanup(record) !== "final" ||
      record.reservation.settled !== true ||
      record.reservation.settlementPending ||
      record.uncertain !== null
    )
      return null;
    const { cleanup } = record;
    return {
      record,
      job: {
        ...record,
        cleanup: {
          state: cleanup.state,
          retainedUntil:
            cleanup.retainedUntil === null ? null : new Date(cleanup.retainedUntil).toISOString(),
          lastError: cleanup.lastError,
        },
        cost: structuredClone(record.cost),
        blocked: null,
        settled: true,
      },
    };
  }

  /** The admission charge, which outlives the reservation, the binding and the record. */
  const chargeOf = (jobId: string) =>
    db
      .query<
        {
          turn_id: string;
          session_id: string | null;
          reserved_usd: number | null;
          settled_at: number | null;
          actual_usd: number | null;
        },
        [string]
      >(
        "SELECT turn_id, session_id, reserved_usd, settled_at, actual_usd FROM compute_budget_charges WHERE job_id = ?",
      )
      .get(jobId);

  /** Core's refusal of an owner decision, as the route answers it. */
  function refused(code: string): "record_unusable" | "conflict" | "unavailable" {
    // The host knows this job. Its record is damaged or names another one.
    if (code === "job_unknown") return "record_unusable";
    return code === "policy_denied" || code === "concurrency_exhausted"
      ? "conflict"
      : "unavailable";
  }

  /**
   * A stand-in for a missing hosted row, enough to finish the job's own
   * Activity run and nothing else. It is never stored and never used for a
   * provider call. A retained run keeps its own start and tool call.
   */
  function unboundRow(
    jobId: string,
    known: Pick<JobRow, "principal_id" | "session_id" | "turn_id" | "instance" | "created_at">,
  ): JobRow {
    const run_id = COMPUTE_RUN_PREFIX + jobId;
    const store = options.activity?.store;
    const span = store?.getSpan(run_id);
    const toolUse = span?.attrs["brain.compute.tool_use"];
    return {
      ...known,
      job_id: jobId,
      run_id,
      tool_use_id: typeof toolUse === "string" ? toolUse : null,
      instance_config: "null",
      created_at: span?.startedAt ?? store?.runRollup?.(run_id)?.startedAt ?? known.created_at,
      settled_at: null,
      observed: null,
    };
  }

  /** Whether the admission charge names this record's own turn, conversation and amount. */
  function chargedFor(jobId: string, record: ReturnType<typeof hostedRecord>): boolean {
    const charge = chargeOf(jobId);
    return (
      charge !== null &&
      charge.turn_id === record.caller.turn &&
      charge.session_id === record.caller.session &&
      charge.reserved_usd === record.reservation.usd
    );
  }

  /** Finish a job whose hosted row is lost, once its own record proves it over. */
  async function finishUnbound(jobId: string): Promise<boolean> {
    let finished;
    try {
      finished = finishedJob(jobId);
    } catch (error) {
      throw new ComputeSettlementError("visit", { error });
    }
    if (!finished) return false;
    const { record, job } = finished;
    if (!chargedFor(jobId, record)) throw new ComputeSettlementError("visit", "AdmissionMissing");
    const row = unboundRow(jobId, {
      principal_id: record.caller.principal,
      session_id: record.caller.session,
      turn_id: record.caller.turn,
      instance: record.instance,
      created_at: record.createdAt,
    });
    const failed = await observe(row, job, false);
    if (failed) throw failed;
    return row.settled_at !== null;
  }

  /**
   * Settle a job whose record is permanently lost, after the owner accepted
   * that. No provider is called and no release is claimed: cleanup stays
   * unknown and the admitted amount keeps counting. A result that Activity
   * or the ledger committed before the loss stands.
   */
  async function settleLost(jobId: string, row: JobRow | null): Promise<{ cleanup: string }> {
    const charge = chargeOf(jobId);
    if (!charge) throw new ComputeSettlementError("budget", "AdmissionMissing");
    const actual = charge.settled_at === null ? null : charge.actual_usd;
    if (!row) {
      try {
        await writes.call("unfinished", jobId);
      } catch (error) {
        throw new ComputeSettlementError("observation", { error });
      }
    }
    await ledger.settle(jobId, actual, charge.reserved_usd);
    const store = options.activity?.store;
    const runId = COMPUTE_RUN_PREFIX + jobId;
    const span = store?.getSpan(runId) ?? null;
    const rollup = store?.runRollup?.(runId) ?? null;
    const evidence = span ?? rollup;
    let subject = row;
    if (!subject && evidence) {
      // Only the run's own identity is left. The charge must agree with it.
      if (
        evidence.sessionId !== charge.session_id ||
        (span && span.attrs["brain.compute.turn"] !== charge.turn_id)
      )
        throw new ComputeSettlementError("activity", "AdmissionMissing");
      subject = unboundRow(jobId, {
        principal_id: evidence.principalId!,
        session_id: evidence.sessionId!,
        turn_id: charge.turn_id,
        instance: evidence.jobName!,
        created_at: evidence.startedAt,
      });
    }
    if (!subject) {
      try {
        await writes.call("settledUnbound", jobId, null, now(), actual, charge.reserved_usd);
      } catch (error) {
        throw new ComputeSettlementError("host", { error });
      }
      return { cleanup: "unknown" };
    }
    const usage = actual === null ? {} : { usage: { costUsd: actual } };
    const closed = evidence?.outcome && evidence.outcome !== "interrupted" ? evidence : null;
    const recorded = span?.attrs["brain.compute.cleanup"];
    const cleanup = closed && typeof recorded === "string" ? recorded : "unknown";
    const reason = closed
      ? ((span ? span.outcomeReason : rollup!.failureReason) ?? undefined)
      : "abandoned: the owner accepted that the job record is permanently lost; cleanup unknown";
    const end: EndSpanInput = {
      outcome: closed ? closed.outcome! : "error",
      endedAt: closed?.endedAt ?? now(),
      ...(reason === undefined ? {} : { reason }),
      attrs: closed
        ? (span?.attrs ?? {})
        : {
            "brain.compute.cleanup": "unknown",
            "brain.compute.stuck": false,
            "brain.compute.cost_coverage": actual === null ? "unknown" : "complete",
          },
      ...usage,
    };
    const failed = await finishRun(
      subject,
      end,
      charge.reserved_usd,
      { state: "abandoned", cleanup: { state: cleanup } },
      row !== null,
    );
    if (failed) throw failed;
    return { cleanup };
  }

  /**
   * A lost admission for an unchanged job with no uncertainty ends the
   * run at unknown cost. The last observation alone can predate a release,
   * cancellation or settlement. Require the current job to corroborate it
   * before taking this fallback, even when the observation write failed.
   */
  async function abandonRun(row: JobRow): Promise<ComputeSettlementError | undefined> {
    let reservedUsd: number | null;
    try {
      const job = hostedRecord(row.job_id);
      if (
        job.caller.principal !== row.principal_id ||
        job.caller.session !== row.session_id ||
        job.caller.turn !== row.turn_id ||
        job.instance !== row.instance ||
        // A damaged configuration cannot stand in for the owner's decision,
        // even when an uncertain allocation returned no sandbox reference.
        job.state === "uncertain" ||
        job.uncertain !== null ||
        job.cancelRequested !== false ||
        job.outcome !== null ||
        job.terminal !== null ||
        job.reservation.settled !== false ||
        job.reservation.settlementPending ||
        job.state === "releasing" ||
        hostedCleanup(job) === "invalid" ||
        job.cleanup.state === "release_failed" ||
        row.observed !== `${job.state}/${job.cleanup.state}`
      )
        return new ComputeSettlementError("visit", "AdmissionUnreadable");
      reservedUsd = job.reservation.usd;
    } catch (error) {
      return new ComputeSettlementError("visit", { error });
    }
    try {
      await ledger.settle(row.job_id, null, reservedUsd);
    } catch (error) {
      return new ComputeSettlementError("budget", { error });
    }
    return finishRun(
      row,
      {
        outcome: "error",
        endedAt: now(),
        reason:
          "the job's admission record cannot be read; reconcile it with brain compute reconcile",
        attrs: { "brain.compute.stuck": false, "brain.compute.cost_coverage": "unknown" },
      },
      reservedUsd,
    );
  }

  /** A damaged admission: copy a proven result, or end an unchanged unfinished job. */
  async function finishUnreadable(row: JobRow): Promise<ComputeSettlementError | undefined> {
    try {
      const finished = finishedJob(row.job_id);
      if (finished) {
        const { caller, instance } = finished.record;
        if (
          caller.principal !== row.principal_id ||
          caller.session !== row.session_id ||
          caller.turn !== row.turn_id ||
          instance !== row.instance
        )
          return new ComputeSettlementError("visit", "AdmissionUnreadable");
        return await observe(row, finished.job);
      }
    } catch (error) {
      return new ComputeSettlementError("visit", { error });
    }
    return abandonRun(row);
  }

  // ------------------------------------------------------------------ driver

  const tracked = new Map<
    string,
    { failures: number; retryAt?: number; reported?: boolean; orphan?: boolean }
  >();
  const initialDelay = options.driver?.initialDelayMs ?? 2_000;
  const maxDelay = options.driver?.maxDelayMs ?? 15_000;
  const perPass = options.driver?.visitsPerPass ?? 16;
  const maxFailures = options.driver?.maxFailures ?? 5;
  let delay = initialDelay;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy: Promise<void> | undefined;

  const schedule = () => {
    if (closed || busy || timer || tracked.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void pass();
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  };

  /**
   * Whether this visit reached the job, so its earlier failure is over. Core
   * reads the credential only under the job's lock, so an unread one means
   * another process held it. A poll the provider refused still returns a
   * running view, and so does a failed search for a lost allocation. Only
   * the receipts tell those from an answer.
   */
  function reached(jobId: string, job: ComputeJobOutput, credentialRead: boolean): boolean {
    if (!credentialRead) return false;
    const record = hostedRecord(jobId);
    const last = record.receipts?.at(-1);
    if (record.state !== job.state) return false;
    if (job.state === "running") return last?.step === "poll" && last.outcome === "running";
    return (
      job.state === "uncertain" &&
      (last?.step !== "find" || last.outcome === "ok" || last.outcome === "not_found")
    );
  }

  /**
   * One visit. "hold" is neither progress nor a failure: nothing was learned,
   * so the entry keeps its failures and its cadence.
   */
  async function visit(jobId: string, orphan = false): Promise<"keep" | "drop" | "hold"> {
    const row = await jobRow(jobId);
    if (row?.settled_at != null) return "drop";
    if (
      computeHostWrites.hasAcceptedLoss(db, jobId) &&
      computeHostWrites.hasPendingSettlement(db, jobId)
    ) {
      if (!hasJobFile(jobId)) {
        await settleLost(jobId, row);
        return "drop";
      }
      // The record is back, so it decides again. A later loss is a new one.
      try {
        await writes.call("withdrawLoss", jobId);
      } catch (error) {
        throw new ComputeSettlementError("observation", { error });
      }
    }
    if (!row) {
      const pending = db
        .query<{ orphan: number; reserved_usd: number | null }, [string]>(
          "SELECT orphan, reserved_usd FROM compute_pending_settlements WHERE job_id = ?",
        )
        .get(jobId);
      if (!pending) return "drop";
      // Only a boot-discovered reservation with no evidence of a published
      // job can settle locally. A missing binding cannot authorize a provider
      // call or prove cleanup. Recheck for a repaired admission on each visit.
      const runId = COMPUTE_RUN_PREFIX + jobId;
      const published = hasJobFile(jobId);
      // A record that proves the job over needs neither.
      if (published && (await finishUnbound(jobId))) return "drop";
      if (
        !orphan ||
        !pending.orphan ||
        published ||
        computeHostWrites.hasComputeActivity(db, runId)
      )
        throw new ComputeSettlementError(
          "visit",
          published ? "AdmissionMissing" : "JobRecordMissing",
        );
      await orphanLedger.settle(jobId, null, pending.reserved_usd);
      return "drop";
    }
    // No evidence about the admission or cleanup is available while core
    // cannot load. Keep the reservation and retry the same job.
    if (!(await coreModule())) throw new ComputeSettlementError("visit", "CoreUnavailable");
    // Core records a failed budget attempt in its private receipts and still
    // returns a job view. Observe this visit's ledger directly: cleanup and
    // partial usage can also legitimately leave a terminal job unsettled.
    let failed: ComputeSettlementError | undefined;
    let committed = false;
    let credentialRead = false;
    let live: ComputeJobOutput | undefined;
    const ops = await opsForJob(
      row,
      undefined,
      {
        ...ledger,
        async settle(...args) {
          try {
            await ledger.settle(...args);
            committed = true;
          } catch (error) {
            failed = new ComputeSettlementError("budget", { error });
            throw error;
          }
        },
      },
      () => {
        credentialRead = true;
      },
    );
    if (!ops) {
      failed = await finishUnreadable(row);
    } else {
      const result = await ops.status({ job: jobId }).catch((error: unknown) => {
        // The job store publishes core's outcome after the ledger has committed.
        // Never expose a filesystem error or confuse this with a rejected charge.
        if (committed) throw new ComputeSettlementError("publication", { error });
        if (failed) throw failed;
        throw error;
      });
      if (result.ok) {
        const observed = await observe(row, result.job);
        failed ??= observed;
        // A readable record can still report a failed visit. A running
        // command, an owner decision or a partial usage read can wait
        // normally when neither the target nor cleanup has failed.
        if (row.settled_at === null) {
          if (result.job.cleanup.state === "release_failed")
            failed ??= new ComputeSettlementError("visit", "ReleaseFailed");
          else if (result.job.blocked != null)
            failed ??= new ComputeSettlementError("visit", "ProviderBlocked");
        }
        // An ended or releasing job still owes its settlement, which alone
        // clears its cause.
        if (!result.job.terminal && result.job.state !== "releasing") live = result.job;
      } else {
        // A refusal (including a temporarily missing file) gives no
        // evidence of progress or cleanup. Keep the existing obligation.
        throw new ComputeSettlementError(
          "visit",
          hasJobFile(jobId) ? "JobRefused" : "JobRecordMissing",
        );
      }
    }
    if (failed) throw failed;
    if (row.settled_at !== null) return "drop";
    if (!live) return "keep";
    if (!reached(jobId, live, credentialRead)) return "hold";
    return (await recover(row, live)) ? "keep" : "hold";
  }

  /** Clear an outage, or an uncertainty the job came back from, that this visit proved over. */
  async function recover(row: JobRow, job: ComputeJobOutput): Promise<boolean> {
    const span = options.activity?.store.getSpan(row.run_id);
    const stuck =
      job.state === "running" &&
      span?.outcome === null &&
      span.attrs["brain.compute.stuck"] === true;
    if (!stuck && !computeHostWrites.hasOpenFailure(db, row.job_id)) return true;
    let recovered: boolean;
    try {
      recovered = await writes.call(
        "recovered",
        row.job_id,
        row.run_id,
        `${job.state}/${job.cleanup.state}`,
        job.state === "uncertain" ? (job.uncertain?.reason ?? "unknown") : null,
        now(),
      );
    } catch (error) {
      throw new ComputeSettlementError("observation", { error });
    }
    if (recovered) activityWrite("recovery", () => undefined);
    return recovered;
  }

  async function reportSettlementFailure(id: string, failure: ComputeSettlementError) {
    const { site, message, errorClass, errorCode } = failure;
    const cause = { jobId: id, at: now(), site, errorClass, errorCode, message };
    // A log attribute is never null. An absent code says the same.
    const logged = {
      jobId: id,
      at: cause.at,
      site,
      message,
      retrying: true,
      ...failureKind(failure),
    };
    try {
      if (!(await writes.call("recordFailure", id, site, cause.at, errorClass, errorCode)))
        return true;
    } catch (error) {
      const unsaved = computeFailureKind(error);
      log("WARN", "Could not record compute settlement failure", {
        ...logged,
        recordErrorClass: unsaved.errorClass,
        ...(unsaved.errorCode ? { recordErrorCode: unsaved.errorCode } : {}),
      });
      return false;
    }
    log("WARN", "Hosted compute settlement entered slow reconciliation", logged);
    const store = options.activity?.store;
    if (store) {
      const runId = COMPUTE_RUN_PREFIX + id;
      // A completed span is immutable. The event also reaches closed runs
      // while detail is retained. Owner status survives pruning or a failed start.
      activityWrite("settlement failure", () =>
        store.appendEvent(runId, "compute_settlement_failed", cause, cause.at),
      );
      activityWrite("stuck", () =>
        store.patchSpan(runId, {
          attrs: {
            "brain.compute.stuck": true,
            "brain.compute.uncertain": cause.message,
            "brain.compute.reconcile_failed_at": cause.at,
          },
        }),
      );
    }
    return true;
  }

  async function pass(): Promise<void> {
    if (closed) return;
    if (busy) return busy;
    let finish!: () => void;
    busy = new Promise((resolve) => {
      finish = resolve;
    });
    try {
      for (const id of [...tracked]
        .filter(([, entry]) => !entry.retryAt || entry.retryAt <= now())
        .slice(0, perPass)
        .map(([id]) => id)) {
        if (closed) break;
        const entry = tracked.get(id);
        if (!entry) continue;
        tracked.delete(id);
        try {
          const result = await visit(id, entry.orphan);
          if (result === "keep") tracked.set(id, { failures: 0 });
          else if (result === "hold")
            tracked.set(id, {
              ...entry,
              ...(entry.failures >= maxFailures ? { retryAt: now() + maxDelay } : {}),
            });
        } catch (error) {
          const failures = Math.min(entry.failures + 1, maxFailures);
          const retry = {
            failures,
            orphan: entry.orphan,
            reported: entry.reported ?? false,
            ...(failures >= maxFailures ? { retryAt: now() + maxDelay } : {}),
          };
          tracked.set(id, retry);
          if (failures >= maxFailures && !retry.reported) {
            // Unexpected exceptions can contain credentials. Report only
            // the failed operation and the kind of failure.
            retry.reported = await reportSettlementFailure(
              id,
              error instanceof ComputeSettlementError
                ? error
                : new ComputeSettlementError("visit", { error }),
            );
          }
        }
      }
    } finally {
      busy = undefined;
      finish();
      delay = Math.min(maxDelay, Math.ceil(delay * 1.5));
      schedule();
    }
  }

  function track(jobId: string, orphan = false): void {
    if (closed || tracked.has(jobId)) return;
    tracked.set(jobId, { failures: 0, orphan });
    delay = initialDelay;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    schedule();
  }

  const inflight = new Set<Promise<void>>();
  function cancelRows(rows: JobRow[], reason: string): Promise<void> {
    const work = cancelEach(rows, reason);
    inflight.add(work);
    void work.finally(() => inflight.delete(work)).catch(() => {});
    return work;
  }
  async function cancelEach(rows: JobRow[], reason: string): Promise<void> {
    await Promise.all(
      rows.map(async (row) => {
        try {
          const ops = await opsForJob(row);
          if (!ops) return;
          const store = options.activity?.store;
          if (store)
            activityWrite("event", () =>
              store.appendEvent(row.run_id, "compute_cancel", { reason }, now()),
            );
          const result = await ops.cancel({ job: row.job_id });
          if (result.ok) await observe(row, result.job);
          if (!result.ok || row.settled_at === null) track(row.job_id);
        } catch (error) {
          log("WARN", `hosted compute could not cancel ${row.job_id}`, failureKind(error));
          track(row.job_id);
        }
      }),
    );
  }

  /**
   * Turns the host was told to cancel, and each turn's compute calls still in
   * flight (R7). A run whose turn is cancelled while core is still admitting
   * it is cancelled the moment its record exists, before any allocation, and
   * `cancelTurn` waits for those calls before its last sweep. Bounded: a
   * cancelled turn's later calls are refused by its authority anyway.
   */
  const cancelledTurns = new Set<string>();
  const turnCalls = new Map<string, Set<Promise<unknown>>>();
  const MAX_CANCELLED_TURNS = 1024;
  function rememberCancelled(turnId: string): void {
    cancelledTurns.delete(turnId);
    cancelledTurns.add(turnId);
    if (cancelledTurns.size > MAX_CANCELLED_TURNS)
      cancelledTurns.delete(cancelledTurns.values().next().value!);
  }
  function inFlight<T>(turnId: string, work: Promise<T>): Promise<T> {
    let calls = turnCalls.get(turnId);
    if (!calls) turnCalls.set(turnId, (calls = new Set()));
    calls.add(work);
    void work
      .finally(() => {
        calls!.delete(work);
        if (!calls!.size && turnCalls.get(turnId) === calls) turnCalls.delete(turnId);
      })
      .catch(() => {});
    return work;
  }

  const openRows = async (where = "", ...params: string[]): Promise<JobRow[]> => {
    await writes.tail();
    return db
      .query(`SELECT * FROM compute_hosted_jobs WHERE settled_at IS NULL${where}`)
      .all(...params) as JobRow[];
  };

  // ------------------------------------------------------------- turn calls

  /** The card a person approves: everything the run would send and cost, nothing secret. */
  function approvalCard(
    input: RequestCall["input"],
    plan: ComputePlan,
    tainted: boolean,
  ): Record<string, unknown> {
    return {
      instance: plan.instance,
      provider: plan.provider,
      lease_seconds: plan.lease.seconds,
      estimate:
        plan.estimate.usd === null
          ? "unknown (no hourly ceiling configured)"
          : `$${plan.estimate.usd.toFixed(4)} (ceiling × lease)`,
      retain: plan.retain,
      source: {
        hash: plan.source.hash,
        files: plan.source.files.map((file) => ({
          path: file.path,
          sha256: file.sha256,
          bytes: file.bytes,
        })),
      },
      argv: input.argv,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      env_names: Object.keys(input.env ?? {}).sort(),
      artifacts: plan.artifacts,
      ...(tainted
        ? {
            taint:
              "This conversation has read untrusted input; the command and its data may have been shaped by it.",
          }
        : {}),
    };
  }

  function forTurn(ctx: ComputeTurnContext) {
    const caller = (): HostedCaller | ComputeToolResult => {
      const session = ctx.sessionId();
      if (!session)
        return refusal(
          "policy_denied",
          "This conversation has no session yet; external compute is available once it has one.",
        );
      return { kind: "hosted", principal: ctx.principalId, session, turn: ctx.turnId };
    };
    // The conversation's earlier turns, and this turn's events not yet bound to its session.
    const tainted = (session: string) => {
      try {
        return sessionTaint(db, ctx.turnId, session) !== null;
      } catch {
        return true;
      }
    };
    const canAsk = () =>
      !ctx.autonomous && ctx.posture !== "voice" && !ctx.noGrantSurface && ctx.hasClient();

    const stopped = () => cancelledTurns.has(ctx.turnId) || !ctx.isCurrent();
    return (call: ComputeToolCall): Promise<ComputeToolResult> =>
      inFlight(ctx.turnId, compute(call));
    async function compute(call: ComputeToolCall): Promise<ComputeToolResult> {
      if (stopped()) return refusal("policy_denied", "This turn no longer has current authority.");
      if (ctx.autonomous)
        return refusal("policy_denied", "External compute is not available to autonomous turns.");
      await coreModule();
      const jobCall =
        call.tool === "brain_compute_status" ||
        call.tool === "brain_compute_cancel" ||
        call.tool === "brain_compute_collect";
      // A forwarded name stops new work. A job tool answers for its own job below.
      const disabled = jobCall ? hostUnusable() : disabledReason();
      if (disabled)
        return refusal("compute_disabled", `Hosted external compute is off: ${disabled}.`);
      const who = caller();
      if ("ok" in who) return who;
      const toolName = ctx.toolName(call.tool);

      if (jobCall) {
        // Only this conversation's own jobs, by the host's record; core checks
        // the session again. A later turn of the conversation may follow them
        // whichever principal the host authorized for it (R7): a re-login is
        // recorded on the job's run, another conversation sees no such job.
        const jobInput = (call as JobCall).input;
        const row = await jobRow(jobInput.job);
        if (!row || row.session_id !== who.session) {
          return refusal("job_unknown", `no compute job ${jobInput.job} for this conversation`);
        }
        if (row.principal_id !== who.principal) {
          const store = options.activity?.store;
          if (store)
            activityWrite("event", () =>
              store.appendEvent(
                row.run_id,
                "compute_principal",
                {
                  owner: row.principal_id,
                  principal: who.principal,
                  turn: who.turn,
                  tool: call.tool,
                },
                now(),
              ),
            );
          log(
            "INFO",
            `compute job ${row.job_id} reached by another principal of its conversation`,
            { owner: row.principal_id, principal: who.principal, turn: who.turn },
          );
        }
        try {
          const ops = await opsForJob(row, who);
          if (!ops)
            return refusal("provider_unavailable", "The job's admission record cannot be read.");
          // Checked once the provider has loaded: it can name the job's default variable.
          const unusable = jobUnusable(admittedInstance(row));
          if (unusable)
            return refusal("compute_disabled", `Hosted external compute is off: ${unusable}.`);
          const result =
            call.tool === "brain_compute_status"
              ? await ops.status(jobInput)
              : call.tool === "brain_compute_cancel"
                ? await ops.cancel(jobInput)
                : await ops.collect(jobInput);
          if (!result.ok) return redact(result);
          await observe(row, result.job);
          if (row.settled_at === null) track(row.job_id);
          if (call.tool === "brain_compute_collect" && "output" in result) {
            // A host path is never handed to the model: artifacts are named by path and hash.
            const collected = result as Extract<
              Awaited<ReturnType<ComputeOps["collect"]>>,
              { ok: true }
            >;
            return redact({
              ...collected,
              artifacts: collected.artifacts.map(({ file: _file, ...artifact }) => artifact),
            });
          }
          return redact(result);
        } catch {
          log("WARN", `hosted compute ${call.tool} failed`);
          return refusal(
            "provider_unavailable",
            "The compute service could not confirm the job's state. Try status again later.",
          );
        }
      }

      // Runtime input from a backend must never select an operator operation.
      if (
        call.tool !== "brain_compute_health" &&
        call.tool !== "brain_compute_plan" &&
        call.tool !== "brain_compute_run"
      )
        return refusal("policy_denied", "Unknown compute tool.");
      const read = await turnConfig(ctx);
      if (!read.ok)
        return refusal(
          "compute_disabled",
          `External compute is unavailable in this turn: ${read.reason}.`,
        );
      if (!read.config.enabled)
        return refusal(
          "compute_disabled",
          "No compute providers are configured (brain.config `compute`).",
        );
      const builtinsOnly: Record<string, InstanceConfig> = {};
      for (const [id, instance] of Object.entries(read.config.providers))
        if (!instance.byValue && instance.provider !== null) builtinsOnly[id] = instance;

      if (call.tool === "brain_compute_health") {
        // One instance at a time, each with only its own bound credential; an
        // instance the host refuses is reported without calling its provider.
        const wanted = (call as HealthCall).input.provider;
        if (wanted !== undefined && !Object.hasOwn(read.config.providers, wanted))
          return refusal("provider_unknown", `no compute instance named "${wanted}"`);
        const instances: Array<Record<string, unknown> & { id: string }> = [];
        for (const id of (wanted !== undefined
          ? [wanted]
          : Object.keys(read.config.providers)
        ).sort()) {
          const instance = read.config.providers[id]!;
          const refused = await instanceRefusal(id, instance);
          if (refused && !refused.ok) {
            instances.push({
              id,
              provider: instance.byValue ? null : instance.provider,
              status: "provider_unavailable",
              reason: refused.error.message,
              capabilities: null,
            });
            continue;
          }
          const ops = await opsFor(who, { [id]: instance }, credentialEnvFor(instance));
          if (!ops)
            return refusal("compute_disabled", `Hosted external compute is off: ${coreProblem}.`);
          const report = await ops.health({ provider: id });
          if (!report.ok) return redact(report);
          instances.push(...report.instances);
        }
        return redact({ ok: true, enabled: true, instances });
      }

      // plan and run
      const input = (call as RequestCall).input;
      const instance = read.config.providers[input.provider];
      if (instance) {
        const refused = await instanceRefusal(input.provider, instance);
        if (refused) return refused;
      }
      for (const path of [
        ...(input.source ?? []),
        ...(input.cwd !== undefined ? [input.cwd] : []),
      ]) {
        const normalized = posix.normalize(path).replace(/^\.\//, "");
        if (
          isEnvName(normalized.split("/")[0]!) ||
          PROTECTED_TIER_A.some((protectedPath) => isWithin(protectedPath, normalized))
        ) {
          return refusal(
            "source_refused",
            `${path} is a protected path (secrets, governance or start-up code) and is never sent to a provider`,
          );
        }
      }
      try {
        ctx.maskGuard?.assert(toolName, [
          ...(input.source ?? []),
          ...(input.cwd !== undefined ? [input.cwd] : []),
        ]);
      } catch (error) {
        if (error instanceof ProviderMaskRefusedError)
          return refusal("source_refused", error.message);
        throw error;
      }
      // Another call can discover a forwarded default while the card is open.
      let late: string | null = null;
      const recheck = () => !stopped() && (late = disabledReason()) === null;
      const run = call.tool === "brain_compute_run";
      const approve = async (plan: ComputePlan): Promise<"approved" | "required" | "denied"> => {
        if (!run) return canAsk() ? "approved" : "required";
        const isTainted = tainted(who.session);
        const record = (decision: "approved" | "declined" | "refused") => {
          const recorded = JSON.stringify({
            instance: plan.instance,
            argv: input.argv,
            source: plan.source.hash,
            lease_seconds: plan.lease.seconds,
          });
          try {
            ctx.govern({
              kind: "outward_action",
              payload: {
                tool: toolName,
                input: recorded.slice(0, MAX_RECORDED_INPUT),
                inputTruncated: recorded.length > MAX_RECORDED_INPUT,
                action: "compute_run",
                target: plan.instance,
                historyRewrite: false,
                tainted: isTainted,
                decision,
                rule: null,
              } as never,
            });
          } catch (error) {
            log("WARN", "compute outward action not recorded", failureKind(error));
          }
        };
        if (!canAsk()) {
          record("refused");
          return "required";
        }
        const decision = await ctx.requestPermission({
          toolUseId: call.toolUseId ?? `compute-${crypto.randomUUID()}`,
          toolName,
          kind: "command",
          input: approvalCard(input, plan, isTainted),
          description: `Run this command on the external compute instance "${plan.instance}". The listed files are uploaded, paid time runs up to the lease, and the job outlives this turn until it is collected, cancelled or its lease ends.`,
        });
        // An edited card is a different request: it is refused, never run as edited.
        const approved = decision.behavior === "allow" && decision.updatedInput === undefined;
        record(approved ? "approved" : "declined");
        return approved ? "approved" : "denied";
      };
      // Only the requested instance and its own credential; an unknown id gets none and core's provider_unknown.
      const ops = await opsFor(
        who,
        instance ? { [input.provider]: instance } : builtinsOnly,
        credentialEnvFor(instance),
        ledgerFor(ctx),
        { sourcePolicy: ctx.policy, approve, recheck },
      );
      if (!ops)
        return refusal("compute_disabled", `Hosted external compute is off: ${coreProblem}.`);
      try {
        if (!run) return redact(await ops.plan(input));
        const result = await ops.run(input, {
          onCreated: (jobId) => {
            const runId = `${COMPUTE_RUN_PREFIX}${jobId}`;
            const row: JobRow = {
              job_id: jobId,
              principal_id: who.principal,
              session_id: who.session,
              turn_id: who.turn,
              tool_use_id: call.toolUseId ?? null,
              instance: input.provider,
              instance_config: JSON.stringify(instance),
              run_id: runId,
              created_at: now(),
              settled_at: null,
              observed: null,
            };
            // Submitted now, so it commits before any later write or read of
            // this job. A lost binding leaves the reservation unresolved
            // while evidence of the job survives.
            const { settled_at: _settled, observed: _observed, ...record } = row;
            writes
              .call("created", record)
              .catch((error) =>
                log("ERROR", `compute job ${jobId} was not recorded`, failureKind(error)),
              );
            startRun(row, {
              "brain.compute.provider": instance?.provider ?? null,
              "brain.compute.lease_seconds":
                input.lease_seconds ?? instance?.lease.maxSeconds ?? null,
              "brain.compute.estimate_usd":
                instance?.hourlyCeilingUsd != null
                  ? (instance.hourlyCeilingUsd *
                      (input.lease_seconds ?? instance.lease.maxSeconds)) /
                    3600
                  : null,
            });
            track(jobId);
            // The turn was cancelled or lost its authority while core admitted
            // the job, after cancelTurn had looked for its rows: cancel it now,
            // before anything is allocated (R7).
            if (stopped()) {
              const store = options.activity?.store;
              if (store)
                activityWrite("event", () =>
                  store.appendEvent(
                    runId,
                    "compute_cancel",
                    { reason: "the turn stopped while the job was being admitted" },
                    now(),
                  ),
                );
              return "cancel";
            }
          },
        });
        if (result.ok) {
          const row = await jobRow(result.job.id);
          if (row) {
            if (options.activity?.store)
              activityWrite("event", () =>
                options.activity!.store.patchSpan(row.run_id, {
                  attrs: { "brain.compute.source_hash": result.job.source.hash },
                }),
              );
            await observe(row, result.job);
          } else result.job.settled = false;
        } else if (late) {
          // Core can only say the turn lost its authority. Name the real cause.
          return refusal("compute_disabled", `Hosted external compute is off: ${late}.`);
        }
        return redact(result);
      } catch {
        log("WARN", `hosted compute ${call.tool} failed`);
        return refusal(
          "provider_unavailable",
          "The compute service failed before the job started; nothing new is running.",
        );
      }
    }
  }

  return {
    forTurn,

    async cancelTurn(turnId, reason) {
      turnConfigs.delete(turnId);
      // Recorded before anything else: a run still being admitted for this
      // turn cancels its own job as soon as the record exists.
      rememberCancelled(turnId);
      const pending = [...(turnCalls.get(turnId) ?? [])];
      await cancelRows(await openRows(" AND turn_id = ?", turnId), reason);
      if (!pending.length) return;
      await Promise.allSettled(pending);
      await cancelRows(await openRows(" AND turn_id = ?", turnId), reason);
    },

    endTurn(turnId) {
      turnConfigs.delete(turnId);
    },

    async abandon(jobId, authorize, acceptLostRecord = false) {
      const row = await jobRow(jobId);
      if (row?.settled_at != null) return "conflict";
      // A job can lose its hosted row and still be named in recovery. An
      // admission still in progress has no failure and stays unknown here.
      const reported =
        computeHostWrites.hasPendingSettlement(db, jobId) &&
        computeHostWrites.hasOpenFailure(db, jobId);
      if (!row && !reported) return "unknown";
      if (core === null) await coreModule();
      if (hostUnusable() || !options.budgets) return "unavailable";
      if (!hasJobFile(jobId)) {
        // Repeated visits must have missed it first: a record can be absent
        // for a moment, and only the owner can call that permanent.
        if (!reported) return "conflict";
        if (row && jobUnusable(admittedInstance(row))) return "unavailable";
        if (!acceptLostRecord) return "record_lost";
        if (!(await authorize("lost_record")) || hasJobFile(jobId)) return "conflict";
        if (!(await writes.call("acceptLoss", jobId, now()))) return "conflict";
        let cleanup = "unknown";
        let settled = false;
        try {
          ({ cleanup } = await settleLost(jobId, await jobRow(jobId)));
          settled = true;
        } catch (error) {
          log("WARN", `hosted compute ${jobId} still owes its settlement`, failureKind(error));
          track(jobId);
        }
        return { jobId, state: "abandoned", cleanup, settled };
      }
      let record;
      try {
        record = hostedRecord(jobId);
      } catch {
        return "record_unusable";
      }
      if (!row) {
        // The admission is lost, so the host cannot call the provider. The
        // decision itself needs no call: core records it on the job, and a
        // sandbox still waits for `brain compute reconcile` to release it.
        if (!chargedFor(jobId, record)) return "record_unusable";
        const local = await opsFor(record.caller, {}, {});
        if (!local?.abandonHosted) return "unavailable";
        const result = await local.abandonHosted({ job: jobId }, () => authorize("uncertain"));
        if (!result.ok) return refused(result.error.code);
        let settled = false;
        try {
          settled = await finishUnbound(jobId);
        } catch (error) {
          log("WARN", `hosted compute ${jobId} still owes its settlement`, failureKind(error));
        }
        if (!settled) track(jobId);
        return { jobId, state: result.job.state, cleanup: result.job.cleanup.state, settled };
      }
      const ops = await opsForJob(row);
      if (!ops?.abandonHosted || jobUnusable(admittedInstance(row))) return "unavailable";
      const result = await ops.abandonHosted({ job: jobId }, () => authorize("uncertain"));
      if (!result.ok) return refused(result.error.code);
      await observe(row, result.job);
      if (row.settled_at === null) track(jobId);
      return {
        jobId,
        state: result.job.state,
        cleanup: result.job.cleanup.state,
        settled: row.settled_at !== null,
      };
    },

    async cancelSession(sessionId) {
      await cancelRows(
        await openRows(" AND session_id = ?", sessionId),
        "the conversation was deleted",
      );
    },

    async recover() {
      // Core loads at boot only when hosted compute can matter: a bound
      // credential or an unsettled hosted job. An unconfigured host imports
      // nothing and stays off until one exists.
      if (Object.keys(options.keys).length > 0 || (await openRows()).length > 0) await coreModule();
      for (const provider of Object.keys(options.keys)) await builtin(provider);
      const disabled = disabledReason();
      // Only an operator who bound a credential expects compute to be on; an
      // unconfigured host stays silent (its readiness still says why).
      if (disabled && Object.keys(options.keys).length > 0)
        log("WARN", `hosted external compute is off: ${disabled}`);
      for (const row of await openRows()) {
        // Reattach: keep the run alive in Activity and visit it once now, so a
        // job that finished while the host was down settles its ledger once.
        if (options.activity?.store)
          activityWrite("heartbeat", () => options.activity!.store.heartbeat(row.run_id, now()));
        track(row.job_id);
      }
      // No new admission is running yet. Use the job driver's bounded
      // passes, backoff and durable diagnostics even without a host row.
      const unbound = db
        .query<{ job_id: string; orphan: number }, []>(
          `SELECT job_id, orphan FROM compute_pending_settlements p
          WHERE NOT EXISTS (SELECT 1 FROM compute_hosted_jobs WHERE job_id = p.job_id)`,
        )
        .all();
      for (const { job_id, orphan } of unbound) track(job_id, !!orphan);
      if (tracked.size) {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        await pass();
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await busy;
      await Promise.allSettled([...inflight]);
      // A provider with its own remote expiry stops on its own; anything else
      // would run unbounded while the host is down, so it is cancelled now.
      const unbounded: JobRow[] = [];
      for (const row of await openRows()) {
        let provider: string | null = null;
        try {
          provider = InstanceSummary.parse(JSON.parse(row.instance_config)).provider;
        } catch {
          /* unknown: cancel */
        }
        if (!provider || (await builtin(provider)).remoteExpiry !== true) unbounded.push(row);
      }
      await cancelRows(unbounded, "the host shut down and this provider has no remote expiry");
      // Every job record submitted before close commits before the writer closes.
      await writes.settled();
      tracked.clear();
      if (timer) clearTimeout(timer);
      timer = undefined;
    },

    status() {
      const reason = disabledReason();
      const providers = providersOfInterest();
      return {
        enabled: reason === null,
        reason,
        core: core === undefined ? "unknown" : core === null ? "missing" : "present",
        stateDir: options.stateDir,
        stateMasked: options.stateMasked,
        bindings: providers.map((provider) => {
          const known = builtins.get(provider);
          const explicit = new Set(options.keys[provider] ?? []);
          return {
            provider,
            package: known?.package ?? "unknown",
            remoteExpiry: known?.remoteExpiry ?? null,
            defaultKeyEnv: known?.defaultKeyEnv ?? null,
            credentials: [...boundNames(provider)].sort().map((name) => ({
              name,
              implicit: !explicit.has(name),
              present: credentialPresent(name),
              leakedToWorkers: leaked(name),
            })),
          };
        }),
        instances: instanceReadiness(),
        openJobs: (
          db
            .query("SELECT COUNT(*) AS n FROM compute_hosted_jobs WHERE settled_at IS NULL")
            .get() as { n: number }
        ).n,
      };
    },

    recoveryStatus() {
      const first = db
        .query<
          {
            job_id: string;
            site: SettlementSite;
            failed_at: number;
            error_class: string | null;
            error_code: string | null;
            total: number;
          },
          []
        >(
          `SELECT j.job_id, f.site, f.failed_at, f.error_class, f.error_code, COUNT(*) OVER () AS total
          FROM compute_pending_settlements j JOIN compute_settlement_failures f
            ON j.job_id = f.job_id AND f.resolved_at IS NULL
          ORDER BY f.failed_at, j.job_id LIMIT 1`,
        )
        .get();
      return {
        unresolvedJobs: first?.total ?? 0,
        firstCause: first
          ? {
              jobId: first.job_id,
              at: first.failed_at,
              site: first.site,
              errorClass: first.error_class ?? "unknown",
              errorCode: first.error_code,
              message: settlementMessage(first.site),
            }
          : null,
      };
    },

    async drive() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      await busy;
      await pass();
    },
  };
}

/**
 * Read a brain's compute summary as data (#3108), as the provider taxonomy is
 * read (#2694, #2699): `brain config check --json` in a credential-free
 * strict worker on an immutable startup view, seeing only the policy's
 * protected paths, so neither code nor configuration a turn could change
 * decides which instances, options and credential names the host uses.
 * Repository code never runs on the host.
 */
export async function readHostedComputeConfig(options: {
  brainPath: string;
  nativeManager: Parameters<
    typeof import("@schlessera/brain-host-runtime/internal").prepareNativeWorkerStartupView
  >[1];
  maskPaths: readonly string[];
  policy: Pick<EffectiveGovernancePolicy, "providers" | "protect" | "release">;
  signal: AbortSignal;
  command?: readonly string[];
}): Promise<ComputeConfigRead> {
  const { prepareNativeWorkerStartupView } =
    await import("@schlessera/brain-host-runtime/internal");
  const { taxonomyProtection } = await import("./provider-types.js");
  const { providerFolderRoots } = await import("./governance-policy.js");
  const { createPrivateIndexDirectory, removePrivateIndexDirectory, runMaskedBrainCli } =
    await import("./private-index.js");
  const { taxonomyArgv } = await import("./client.js");
  const protection = taxonomyProtection(options.brainPath, options.policy, options.command);
  if (!protection.ok)
    return {
      ok: false,
      reason: `the brain's configuration is not protected: ${protection.reason}`,
    };
  const view = await prepareNativeWorkerStartupView(
    options.brainPath,
    options.nativeManager,
    options.signal,
  );
  const scratch = createPrivateIndexDirectory();
  try {
    const run = await runMaskedBrainCli({
      brainPath: options.brainPath,
      startupView: view,
      folders: providerFolderRoots(options.policy),
      index: scratch,
      maskPaths: options.maskPaths,
      signal: options.signal,
      timeoutMs: 30_000,
      command: taxonomyArgv(options.brainPath, options.command),
      label: "brain config check",
      outputBytes: 1024 * 1024,
      visible: protection.visible,
    });
    if (!run.ok) return { ok: false, reason: run.detail };
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout);
    } catch {
      return { ok: false, reason: "brain config check did not print JSON" };
    }
    const compute =
      (parsed as { valid?: unknown; compute?: unknown }).valid === true
        ? (parsed as { compute?: unknown }).compute
        : undefined;
    if (compute === undefined)
      return {
        ok: false,
        reason:
          "this brain's CLI reports no compute summary; upgrade @schlessera/brain in the brain repo",
      };
    const summary = HostedComputeSummary.safeParse(compute);
    return summary.success
      ? { ok: true, config: summary.data }
      : { ok: false, reason: "the brain's compute summary did not parse" };
  } finally {
    removePrivateIndexDirectory(scratch);
    await view.cleanup();
  }
}
