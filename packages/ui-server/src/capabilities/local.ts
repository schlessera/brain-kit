/**
 * What a local server reports about its capabilities (#3136): the same live
 * facts as a hosted one where they are facts about this machine, and the
 * named absence of everything that needs the native manager.
 */
import { workerPipesSupported } from "@schlessera/brain-host-runtime/internal";
import type {
  CapabilityId,
  CapabilityReason,
  WorkerHostStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import type { LocalMode } from "../local/mode.js";
import { failedCheckReason, hostedCapabilityProbes } from "./hosted.js";
import type { CapabilityObservation, CapabilityProbe } from "./resolver.js";

const unavailable = (
  source: string,
  reason: CapabilityReason,
  scope = "",
): CapabilityObservation => ({
  availability: "unavailable",
  strength: "none",
  source,
  scope,
  reason,
});

export function localCapabilityProbes(sources: {
  local: LocalMode;
  workerHost: () => WorkerHostStatus | undefined;
}): Record<CapabilityId, CapabilityProbe> {
  const { local } = sources;
  const turns = async (): Promise<CapabilityObservation> => {
    const refusal = local.codeRefusal();
    if (refusal) return unavailable("server", refusal.reason, "each task");
    // Every worker needs these pipes, isolated or not. Asked now, so a repaired folder counts at once (#3140).
    if (!(await workerPipesSupported()))
      return unavailable("temporary folder", "temporary_folder_unsupported", "each task");
    // A trusted turn runs with or without isolation; the protections it then has are their own entries (#3137).
    return {
      availability: "available",
      strength: "application",
      source: "server",
      scope: "tool permissions and policy",
    };
  };
  /** What the host's proxy and relays give a turn, only as far as a sandbox holds the turn to them. */
  const contained = (reason: CapabilityReason, scope: string) => (): CapabilityObservation => {
    if (local.codeRefusal()) return unavailable("server", reason, scope);
    const check = sources.workerHost()?.ordinary,
      base = { source: "worker check", scope };
    if (!check) return { ...base, availability: "unknown", strength: "unknown" };
    const observedAt = Date.parse(check.checkedAt);
    return check.available
      ? { ...base, availability: "available", strength: "application", observedAt }
      : { ...unavailable("worker check", failedCheckReason(check, reason), scope), observedAt };
  };
  const native = (reason: CapabilityReason, scope: string) => () =>
    unavailable("native storage", reason, scope);
  return {
    ...hostedCapabilityProbes({
      workerHost: sources.workerHost,
      nativeReady: () => Promise.reject(new Error("Local mode has no native manager.")),
      referencePool: null,
      worktrees: false,
      unattended: () => false,
    }),
    repository_code: () => {
      const refusal = local.codeRefusal(),
        scope = "the brain's own code";
      return refusal
        ? unavailable("server", refusal.reason, scope)
        : { availability: "available", strength: "none", source: "server", scope };
    },
    agent_turns: turns,
    voice_tasks: turns,
    undo: native("snapshot_unavailable", "each recorded turn"),
    managed_sources: native("reference_pool_unavailable", "managed copies"),
    managed_worktrees: native("worktree_allocation_unavailable", "managed copies"),
    unattended: () => ({
      ...unavailable("server", "disabled_in_local_mode"),
      availability: "disabled",
    }),
    network_control: contained("egress_control_unavailable", "each task's connections"),
    credential_separation: contained(
      "native_credentials",
      "agent accounts the server's relay carries",
    ),
  };
}
