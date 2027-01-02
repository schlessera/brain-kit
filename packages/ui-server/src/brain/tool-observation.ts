/**
 * What a completed call's proven execution path lets the journal skip (#2834).
 * The classification and its completeness argument are in
 * docs/decisions/governed-writable-workers.md ("Per-result observation schedule").
 */
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";

export type ToolExecutionPath = Parameters<NonNullable<StartTurnRequest["toolExecution"]>>[1];

/**
 * - `read`: proven to change nothing in the brain root and to leave nothing
 *   running; its result needs no observation of its own.
 * - `write`: may have changed the brain root, but only before its result; it
 *   is observed after it.
 * - `unproven`: anything else. It is observed after its result, and its turn
 *   may still be writing in the background until it ends.
 */
type ToolObservation = "read" | "write" | "unproven";

/**
 * Host bridge handlers that read only host-private state (the UI database,
 * Activity, a Git object) or ask the client, and write nothing in the brain
 * root. None of them reads the index, so no index barrier flushes before them.
 *
 * The six Gmail tools (#6042), writes included, change only Google and
 * host-private state outside the brain root, all in the host's handler; what
 * outlasts a result there is a host-state retry. The per-tool argument is in
 * docs/decisions/gmail-tool-observation.md. Claude's `mcp__brain-ui__` names
 * for them are not listed: Claude reports no evidence (#2875).
 */
const HOST_READS: ReadonlySet<string> = new Set([
  "brain_read_base",
  "query_activity",
  "inbox_list",
  "inbox_get",
  "show_block",
  "ask_user",
  "ask_user_list",
  "ask_user_rank",
  "ask_user_form",
  "get_current_location",
  // The secret capture card (#5703) asks the client and writes only the host secret store, outside the brain root.
  "request_secret",
  // Reads the host's schedule ledger (#916), outside the brain root.
  "list_scheduled_tasks",
  "brain_google_gmail_search",
  "brain_google_gmail_read",
  "brain_google_gmail_modify",
  "brain_google_gmail_trash",
  "brain_google_gmail_draft",
  "brain_google_gmail_send",
]);

/**
 * Host bridge handlers that write, all before their result returns: the
 * application route (strict `write_file` and `edit_file` too), inbox, mask,
 * markup (#3975), policy and reference tools. Evidence for any other name, whatever the
 * backend reports, proves nothing about what the call ran.
 */
const HOST_WRITES: ReadonlySet<string> = new Set([
  "brain_add",
  "brain_update",
  "brain_archive",
  "apply_staged_changes",
  "write_file",
  "edit_file",
  "inbox_add",
  "resolve_action",
  "complete_share",
  "request_image_mask",
  "request_image_markup",
  "propose_policy_change",
  "reference_source",
  "reference_worktree",
  // The definition file is published or retired before the result (#916).
  "schedule_task",
  "cancel_scheduled_task",
]);

export function toolObservation(
  name: string | null,
  path: ToolExecutionPath | undefined,
): ToolObservation {
  if (name === null || path === undefined) return "unproven";
  if (path === "host_bridge")
    return HOST_READS.has(name) ? "read" : HOST_WRITES.has(name) ? "write" : "unproven";
  if (path === "worker_read") return name === "read_file" ? "read" : "unproven";
  return name === "write_file" || name === "edit_file" ? "write" : "unproven";
}
