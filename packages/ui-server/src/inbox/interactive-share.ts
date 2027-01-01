/** Hosted share orchestration; its complete transactions run on the write worker. */
import type { Database } from "bun:sqlite";
import {
  BRAIN_LOCK_KEY,
  type BrainApplicationInput,
  type BrainApplicationResult,
  type BrainApplicationPolicy,
} from "@schlessera/brain-ui-sdk/server";
import {
  COMPLETE_SHARE_INPUT_SCHEMA,
  type CompleteShareInput,
  type CompleteShareResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { procedureCaller } from "../db/write-worker.js";
import { inboxWriter } from "./write-runtime.js";
import * as writes from "./interactive-share-writes.js";
import { nullable, rowShape, text } from "@schlessera/brain-common/internal/sqlite-rows";

const filingResultRow = rowShape("filing receipt", { result_json: nullable(text) });

export function createInteractiveShares(db: Database, root: string) {
  const call = procedureCaller(db, writes, { root }, inboxWriter(db));
  const pendingRuns = new Map<string, number>();
  const pendingSessions = new Map<string, number>();
  const trackRun = <T>(runId: string, promise: Promise<T>): Promise<T> => {
    pendingRuns.set(runId, (pendingRuns.get(runId) ?? 0) + 1);
    return promise.finally(() => {
      const next = (pendingRuns.get(runId) ?? 1) - 1;
      if (next <= 0) pendingRuns.delete(runId);
      else pendingRuns.set(runId, next);
    });
  };
  const trackSession = <T>(sessionId: string | undefined, promise: Promise<T>): Promise<T> => {
    if (!sessionId) return promise;
    pendingSessions.set(sessionId, (pendingSessions.get(sessionId) ?? 0) + 1);
    return promise.finally(() => {
      const next = (pendingSessions.get(sessionId) ?? 1) - 1;
      if (next <= 0) pendingSessions.delete(sessionId);
      else pendingSessions.set(sessionId, next);
    });
  };
  const hasShareRowForRun = (runId: string) =>
    pendingRuns.has(runId) ||
    db.query("SELECT 1 FROM inbox_interactive_shares WHERE run_id = ?").get(runId) !== null;
  const hasShareRowForSession = (sessionId: string) =>
    pendingSessions.has(sessionId) ||
    db.query("SELECT 1 FROM inbox_interactive_shares WHERE session_id = ?").get(sessionId) !== null;
  const authorize = (current: () => boolean) => {
    if (!current()) throw new Error("Share principal or turn is no longer authorized");
  };
  return {
    start(
      principalId: string,
      runId: string,
      sessionId: string | undefined,
      stagingId: string | undefined,
      current: () => boolean,
    ) {
      authorize(current);
      return trackRun(
        runId,
        trackSession(sessionId, call("start", principalId, runId, sessionId, stagingId)),
      );
    },
    resolveSession(
      principalId: string,
      stagingId: string,
      requested: string | undefined,
      current: () => boolean,
    ) {
      authorize(current);
      return call("resolveSession", principalId, stagingId, requested);
    },
    async bind(runId: string, sessionId: string) {
      if (!hasShareRowForRun(runId)) return;
      return trackSession(sessionId, call("bind", runId, sessionId));
    },
    async end(runId: string) {
      if (!hasShareRowForRun(runId)) return;
      return call("end", runId);
    },
    async apply(
      principalId: string,
      runId: string,
      sessionId: string | undefined,
      current: () => boolean,
      input: BrainApplicationInput,
      apply: () => Promise<BrainApplicationResult>,
    ): Promise<BrainApplicationResult> {
      authorize(current);
      if (!hasShareRowForRun(runId) && (!sessionId || !hasShareRowForSession(sessionId))) {
        return apply();
      }
      const reserved = await call("reserveApplication", principalId, runId, sessionId, input);
      if (reserved.kind === "replay") return reserved.result;
      authorize(current);
      const result = await apply();
      if (reserved.kind === "ordinary") return result;
      const receipt = {
        ...result,
        ...(result.ok && result.changes.length ? { shareReceiptId: reserved.id } : {}),
      };
      await call("saveApplication", reserved.id, receipt);
      return receipt;
    },
    async complete(
      principalId: string,
      runId: string,
      sessionId: string | undefined,
      current: () => boolean,
      raw: CompleteShareInput,
      approve: () => Promise<boolean>,
      lock: BrainApplicationPolicy["lock"],
      assertVisible?: (paths: string[]) => void,
    ): Promise<CompleteShareResult> {
      const input = COMPLETE_SHARE_INPUT_SCHEMA.parse(raw);
      assertVisible?.(
        input.files.flatMap((file) =>
          file.disposition === "retained" ? [file.sourcePath, file.path] : [file.sourcePath],
        ),
      );
      if (!sessionId) throw new Error("Share completion requires a named bound session");
      authorize(current);
      const initial = await call("completion", principalId, runId, sessionId);
      if (initial.completion_json) {
        if (initial.completion_json !== JSON.stringify(input))
          throw new Error("Completion replay differs from the committed disposition");
        return { itemId: initial.item_id, status: "done", replay: true };
      }
      // The turn's fixed provider mask is checked before submitting the write.
      // The worker re-reads every receipt and verifies the bytes under the lock.
      if (assertVisible)
        for (const id of input.receiptIds) {
          const row = filingResultRow.maybe(
            db
              .query(
                "SELECT result_json FROM inbox_share_applications WHERE id = ? AND item_id = ?",
              )
              .get(id, initial.item_id),
          );
          const receipt = row?.result_json
            ? (JSON.parse(row.result_json) as BrainApplicationResult)
            : null;
          assertVisible(receipt?.changes.map((change) => change.path) ?? []);
        }
      if (input.files.some((f) => f.disposition === "discarded") && !(await approve()))
        throw new Error("The exact binary discard was not approved; originals remain recoverable");
      return lock.withLock(BRAIN_LOCK_KEY, () => {
        authorize(current);
        return call("complete", principalId, runId, sessionId, input);
      });
    },
  };
}
