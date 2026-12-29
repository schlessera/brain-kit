import type { ToolCallView } from "@schlessera/brain-ui-sdk/client";

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** File a tool writes to — used for the "N files touched" group summary. */
export function getTouchedFile(tool: Pick<ToolCallView, "name" | "input">): string | null {
  if (tool.name === "Edit" || tool.name === "Write") {
    return str(tool.input?.file_path);
  }
  if (tool.name === "NotebookEdit") {
    return str(tool.input?.notebook_path);
  }
  if (
    tool.name === "edit" ||
    tool.name === "write" ||
    tool.name === "edit_file" ||
    tool.name === "write_file"
  ) {
    return str(tool.input?.path) ?? str(tool.input?.file_path);
  }
  return null;
}
