/**
 * Turn admission in trusted local mode (#3137,
 * docs/decisions/local-development-mode.md §4–§6). It keeps the hosted
 * admission's writer gate, policy record and frozen command and scope rules.
 * What needs a native checkpoint is absent, and a policy asking for something
 * this machine cannot enforce refuses the turn before any process starts.
 */
import { BUILTIN_GOVERNANCE_POLICY } from "@schlessera/brain-common/internal/governance-policy";
import { protectedPaths } from "@schlessera/brain-common/internal/protected-paths";
import { BRAIN_SCRATCH_DIR } from "@schlessera/brain-common/internal/worker-areas";
import {
  prepareWorkerSandboxAsync,
  resolveHostScratch,
  WORKER_PIPES_REQUIREMENT,
  type WorkerHostProbe,
  type WorkerSandbox,
} from "@schlessera/brain-host-runtime/internal";
import type { CapabilityId } from "@schlessera/brain-ui-sdk/protocol";

import {
  governancePolicyReaderFor,
  type TurnGovernancePolicy,
} from "../brain/governance-policy.js";
import { assertReconciled } from "../brain/governed-manifest.js";
import type { GovernedAdmissionRecords } from "../brain/governed-turn-writes.js";
import {
  createIndexRefresh,
  turnCommandPolicy,
  type GovernedTurnHold,
  type GovernedTurns,
} from "../brain/governed-turn.js";
import type { HostExecution } from "../brain/host-execution.js";
import { CapabilityUnavailableError, type RequireCapability } from "../capabilities/resolver.js";
import { subprocessEnv } from "../config/env.js";
import type { LocalMode } from "./mode.js";

type Origin = "interactive" | "voice";

/**
 * The first rule a local turn cannot enforce, named by its place in the
 * policy; undefined when there is none. Without a sandbox more rules count.
 */
export function unenforceableRule(
  policy: TurnGovernancePolicy,
  origin: Origin,
  sandboxed: boolean,
): string | undefined {
  // A file that does not parse may hold any of the rules below.
  if (policy.errors.length) return "a policy file that cannot be read";
  const rules = policy.policy,
    builtin = BUILTIN_GOVERNANCE_POLICY;
  if (rules.profiles[origin] === "strict") return `profiles.${origin}: strict`;
  if (rules.providers.length) return "providers";
  for (const name of ["max_files_changed", "max_bytes_written"] as const)
    if (rules.scope[name] < builtin.scope[name]) return `scope.${name}`;
  if (sandboxed) return undefined;
  if (rules.protect.length) return "protect";
  if (rules.egress.mode === "allowlist") return "egress.mode: allowlist";
  if (rules.egress.deny.length) return "egress.deny";
  if ((rules.egress as { max_bytes_per_turn?: number }).max_bytes_per_turn !== undefined)
    return "egress.max_bytes_per_turn";
  if (rules.taint.egress.allow.length) return "taint.egress.allow";
  if (rules.taint.classifier !== "off") return "taint.classifier";
  return undefined;
}

export function createLocalTurns(options: {
  local: LocalMode;
  brainPath: string;
  execution: HostExecution;
  /** The server's configured worker profile: `strict` cannot be met here. */
  profile: "governed" | "strict";
  maskPaths: readonly string[];
  /** Runs and records the live worker-host check. It answers, and never throws. */
  checkWorkerHost: () => Promise<WorkerHostProbe>;
  /** The resolver's own answer (#3135), asked after the live checks, never instead of them. */
  requireCapability: RequireCapability;
  admitRecords: (batch: GovernedAdmissionRecords) => Promise<unknown>;
  index: Parameters<typeof createIndexRefresh>[0]["index"];
  report: (message: string) => void;
  indexReceipt?: Parameters<typeof createIndexRefresh>[0]["indexReceipt"];
  indexCancellation?: readonly AbortSignal[];
}): GovernedTurns {
  const { local, execution } = options;
  const policyReader = governancePolicyReaderFor(options.brainPath);
  const indexRefresh = createIndexRefresh(options);

  /** Trusted Git on the host, asked only whether `.brain/scratch/` stays out of a commit. */
  const scratchGit = (signal: AbortSignal) => async (args: readonly string[]) => {
    try {
      const { exitCode } = await execution.boundary.run({
        argv: ["git", ...args],
        env: subprocessEnv("brainCli"),
        credentials: false,
        gate: "none",
        purpose: "scratch check",
        timeoutMs: 10_000,
        signal,
      });
      return exitCode;
    } catch {
      signal.throwIfAborted();
      // As a Git that could not start: scratch stays read-only for this turn.
      return 127;
    }
  };

  /** What the machine can give a turn: the ordinary sandbox, or a worker without isolation. */
  async function resolveSandbox(
    isolated: boolean,
    protect: readonly string[],
    signal: AbortSignal,
  ): Promise<WorkerSandbox> {
    if (isolated)
      return {
        ...(await prepareWorkerSandboxAsync(options.brainPath, {
          profile: "governed",
          protectedPaths: protect,
          sharedPackages: true,
          maskPaths: options.maskPaths,
          maintenance: execution.boundary.maintenance,
          scratchGit: scratchGit(signal),
        })),
      };
    const brain = execution.boundary.brainPath;
    const scratch = await resolveHostScratch(brain, scratchGit(signal));
    return {
      brain,
      restricted: false,
      profile: "governed",
      unconfined: true,
      codeChanges: true,
      areas: [{ name: "scratch", rel: BRAIN_SCRATCH_DIR, mount: scratch.mount }],
      scratchAliasesRemoved: scratch.removed,
      home: { mode: "xdg" },
    };
  }

  return {
    refresh: indexRefresh.refresh,
    close: indexRefresh.close,
    checksWorkerHost: true,
    facts(origin = "interactive") {
      const policy = policyReader.load();
      return {
        policyProfile: options.profile === "strict" ? "strict" : policy.policy.profiles[origin],
        policy,
      };
    },
    // Provider folder rules refuse every local turn, so none ever shows one to a recipient.
    bindSession: async () => {},
    exposures: async () => [],
    unprovenHistory: async () => policyReader.load().policy.providers.length > 0,
    async begin(turnId, signal, origin = "interactive", preference): Promise<GovernedTurnHold> {
      const capability: CapabilityId = origin === "voice" ? "voice_tasks" : "agent_turns";
      local.requireCode(capability);
      const gate = execution.gate(),
        manifests = execution.manifests();
      if (!gate || !manifests)
        throw new Error("Local turns require the writer gate and durable manifests");
      const hold = await gate.acquire("shared", `turn:${turnId}`, { signal, turn: true });
      try {
        const policy = policyReader.load();
        const enforceable = (sandboxed: boolean) => {
          const rule =
            options.profile === "strict" || (origin === "interactive" && preference === "strict")
              ? "the strict profile chosen for this session or server"
              : unenforceableRule(policy, origin, sandboxed);
          if (rule)
            throw new CapabilityUnavailableError(capability, "stronger_policy", `It sets ${rule}.`);
        };
        enforceable(true);
        const probe = await options.checkWorkerHost();
        signal.throwIfAborted();
        // Not a missing isolation: without its pipes no worker starts at all (#3140).
        if (!probe.ok && probe.requirement === WORKER_PIPES_REQUIREMENT)
          throw new CapabilityUnavailableError(capability, "temporary_folder_unsupported");
        if (!probe.ok) enforceable(false);
        // The probe and the gate can wait. What was trusted must still be what is there.
        local.requireCode(capability);
        await options.requireCapability(capability, signal);
        for (const warning of policy.warnings)
          options.report(`Governance policy warning: ${warning}`);
        const resolved = await resolveSandbox(probe.ok, protectedPaths(policy.policy), signal);
        // A hosted turn falls back to an immutable view, which needs a native checkpoint.
        // An unprotected or unisolated turn is no fallback: an earlier turn could cause it.
        if (resolved.profile !== "governed")
          throw new CapabilityUnavailableError(
            capability,
            "protection_unverified",
            resolved.fallbackReason?.replace(
              /^protected paths could not be verified: Error: /u,
              "",
            ),
          );
        signal.throwIfAborted();
        const protectedNames = resolved.protection?.paths.map((path) => path.rel);
        const manifest = protectedNames && manifests.prepare?.(turnId, protectedNames);
        await options.admitRecords({
          policy: {
            turnId,
            origin,
            profile: "governed",
            hash: policy.hash,
            source: policy.source,
            policy: JSON.stringify(policy.policy),
            errors: JSON.stringify(policy.errors),
            at: Date.now(),
          },
          ...(manifest ? { manifest } : {}),
        });
        if (protectedNames && !manifest) await manifests.begin(turnId, protectedNames);
        let ended = false;
        return {
          sandbox: {
            ...resolved,
            commandPolicy: turnCommandPolicy(policy),
            scopePolicy: policy.policy.scope,
          },
          policy,
          managedStorage: false,
          async end() {
            if (ended) return null;
            ended = true;
            try {
              const result = protectedNames ? await manifests.end(turnId) : null;
              if (result) assertReconciled([result]);
              return result;
            } finally {
              await hold.release();
            }
          },
        };
      } catch (error) {
        await hold.release();
        throw error;
      }
    },
  };
}
