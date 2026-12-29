import { BRIDGE_MCP_PREFIX } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  bridgeToolAvailabilityRefusal,
  bridgeToolOutsideCapabilities,
  type BackendBridge,
  type DeploymentCapability,
  type StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";

/**
 * Claude's native file writers (#6064): every list of them reads this one, so
 * none can miss a name `MUTATING_TOOLS` (`./tool-policy.ts`) locks as a native
 * write. The pinned runtime offers no `MultiEdit`; a runtime that offers it
 * again meets every refusal and observation the others do.
 */
export const NATIVE_WRITE_TOOLS: readonly string[] = Object.freeze([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

/**
 * Under Claude these names are always the host's application tools; its native
 * writers have names of their own. Pi's `write_file` and `edit_file` can also
 * be native writes, so the shared table leaves the application tools out
 * (docs/decisions/bridge-tool-availability.md).
 */
const APPLICATION_HANDLERS: Readonly<Record<string, keyof BackendBridge>> = {
  brain_add: "applyBrain",
  brain_update: "applyBrain",
  brain_archive: "applyBrain",
  write_file: "applyBrain",
  edit_file: "applyBrain",
  apply_staged_changes: "applyBrain",
};

/** A bridge tool's canonical name; any other name is unchanged. */
const bareName = (toolName: string): string =>
  toolName.startsWith(BRIDGE_MCP_PREFIX) ? toolName.slice(BRIDGE_MCP_PREFIX.length) : toolName;

/** Whether a tool belongs to a per-deployment capability the session did not retain (#6503). */
export function outsideSessionCapabilities(
  toolName: string,
  capabilities: readonly DeploymentCapability[] | undefined,
): boolean {
  return bridgeToolOutsideCapabilities(bareName(toolName), capabilities);
}

/**
 * Registration is stable within a session; these live facts are authority
 * only at call time. `capabilities` is the session's retained per-deployment
 * set (#6503): a tool of any other capability is not in its roster, so no
 * path may run it.
 */
export function toolAvailabilityRefusal(
  req: StartTurnRequest,
  toolName: string,
  capabilities?: readonly DeploymentCapability[],
): string | undefined {
  if (req.autonomous) return undefined;
  const name = bareName(toolName);
  if (
    NATIVE_WRITE_TOOLS.includes(name) &&
    (req.posture === "voice" || req.workerSandbox?.profile !== "governed")
  )
    return "Native writes require a governed typed turn.";
  return bridgeToolAvailabilityRefusal(
    {
      noGrantSurface: req.noGrantSurface,
      posture: req.posture,
      bridge: req.bridge,
      capabilities,
    },
    name,
    { calledAs: toolName, handlers: APPLICATION_HANDLERS },
  );
}
