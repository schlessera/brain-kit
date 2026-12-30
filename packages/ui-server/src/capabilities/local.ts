/**
 * What a local server reports about its capabilities (#3136): the same live
 * facts as a hosted one where they are facts about this machine, and the
 * named absence of everything that needs the native manager.
 */
import type {
  CapabilityId,
  CapabilityReason,
  WorkerHostStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import type { LocalMode } from "../local/mode.js";
import { hostedCapabilityProbes } from "./hosted.js";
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
  const turns = () => {
    const refusal = local.codeRefusal();
    // No turn runs in local mode yet: the reason is the mode, not a missing setting.
    return unavailable("server", refusal?.reason ?? "mode_unsupported", "each task");
  };
  const native = (reason: CapabilityReason, scope: string) => () =>
    unavailable("native storage", reason, scope);
  return {
    ...hostedCapabilityProbes({
      workerHost: sources.workerHost,
      nativeReady: () => Promise.reject(new Error("Local mode has no native manager.")),
      referencePool: null,
      worktrees: false,
      unattended: false,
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
    network_control: () =>
      unavailable("server", "egress_control_unavailable", "each task's connections"),
    credential_separation: () => unavailable("server", "native_credentials", "agent accounts"),
  };
}
