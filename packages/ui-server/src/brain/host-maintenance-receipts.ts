/** Host maintenance can finish before the backend creates its root span. */
import type { NativeStageDeletionNotice } from "@schlessera/brain-host-runtime/internal";
import type { AwaitableActivityStore } from "../activity/store.js";
import type { SettingsWrites } from "../db/settings-writes.js";
import type { StartupReleaseResult } from "./native-startup-releases.js";
import type { IndexUpdateReceipt } from "./index-update-receipt.js";

const RECEIPT_NAMES = {
  index_update: "Index update",
  startup_checkpoint_release: "Startup checkpoint release",
  native_stage_deletion: "Native stage deletion",
} as const;

export async function recordMaintenanceReceipt(
  store: AwaitableActivityStore,
  turnId: string,
  eventType: keyof typeof RECEIPT_NAMES,
  result: IndexUpdateReceipt | StartupReleaseResult | NativeStageDeletionReceipt,
  knownSessionId?: string,
): Promise<void> {
  const at = "at" in result ? result.at : Date.now();
  const identity =
    "generation" in result ? result.generation : `${result.checkpointId}:${result.attempt}`;
  const spanId = `${turnId}:${eventType}:${identity}`;
  const sessionId =
    knownSessionId ??
    store.getSpan(`${turnId}:turn`)?.sessionId ??
    store.lifecycle(turnId)?.sessionId ??
    undefined;
  await store.startSpan({
    sessionId,
    spanId,
    parentSpanId: `${turnId}:turn`,
    runId: turnId,
    name: RECEIPT_NAMES[eventType],
    kind: "tool",
    origin: "session",
    attrs: { hostMaintenanceReceipt: true },
    startedAt: at - result.durationMs,
  });
  const recorded = await store.appendEvent(spanId, eventType, result, at);
  if (recorded === null) throw new Error("Maintenance receipt span was not recorded");
  await store.endSpan(spanId, {
    endedAt: at,
    outcome: ["complete", "released", "deleted"].includes(result.outcome)
      ? "success"
      : result.outcome === "cancelled"
        ? "cancelled"
        : "error",
  });
}
export function startupReleaseFailure(result: StartupReleaseResult) {
  return {
    kind: "checkpoint_release_retry",
    scope: "startup_checkpoint",
    ...result,
    at: result.at,
    errorClass: result.errorClass ?? "UnknownError",
    retrying: true,
  };
}

/**
 * A native stage's retained deletion, as its maintenance receipt (#5612 item
 * 90): a failed attempt (`retry`) or the one that deleted the stage after it
 * (`deleted`), by the stage's id, its checkpoint's, the failure's class and
 * code only, and what the stage keeps. Never the failure's message or a path.
 */
interface NativeStageDeletionReceipt {
  stage: string;
  checkpointId: string;
  attempt: number;
  outcome: "retry" | "deleted";
  at: number;
  durationMs: number;
  errorClass?: string;
  errorCode?: string;
  keeps: string[];
  outputStagingBytes: number;
}
/** The Activity run of a stage's receipts: a stage belongs to no turn (#5612 item 90). */
const nativeStageRun = (stage: string) => `native-stage:${stage}`;
const stageCause = (notice: NativeStageDeletionNotice) => {
  const errorClass = notice.errorClass ?? "unknown";
  return notice.errorCode ? `${errorClass} ${notice.errorCode}` : errorClass;
};
function nativeStageDeletionReceipt(notice: NativeStageDeletionNotice): NativeStageDeletionReceipt {
  return {
    stage: notice.stage,
    checkpointId: notice.checkpointId,
    attempt: notice.attempt,
    outcome: notice.state === "resolved" ? "deleted" : "retry",
    at: notice.at,
    durationMs: notice.durationMs,
    ...(notice.state === "retrying" ? { errorClass: notice.errorClass ?? "unknown" } : {}),
    ...(notice.errorCode ? { errorCode: notice.errorCode } : {}),
    keeps: [...notice.keeps],
    outputStagingBytes: notice.outputStagingBytes,
  };
}
/** A native stage's failed deletion, as `journal.cleanup.lastFailure` (#5612 item 90). */
function nativeStageDeletionFailure(notice: NativeStageDeletionNotice) {
  return {
    kind: "native_stage_deletion_retry",
    scope: "native_stage",
    // Every stage is prepared on one checkpoint, so this is never null.
    checkpointId: notice.checkpointId,
    at: notice.at,
    errorClass: notice.errorClass ?? "unknown",
    cause: stageCause(notice),
    retrying: true,
    stage: notice.stage,
    ...(notice.errorCode ? { errorCode: notice.errorCode } : {}),
    keeps: [...notice.keeps],
    outputStagingBytes: notice.outputStagingBytes,
  };
}
/**
 * Records a native stage's retained deletion where its owner reads it, as a
 * startup checkpoint release is (#5612 item 90): every notice is a
 * `native_stage_deletion` receipt in the stage's own Activity run, and a
 * failure also becomes `journal.cleanup.lastFailure`, which a recovery never
 * clears. Rejects if either write failed, so the host logs it and writes that
 * cause again at its next failure.
 */
export async function recordNativeStageDeletion(
  store: AwaitableActivityStore,
  settings: Pick<SettingsWrites, "setSetting">,
  notice: NativeStageDeletionNotice,
): Promise<void> {
  const writes = [
    recordMaintenanceReceipt(
      store,
      nativeStageRun(notice.stage),
      "native_stage_deletion",
      nativeStageDeletionReceipt(notice),
    ),
  ];
  if (notice.state === "retrying")
    writes.push(
      Promise.resolve().then(() =>
        settings.setSetting("journal.cleanup.lastFailure", nativeStageDeletionFailure(notice)),
      ),
    );
  const refused = (await Promise.allSettled(writes)).find((write) => write.status === "rejected");
  if (refused) throw refused.reason;
}
