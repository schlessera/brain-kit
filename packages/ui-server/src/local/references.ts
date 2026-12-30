/**
 * Managed sources and worktrees on a local server (#3138). Both need the
 * native manager's pool, and there is no portable allocator: each request is
 * answered with its own refusal before anything is fetched, copied, allocated
 * or looked up. The chosen repository needs neither.
 */
import { CAPABILITY_REASONS, CAPABILITY_REMEDIES } from "@schlessera/brain-ui-sdk/protocol";
import type {
  ReferenceToolCall,
  ReferenceToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";

export function refuseReference(tool: ReferenceToolCall["tool"]): ReferenceToolResult {
  const { message, remedy } =
    CAPABILITY_REASONS[
      tool === "reference_worktree"
        ? "worktree_allocation_unavailable"
        : "reference_pool_unavailable"
    ];
  return {
    ok: false,
    code: "unavailable",
    message: `${message} Nothing was fetched or created. ${CAPABILITY_REMEDIES[remedy!]}`,
  };
}
