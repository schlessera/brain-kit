import type { CapabilityId } from "@schlessera/brain-ui-sdk/protocol";
import {
  REFERENCE_SOURCE_TOOL_NAME,
  REFERENCE_WORKTREE_TOOL_NAME,
  type RendererPack,
  type ToolCallView,
} from "@schlessera/brain-ui-sdk/client";

import { CapabilityNotice } from "../../capability/capability-notice.js";
import { spelledToolNames } from "./bind.js";
import { GENERIC_RENDERER } from "./generic.js";

const Generic = GENERIC_RENDERER.Output!;

/** The generic view, and under a refused call why this server has no such workspace (#3139). */
function workspaceOutput(id: CapabilityId, text: string) {
  return function WorkspaceOutput({ tool }: { tool: ToolCallView }) {
    return (
      <>
        <Generic tool={tool} />
        {tool.isError && <CapabilityNotice id={id} text={text} place={tool.id} className="mt-2" />}
      </>
    );
  };
}

const workspace = (name: string, id: CapabilityId, text: string) => {
  const renderer = { ...GENERIC_RENDERER, Output: workspaceOutput(id, text) };
  return spelledToolNames(name).map((match) => ({ ...renderer, match }));
};

export const referenceToolPack: RendererPack = {
  renderers: [
    ...workspace(
      REFERENCE_SOURCE_TOOL_NAME,
      "managed_sources",
      "Managed sources aren't available here.",
    ),
    ...workspace(
      REFERENCE_WORKTREE_TOOL_NAME,
      "managed_worktrees",
      "Managed worktrees aren't available here.",
    ),
  ],
};
