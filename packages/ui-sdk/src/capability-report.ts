/**
 * The capability report on the protected status (#3135): what this server can
 * do for this brain, how strongly each protection holds and how recent the
 * evidence is, as three facts that no client derives from one another
 * (docs/decisions/local-capability-report.md). Clients tolerate unknown ids,
 * reasons and remedies, and read a missing field as unknown.
 */

export type CapabilityId =
  | "browse"
  | "repository_code"
  | "agent_turns"
  | "voice_tasks"
  | "undo"
  | "managed_sources"
  | "managed_worktrees"
  | "unattended"
  | "worker_isolation"
  | "network_control"
  | "credential_separation"
  | "resource_limits"
  | "process_limits"
  | "temporary_storage"
  | "storage_limits"
  | "spending_limits";

export type CapabilityGroup = "can_do" | "protection" | "limit";
export type CapabilityAvailability = "available" | "unavailable" | "disabled" | "unknown";
/** Who enforces a guarantee; `soft` is an estimate and `configured` was never checked. */
export type GuaranteeStrength =
  | "kernel"
  | "application"
  | "soft"
  | "configured"
  | "none"
  | "unknown";
export type EvidenceFreshness = "fresh" | "stale" | "unknown";
/** Which guarantees the server was started to provide. */
export type CapabilityMode = "hosted" | "local_pre_trust" | "local_trusted";
/** The places in the product a capability changes. */
export type CapabilityOperation =
  | "chat"
  | "voice"
  | "files"
  | "search"
  | "undo"
  | "workspace"
  | "schedules";

export type CapabilityReason =
  | "snapshot_unavailable"
  | "reference_pool_unavailable"
  | "worktree_allocation_unavailable"
  | "namespaces_unavailable"
  | "cgroups_unavailable"
  | "rlimits_partial"
  | "temporary_storage_unlimited"
  | "temporary_folder_unsupported"
  | "quota_unavailable"
  | "egress_control_unavailable"
  | "stronger_policy"
  | "protection_unverified"
  | "pre_trust"
  | "identity_changed"
  | "credentials_not_configured"
  | "native_credentials"
  | "disabled_in_local_mode"
  | "turned_off"
  | "mode_unsupported"
  | "estimated"
  | "probe_timeout"
  | "probe_failed";

export type CapabilityRemedy =
  | "use_git_history"
  | "use_selected_repository"
  | "see_isolation_guide"
  | "watch_disk_space"
  | "use_hosted"
  | "restart_with_trust"
  | "move_temporary_folder"
  | "configure_profile"
  | "check_again";

/** What a reason means to the person using the product, and what helps. */
export const CAPABILITY_REASONS: Readonly<
  Record<CapabilityReason, { readonly message: string; readonly remedy?: CapabilityRemedy }>
> = {
  snapshot_unavailable: {
    message: "This filesystem cannot take the checkpoints that Undo needs.",
    remedy: "use_git_history",
  },
  reference_pool_unavailable: {
    message: "Managed sources need native storage.",
    remedy: "use_selected_repository",
  },
  worktree_allocation_unavailable: {
    message: "Managed worktrees need native storage.",
    remedy: "use_selected_repository",
  },
  namespaces_unavailable: {
    message: "This machine does not let the server isolate an agent.",
    remedy: "see_isolation_guide",
  },
  cgroups_unavailable: {
    message: "The server cannot set memory, CPU and process limits for a whole task.",
    remedy: "see_isolation_guide",
  },
  rlimits_partial: {
    message: "Some limits on each process do not apply.",
    remedy: "see_isolation_guide",
  },
  temporary_storage_unlimited: {
    message: "Nothing limits how much temporary space a turn can use.",
    remedy: "watch_disk_space",
  },
  temporary_folder_unsupported: {
    message: "The server's temporary folder is on a filesystem that cannot hold an agent's pipes.",
    remedy: "move_temporary_folder",
  },
  quota_unavailable: {
    message: "Nothing limits how much disk a turn can use.",
    remedy: "watch_disk_space",
  },
  egress_control_unavailable: {
    message: "Agents can reach any address without being recorded.",
    remedy: "see_isolation_guide",
  },
  stronger_policy: {
    message: "This repository's policy asks for a protection this machine does not have.",
    remedy: "use_hosted",
  },
  protection_unverified: {
    message:
      "This repository's protected files could not be checked, so an isolated agent cannot start.",
  },
  pre_trust: {
    message: "The server was not told to trust this repository, so its code does not run.",
    remedy: "restart_with_trust",
  },
  identity_changed: {
    message: "The brain directory was replaced after the server started.",
    remedy: "restart_with_trust",
  },
  credentials_not_configured: {
    message: "No agent account is set up.",
    remedy: "configure_profile",
  },
  native_credentials: {
    message: "An agent can read its account's credentials.",
    remedy: "see_isolation_guide",
  },
  disabled_in_local_mode: { message: "Local mode does not run work without you." },
  turned_off: { message: "Turned off in the server's settings." },
  mode_unsupported: { message: "This action is not available in local mode." },
  estimated: { message: "Spending is estimated from reported usage, so a limit can be passed." },
  probe_timeout: { message: "The check did not finish in time.", remedy: "check_again" },
  probe_failed: { message: "The check could not be completed.", remedy: "check_again" },
};

/** Each remedy as one short instruction. */
export const CAPABILITY_REMEDIES: Readonly<Record<CapabilityRemedy, string>> = {
  use_git_history: "Use the repository's own Git history.",
  use_selected_repository: "Work in the repository you opened.",
  see_isolation_guide: "See the local development guide.",
  watch_disk_space: "Keep enough free disk space.",
  use_hosted: "Run this repository on a hosted server.",
  restart_with_trust: "Restart the server with this repository trusted.",
  move_temporary_folder: "Restart the server with TMPDIR set to a folder on a Linux filesystem.",
  configure_profile: "Set up an agent account in Settings.",
  check_again: "Check again.",
};

export interface CapabilityEntry {
  id: CapabilityId;
  label: string;
  group: CapabilityGroup;
  availability: CapabilityAvailability;
  guarantee: { strength: GuaranteeStrength; scope: string };
  /** `observedAt` is ISO UTC, null when nothing has been observed. */
  evidence: { observedAt: string | null; source: string; freshness: EvidenceFreshness };
  reason?: CapabilityReason;
  remedy?: CapabilityRemedy;
  affects: CapabilityOperation[];
}

/** One effective limit. Usage and capacity stay on the Storage page. */
export interface CapabilityLimit {
  id: string;
  label: string;
  /** Null when no limit applies. */
  value: number | null;
  unit: "bytes" | "count" | "percent";
  strength: GuaranteeStrength;
  observedAt: string | null;
}

export interface CapabilityReport {
  mode: CapabilityMode;
  modeReason: string;
  /** Increases within one server process whenever the reported facts change. */
  generation: number;
  /** Opaque values. A client drops every report whose identity is not its current one. */
  identity: { app: string; brain: string; account: string; authEpoch: string };
  /** `asOf` is set when a listed capability's evidence is no longer fresh. */
  limited: { active: boolean; capabilityIds: CapabilityId[]; asOf: string | null };
  capabilities: CapabilityEntry[];
  limits: CapabilityLimit[];
}

/** The body of a refused operation (HTTP 503). Nothing changed when it is returned. */
export interface CapabilityRefusal {
  error: "capability_unavailable";
  capabilityId: CapabilityId;
  reason: CapabilityReason;
  message: string;
  remedy?: CapabilityRemedy;
}
