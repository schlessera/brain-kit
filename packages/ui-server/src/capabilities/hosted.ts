/**
 * What a hosted server reports about its capabilities (#3135). Every fact is
 * one the host already establishes: the recorded worker-host checks, the
 * native manager's own answers and this process's configuration. Each turn and
 * native operation keeps its own live check and asks for its capability after
 * it, so an answer here can only refuse more.
 */
import { WORKER_PIPES_REQUIREMENT } from "@schlessera/brain-host-runtime/internal";
import type {
  CapabilityId,
  CapabilityReason,
  CapabilityLimit,
  WorkerHostStatus,
  WorkerLimitName,
  WorkerLimitsStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import type { NativePoolStatus } from "@schlessera/brain-host-runtime/internal";
import type { CapabilityObservation, CapabilityProbe } from "./resolver.js";

/** What the recorded worker-host status decides, so each new record renews it. */
export const WORKER_EVIDENCE: readonly CapabilityId[] = [
  "repository_code",
  "agent_turns",
  "voice_tasks",
  "worker_isolation",
  "network_control",
  "credential_separation",
  "resource_limits",
  "process_limits",
  "temporary_storage",
];

const LIMIT_LABELS: Record<WorkerLimitName, { label: string; unit: CapabilityLimit["unit"] }> = {
  memory: { label: "Memory for a task", unit: "bytes" },
  pids: { label: "Processes for a task", unit: "count" },
  cpu: { label: "CPU for a task", unit: "percent" },
  processes: { label: "Processes and threads", unit: "count" },
  data: { label: "Memory per process", unit: "bytes" },
  file_size: { label: "Size of one file", unit: "bytes" },
  open_files: { label: "Open files per process", unit: "count" },
};

const server = (observation: Omit<CapabilityObservation, "source">): CapabilityObservation => ({
  source: "server",
  ...observation,
});

/** Limits of one kind, each with its own strength. */
export function workerLimitObservation(
  status: WorkerLimitsStatus,
  source: "cgroup" | "rlimit",
): CapabilityObservation {
  const enforced = status.enforced.filter((limit) => limit.source === source),
    absent = status.absent.filter((limit) => limit.source === source),
    off = absent.filter((limit) => limit.reason.startsWith("turned off")),
    whole = source === "cgroup";
  const limits = [
    ...enforced.map(({ limit, value }) => ({
      id: limit,
      ...LIMIT_LABELS[limit],
      value,
      strength: "kernel" as const,
    })),
    ...absent.map(({ limit }) => ({
      id: limit,
      ...LIMIT_LABELS[limit],
      value: null,
      strength: "none" as const,
    })),
  ];
  const base = { source: "worker limits", scope: whole ? "each task" : "each process", limits };
  if (!absent.length && enforced.length)
    return { ...base, availability: "available", strength: "kernel" };
  if (absent.length && off.length === absent.length && !enforced.length)
    return { ...base, availability: "disabled", strength: "none", reason: "turned_off" };
  const reason = whole ? ("cgroups_unavailable" as const) : ("rlimits_partial" as const);
  // A partly enforced set says so in its scope; each limit states its own strength.
  return enforced.length
    ? {
        ...base,
        availability: "available",
        strength: "kernel",
        scope: "only the limits listed as set",
        reason,
      }
    : { ...base, availability: "unavailable", strength: "none", reason };
}

/**
 * Why a failed worker check leaves something out. A temporary folder that
 * cannot hold a worker's pipes says nothing about what else the machine has.
 */
export const failedCheckReason = (
  check: Extract<WorkerHostStatus["ordinary"], { available: false }>,
  otherwise: CapabilityReason,
): CapabilityReason =>
  check.requirement === WORKER_PIPES_REQUIREMENT ? "temporary_folder_unsupported" : otherwise;

/** Whether the latest worker-host check passed, with that check's own time. */
function isolationObservation(check: WorkerHostStatus["ordinary"]): CapabilityObservation {
  const base = { source: "worker check", scope: "each task" };
  if (!check) return { ...base, availability: "unknown", strength: "unknown" };
  const observedAt = Date.parse(check.checkedAt);
  return check.available
    ? { ...base, availability: "available", strength: "kernel", observedAt }
    : {
        ...base,
        availability: "unavailable",
        strength: "none",
        reason: failedCheckReason(check, "namespaces_unavailable"),
        observedAt,
      };
}

type ReferencePoolFacts = Pick<NativePoolStatus, "qualified" | "refusal" | "accounting">;

/**
 * What the pool's status establishes. A full pool still works: its copies stay
 * readable, its quotas hold, and a request for a new copy makes room by
 * eviction (`createReferenceSources`), which the pool itself admits or
 * refuses. A pool that changed while it was read establishes nothing, in
 * either direction, because that answer can hide any other.
 */
function poolWorks({ qualified, refusal, accounting }: ReferencePoolFacts) {
  if (refusal?.code === "changing") throw new Error("The managed storage was changing.");
  return {
    works: qualified || refusal?.code === "capacity",
    // Only a measured pool has shown that its quotas hold.
    measured: qualified || accounting !== null,
  };
}

interface HostedCapabilitySources {
  workerHost: () => WorkerHostStatus | undefined;
  /** Resolves when the native manager answers for this brain. */
  nativeReady: (signal: AbortSignal) => Promise<unknown>;
  /** Null when this host has no reference pool configured. */
  referencePool: ((signal: AbortSignal) => Promise<ReferencePoolFacts>) | null;
  worktrees: boolean;
  /** Read at each probe: the dispatcher is wired after this is. */
  unattended: () => boolean;
}

export function hostedCapabilityProbes(
  sources: HostedCapabilitySources,
): Record<CapabilityId, CapabilityProbe> {
  const ordinary = () => sources.workerHost()?.ordinary;
  const turns = (): CapabilityObservation => {
    const { strength: _strength, ...isolation } = isolationObservation(ordinary());
    return { ...isolation, strength: "application", scope: "tool permissions and policy" };
  };
  const pool = async (
    signal: AbortSignal,
    enabled: boolean,
    reason: "reference_pool_unavailable" | "worktree_allocation_unavailable",
  ): Promise<CapabilityObservation> => {
    const base = { source: "native storage", scope: "managed copies" };
    if (!sources.referencePool || !enabled)
      return { ...base, availability: "disabled", strength: "none", reason: "turned_off" };
    const { works, measured } = poolWorks(await sources.referencePool(signal));
    return works
      ? { ...base, availability: "available", strength: measured ? "kernel" : "unknown" }
      : { ...base, availability: "unavailable", strength: "none", reason };
  };
  const relayed =
    (scope: string, reason: "egress_control_unavailable" | "native_credentials") =>
    (): CapabilityObservation => {
      const egress = sources.workerHost()?.governed?.egress,
        base = { source: "worker check", scope };
      if (!egress) return { ...base, availability: "unknown", strength: "unknown" };
      return egress.active
        ? { ...base, availability: "available", strength: "application" }
        : { ...base, availability: "unavailable", strength: "none", reason };
    };
  const limits = (source: "cgroup" | "rlimit") => (): CapabilityObservation => {
    const status = sources.workerHost()?.limits;
    return status
      ? workerLimitObservation(status, source)
      : {
          source: "worker limits",
          scope: "",
          availability: "unknown",
          strength: "unknown",
        };
  };
  return {
    browse: () =>
      server({ availability: "available", strength: "application", scope: "this brain folder" }),
    repository_code: () => {
      const governed = sources.workerHost()?.governed;
      return server({
        availability: governed ? "available" : "unknown",
        strength: governed?.hostExecution === "worker" ? "kernel" : "none",
        scope: "the brain's own code",
      });
    },
    agent_turns: turns,
    voice_tasks: turns,
    undo: async (signal) => {
      await sources.nativeReady(signal);
      return {
        source: "native storage",
        availability: "available",
        strength: "application",
        scope: "each recorded turn",
      };
    },
    managed_sources: (signal) => pool(signal, true, "reference_pool_unavailable"),
    managed_worktrees: (signal) =>
      pool(signal, sources.worktrees, "worktree_allocation_unavailable"),
    unattended: () =>
      sources.unattended()
        ? server({ availability: "available", strength: "application", scope: "each task" })
        : server({
            availability: "disabled",
            strength: "none",
            scope: "",
            reason: "turned_off",
          }),
    worker_isolation: () => isolationObservation(ordinary()),
    network_control: relayed("each task's connections", "egress_control_unavailable"),
    credential_separation: relayed("agent accounts", "native_credentials"),
    resource_limits: limits("cgroup"),
    process_limits: limits("rlimit"),
    temporary_storage: () => {
      const check = ordinary();
      return {
        ...isolationObservation(check),
        ...(check?.available === false
          ? { reason: failedCheckReason(check, "temporary_storage_unlimited") }
          : {}),
      };
    },
    storage_limits: async (signal) => {
      const base = { source: "native storage", scope: "managed copies" };
      if (!sources.referencePool)
        return {
          ...base,
          availability: "unavailable",
          strength: "none",
          reason: "quota_unavailable",
        };
      const { works, measured } = poolWorks(await sources.referencePool(signal));
      if (works && !measured) return { ...base, availability: "unknown", strength: "unknown" };
      return works
        ? { ...base, availability: "available", strength: "kernel" }
        : {
            ...base,
            availability: "unavailable",
            strength: "none",
            reason: "quota_unavailable",
          };
    },
    spending_limits: () =>
      server({
        availability: "available",
        strength: "soft",
        scope: "each turn, chat and day",
        reason: "estimated",
      }),
  };
}
