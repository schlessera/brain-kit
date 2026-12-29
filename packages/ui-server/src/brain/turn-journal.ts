import { scheduledJobsPrincipalThroughWrites, startCronSpan } from "../cron/activity.js";
import type { JournalScrubResult } from "./journal-scrub.js";
import {
  FINISH_REFERENCE_CLEANUP,
  FINISH_REFERENCE_CLEANUP_WITHOUT_CODE,
} from "./journal-reference-cleanup.js";
import {
  FIRST_PARTY_FAILURE_CLASSES,
  type ActivityTurnHold,
} from "@schlessera/brain-ui-sdk/protocol";
/** Concrete host journal: observations, durable ownership and completed-turn collection. */
import type { CodeChangeReceipt, JournalRecoveryStatus } from "@schlessera/brain-ui-sdk/protocol";
import type { Meter } from "@opentelemetry/api";
import type { Logger } from "@opentelemetry/api-logs";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { JournalCheckoutTotals } from "./journal-checkout-totals.js";
import { JournalObservationCounters } from "./journal-observation-counters.js";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type {
  ConfigurationCoverageRead,
  JournalVersion,
  TurnJournalDetails,
  TurnJournalSummary,
  JournalOutwardAction,
  JournalGoogleAction,
  JournalObservationReference,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  CheckoutCaptureRefused,
  captureCodeChanges,
  checkedCodeDirectory,
  listCodeCheckouts,
  previewCodeChanges,
  CODE_CHECKOUT_BYTES,
  CODE_EVIDENCE_BYTES,
} from "./code-change-worker.js";
import { observeDiagnostic } from "@schlessera/brain-ui-sdk/internal";
import {
  scanForOutsideLinks,
  type MaintenanceHost,
  type WorkerStartupView,
} from "@schlessera/brain-host-runtime/internal";
import { createHash, randomUUID } from "node:crypto";
import {
  CODE_RECEIPT_COUNTS,
  DAMAGED_CODE_RECEIPT,
  DAMAGED_CODE_RECEIPT_CLASS,
  quarantineReceipts,
  USABLE_CODE_RECEIPT,
  usableReceipt,
} from "./code-receipt-store.js";
import { recordedConfigurationSet } from "./journal-configuration-sets.js";
import { openSqliteWriter, untilStable, type SqliteWriter } from "../db/write-worker.js";
import {
  codeReceiptTablesExist,
  JOURNAL_SCHEMA,
  journalDatabasePath,
} from "../db/journal-database.js";
import {
  installEscapeGuard,
  JournalObjectQuarantined,
  JournalStorageUnavailable,
} from "./journal-accounting.js";
import { createGovernanceWrites } from "../governance/event-writes.js";
import { createJournalObjects, JournalCapacityError } from "./journal-objects.js";
import { journalReservationBatch } from "./journal-reservation-batch.js";
import { journalWriteBatch } from "./journal-write-batch.js";
import * as journalStore from "./journal-store.js";
import type { JournalStatement } from "./journal-store.js";
import type { JournalSnapshotEntry } from "./journal-snapshot.js";
import { createNativeJournalCapture, type NativeJournalPolicy } from "./native-journal-capture.js";
import {
  INDEX_FAMILY_PATHS,
  INDEX_PUBLICATION_COPY,
  journalMetadataOnlyPath,
} from "./native-journal-policy.js";
import type { NativeJournalManager } from "./native-journal-observer.js";
import type { PhaseTimer } from "../activity/turn-lifecycle.js";
import { processAlive, SELF } from "./process-identity.js";
import { toolObservation, type ToolExecutionPath } from "./tool-observation.js";
import {
  ChangingWorktreeCheckpoint,
  referenceWorktreeJournalManager,
  referenceWorktreeJournalPath,
  REFERENCE_WORKTREE_JOURNAL_SCOPE,
  type ReferenceWorktreeCheckpointLedger,
  type ReferenceWorktreeJournalPool,
} from "./reference-worktree-journal.js";
import { constants, lstatSync, readdirSync, realpathSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";

import { getSetting } from "../db/settings.js";
import { createSettingsWrites } from "../db/settings-writes.js";
import { createOffloopActivityStore } from "../activity/store-writes.js";

import { queryGovernanceEvents } from "../governance/events.js";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Historical index-family rows keep their existing summary semantics (#4302). */
const DISPOSABLE_INDEX_PATHS = JSON.stringify(INDEX_FAMILY_PATHS);
/**
 * One change row the turn retained as a reviewable change: neither version is
 * metadata-only (by flag or, for history recorded before #2873, by index
 * family path) or ignored, and the entry is not an `other` kind. The client's
 * grouping applies the same rule to presented details (`const kept`,
 * `packages/ui-react/src/components/chat/turn-journal.tsx`). Binds the
 * index family paths, then the publication copy glob.
 */
const KEPT_CHANGE = `NOT (path IN (SELECT value FROM json_each(?)) OR path GLOB ?)
  AND coalesce(json_extract(before_json,'$.metadataOnly'),0)!=1 AND coalesce(json_extract(after_json,'$.metadataOnly'),0)!=1
  AND coalesce(json_extract(before_json,'$.ignored'),0)!=1 AND coalesce(json_extract(after_json,'$.ignored'),0)!=1
  AND coalesce(json_extract(before_json,'$.kind'),json_extract(after_json,'$.kind'))!='other'`;
const storageError = (error: unknown): Error =>
  error instanceof JournalCapacityError || error instanceof JournalStorageUnavailable
    ? error
    : // The cause stays: a private-state refusal is reported as itself, not as a journal failure (#4502).
      new JournalStorageUnavailable(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
type TurnRow = {
  turn_id: string;
  session_id: string | null;
  actor: "interactive" | "voice" | "user";
  principal_id: string | null;
  kind: "turn" | "revert";
  source_turn_id: string | null;
  model: string | null;
  profile: "strict" | "governed";
  policy_hash: string | null;
  started_at: number;
  ended_at: number | null;
  state: TurnJournalSummary["state"];
  summary: string | null;
  missing: string;
  steering_inventory_missing: string;
  configuration_set: string | null;
  failure: string;
};
type ChangeRow = {
  sequence: number;
  path: string;
  scope: string;
  before_json: string | null;
  after_json: string | null;
  class: "content" | "steering" | "policy";
  actor: "agent" | "user";
  taint_source_event_id: number | null;
  effective_taint: number | null;
  conflict_observations: string;
  overlaps: string;
};
const statement = (sql: string, ...params: SQLQueryBindings[]): JournalStatement => ({
  sql,
  params,
});
const version = (entry: JournalSnapshotEntry | undefined): JournalVersion | null =>
  entry
    ? {
        kind: entry.kind,
        mode: entry.mode,
        bytes: entry.bytes,
        ignored: entry.ignored,
        ...(entry.hash ? { hash: entry.hash } : {}),
        ...(entry.target !== undefined && !entry.metadataOnly ? { target: entry.target } : {}),
        ...(entry.metadataOnly ? { metadataOnly: true as const, stamp: entry.stamp } : {}),
      }
    : null;
/**
 * A recorded version as history presents it. The index family is metadata
 * only however it was recorded: a version an earlier release retained is
 * neither read nor restored, and no conflict is offered between versions
 * history does not keep (#2873). The purge at open rewrites such a stored
 * version to this same form and removes its object (#2903). Journal paths of
 * other roots are logical, never canonical.
 */
const presented = (path: string, json: string | null): JournalVersion | null => {
  if (!json) return null;
  const recorded = JSON.parse(json) as JournalVersion;
  if (recorded.metadataOnly || !journalMetadataOnlyPath(path)) return recorded;
  return {
    kind: recorded.kind,
    mode: recorded.mode,
    bytes: recorded.bytes,
    ignored: recorded.ignored,
    metadataOnly: true,
  };
};
/** Without a content hash, a version's change stamp is what tells two of them apart; a metadata-only version records its own. */
const identity = (entry: JournalSnapshotEntry | undefined) =>
  JSON.stringify(
    entry ? { ...version(entry), ...(entry.ignored ? { stamp: entry.stamp } : {}) } : null,
  );

export interface TurnJournalOptions {
  brainPath: string;
  dbPath: string;
  objectsRoot: string;
  capBytes?: number;
  now?: () => number;
  nativeManager: NativeJournalManager;
  /** New-turn checkout receipts. Absent only in legacy journal fixtures. */
  codeChanges?: {
    maintenance: MaintenanceHost;
    prepare?: (signal?: AbortSignal) => Promise<WorkerStartupView>;
  };
  /** Managed worktrees (#2430): each is its own separately checkpointed root. */
  referencePool?: ReferenceWorktreeJournalPool;
  /** Owner records for worktree observation checkpoints, so startup recovery releases only an ended process's. */
  referenceCheckpoints?: ReferenceWorktreeCheckpointLedger;
  changed?: (turnId: string, sessionId: string, summary: TurnJournalSummary) => void;
  /** @internal The app's write worker; absent, the journal opens its own for `db`'s file. */
  writer?: SqliteWriter;
  /**
   * While no turn is active, observe the brain this often (#3355), and once
   * startup recovery commits. Each pass initializes the observer, advances
   * it past what changed while idle and expires turns past retention, so the
   * next admission does not. Absent, all of that waits for an admission.
   */
  idleObservationMs?: number;
  /** Structured log for cleanup retries; absent, they are recorded durably only. */
  log?: Logger;
  /** @internal Counts what recovery left for a later pass, on authenticated status. */
  meter?: Meter;
  /**
   * @internal Diagnostic timing of one held observation (#2915): admission,
   * finish, a call's result or the periodic pass. Every step reports to the
   * returned timer, `hold` last, spanning the whole worker hold.
   */
  observationTrace?: (
    kind: JournalTraceKind,
    turnId: string | null,
    toolUseId?: string,
  ) => PhaseTimer | undefined;
}
/** Internal shared interval; scope records each turn's control acknowledgements. */
export interface JournalHold {
  records: Map<string, ActivityTurnHold>;
  stoppedTurns: Set<string>;
  paths: Map<string, Set<string>>;
  inferenceInFlight(turnId: string): boolean | null;
  participant(turnId: string): ActivityTurnHold | undefined;
}
export type JournalTraceKind = "begin" | "finish" | "tool" | "periodic";
/** Diagnostics never enter the control/capture failure path. */
const diagnostic = <T>(read: () => T): T | undefined => {
  let value: T | undefined;
  observeDiagnostic(() => (value = read()));
  return value;
};
/** Both timers see every step independently; a failed mark stays missing. */
const bothTimers = (a?: PhaseTimer, b?: PhaseTimer): PhaseTimer | undefined =>
  !a && !b
    ? undefined
    : (name, details) => {
        const first = diagnostic(() => a?.(name, details)),
          second = diagnostic(() => b?.(name, details));
        const end = () => {
          diagnostic(() => first?.());
          diagnostic(() => second?.());
        };
        return Object.assign(end, {
          annotate(details: Parameters<PhaseTimer>[1]) {
            if (details) {
              diagnostic(() => first?.annotate?.(structuredClone(details)));
              diagnostic(() => second?.annotate?.(structuredClone(details)));
            }
          },
        });
      };

/** Parse retained `turn_journal_turns.missing` JSON without letting one corrupt cell crash startup or reads (#5132). */
function parseMissingObservations(raw: string): {
  entries: { path: string; reason: string }[];
  malformed: boolean;
} {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.every(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          !Array.isArray(item) &&
          typeof (item as { path?: unknown }).path === "string" &&
          typeof (item as { reason?: unknown }).reason === "string",
      )
    ) {
      return { entries: parsed as { path: string; reason: string }[], malformed: false };
    }
  } catch {
    /* fall through */
  }
  return { entries: [], malformed: true };
}

/**
 * The level a journal scrub pass is logged at (#5701). The pass is also
 * recorded as an Activity span with its result, so a routine pass is logged
 * only at DEBUG:
 *
 * - `corrupt` or `pending` set: WARN;
 * - a pass skipped because the journal is busy: DEBUG;
 * - `quarantined` or `unaccounted` set, or another sign the quarantine is held
 *   up (a read failure, a capacity block, `reason: "quarantine_pending"`):
 *   INFO, so it stays visible at the default level;
 * - otherwise a clean pass: DEBUG. That includes a `partial` pass with no
 *   reason, which only means the listing continues on the next pass: a pass
 *   reads at most a batch of the directory, so most clean passes are partial.
 */
export function journalScrubSeverity(result: JournalScrubResult): "WARN" | "INFO" | "DEBUG" {
  if (result.corrupt || result.pending) return "WARN";
  if (result.state === "skipped" && result.reason === "journal_busy") return "DEBUG";
  if (
    result.quarantined ||
    result.unaccounted ||
    result.capacityBlocked ||
    result.readFailures?.length ||
    result.reason === "quarantine_pending"
  )
    return "INFO";
  return "DEBUG";
}

export function createTurnJournal(db: Database, options: TurnJournalOptions) {
  const now = options.now ?? Date.now;
  const traceFor = (kind: JournalTraceKind, turnId: string | null, toolUseId?: string) =>
    diagnostic(() => options.observationTrace?.(kind, turnId, toolUseId));
  // Every journal write is an accounted transaction on the write worker's
  // connection, committed at synchronous=FULL off the event loop and in
  // submission order (#2814). This connection only reads; its own guard
  // refuses any journal row it would change.
  const writer =
    options.writer ??
    openSqliteWriter(db, {
      attach: [{ schema: JOURNAL_SCHEMA, path: journalDatabasePath(options.dbPath) }],
    });
  const ownWriter = !options.writer;
  const ledger = writer.channel(journalStore, {
    dbPath: options.dbPath,
    objectsRoot: options.objectsRoot,
    ...(options.capBytes !== undefined ? { capBytes: options.capBytes } : {}),
  });
  // A connection that is read-only at SQLite (the hosted app's, #5262) can
  // change no journal row, so it needs no guard of its own.
  const guarded = () =>
    writer.offloop &&
    (db.query("PRAGMA query_only").get() as { query_only: number }).query_only !== 1;
  if (guarded()) installEscapeGuard(db);
  const settingsWrites = createSettingsWrites(db, writer);
  let recoveryStatus: JournalRecoveryStatus = { unresolvedRecords: 0, firstCause: null };
  type DeferredRecovery = {
    step: string;
    turnId?: string;
    checkout?: string;
    at: number;
    errorClass: string;
    cause: string;
    /** Rows one refused statement left; absent, the record is one row. */
    records?: number;
  };
  type RecoveryNotice = { kind: string; at: number } & Record<string, unknown>;
  /** Records whose recovery storage refused, by step and record. Idle maintenance retries them (#4437). */
  let deferredRecovery = new Map<string, DeferredRecovery>();
  const deferredRecords = diagnostic(() =>
    options.meter?.createGauge("journal.recovery.deferred", {
      description: "Records of ended processes whose recovery storage refused, by step",
    }),
  );
  /** Each step's current count. A settled step reads 0; a later failure's record never changes it. */
  function setDeferredRecovery(next: typeof deferredRecovery) {
    const counts = new Map([...deferredRecovery.values()].map(({ step }) => [step, 0]));
    for (const { step, records = 1 } of next.values())
      counts.set(step, (counts.get(step) ?? 0) + records);
    deferredRecovery = next;
    for (const [step, count] of counts) diagnostic(() => deferredRecords?.record(count, { step }));
  }
  /** The latest recovery notice the settings storage refused; the next idle pass writes it. */
  let unrecordedNotice: RecoveryNotice | undefined;
  const warn = (body: string, attributes: Record<string, string>) =>
    diagnostic(() => options.log?.emit({ severityText: "WARN", body, attributes }));
  /** Records a recovery notice. A failed diagnosis neither stops recovery nor refuses boot (#4437). */
  async function recordRecovery(notice: RecoveryNotice) {
    try {
      await settingsWrites.setSetting("journal.cleanup.lastFailure", notice);
      unrecordedNotice = undefined;
    } catch (error) {
      unrecordedNotice = notice;
      warn("Journal recovery notice could not be recorded; retrying while idle", {
        "journal.recovery.notice": notice.kind,
        "error.message": String(error).slice(0, 2000),
      });
    }
  }
  /** `lastFailure` is the latest failure, so a late notice never replaces a newer one. */
  async function retryRecoveryNotice() {
    if (!unrecordedNotice) return;
    const stored = getSetting<{ at?: number } | null>(db, "journal.cleanup.lastFailure", null);
    if ((stored?.at ?? 0) > unrecordedNotice.at) unrecordedNotice = undefined;
    else await recordRecovery(unrecordedNotice);
  }
  /**
   * Settles rows an ended process left behind. A refused record keeps its row
   * and is counted until a later pass settles it; other history stays served.
   * Returns the turns it ended.
   */
  async function recoverRows(callSite: string): Promise<string[]> {
    const deferred: typeof deferredRecovery = new Map(),
      endedTurns: string[] = [];
    const defer = async (key: string, record: DeferredRecovery) => {
      const known = deferredRecovery.get(key);
      const repeated = known?.errorClass === record.errorClass && known.cause === record.cause;
      deferred.set(key, repeated ? { ...known, records: record.records } : record);
      // A repeat says nothing new, and would replace a later failure's record.
      if (repeated) return;
      const { records: _records, ...notice } = record;
      await recordRecovery({
        kind: "journal_recovery_deferred",
        scope: "journal_recovery",
        ...notice,
        callSite,
        retrying: true,
      });
      warn("Journal recovery deferred until storage accepts it", {
        "journal.recovery.step": record.step,
        "error.type": record.errorClass,
        "error.message": record.cause,
      });
    };
    const attempt = async (
      step: string,
      recover: () => Promise<unknown>,
      record: { turnId?: string; checkout?: string; records?: number } = {},
      id = JSON.stringify([record.turnId, record.checkout]),
    ): Promise<"recovered" | "full" | "unavailable"> => {
      try {
        await recover();
        return "recovered";
      } catch (error) {
        if (!(error instanceof JournalCapacityError || error instanceof JournalStorageUnavailable))
          throw error;
        // Recovery cannot make an uncertain historical row clean.
        await defer(`${step}:${id}`, {
          step,
          ...record,
          at: now(),
          errorClass: error.constructor.name,
          cause: error.message.slice(0, 2000),
        });
        return error instanceof JournalCapacityError ? "full" : "unavailable";
      }
    };
    const interrupted = (
      db
        .query(
          "SELECT turn_id,pid,pid_start,missing FROM turn_journal_turns WHERE ended_at IS NULL",
        )
        .all() as { turn_id: string; pid: number; pid_start: string; missing: string }[]
    ).filter((row) => !processAlive(row.pid, row.pid_start));
    for (const row of interrupted) {
      const parsed = parseMissingObservations(row.missing);
      const nextMissing = parsed.malformed
        ? [
            { path: ".", reason: "missing_json_malformed" },
            { path: ".", reason: "interrupted_observation" },
          ]
        : [...parsed.entries, { path: ".", reason: "interrupted_observation" }];
      const recovered = await attempt(
        "interrupted_turn",
        () =>
          ledger.call("statements", [
            statement(
              parsed.malformed
                ? "UPDATE turn_journal_turns SET state='partial',ended_at=?,missing=?,failure=CASE WHEN trim(failure)='' THEN 'missing_json_malformed' ELSE failure END WHERE turn_id=? AND ended_at IS NULL AND pid=? AND pid_start=?"
                : "UPDATE turn_journal_turns SET state='partial',ended_at=?,missing=? WHERE turn_id=? AND ended_at IS NULL AND pid=? AND pid_start=?",
              now(),
              JSON.stringify(nextMissing),
              row.turn_id,
              row.pid,
              row.pid_start,
            ),
          ]),
        { turnId: row.turn_id },
      );
      if (recovered !== "recovered") continue;
      endedTurns.push(row.turn_id);
      if (parsed.malformed) {
        const notice = {
          kind: "turn_missing_invalid",
          scope: "retained_turn_missing",
          turnId: row.turn_id,
          at: now(),
          errorClass: FIRST_PARTY_FAILURE_CLASSES.journal_unavailable,
          cause: "Retained interrupted turn missing-observations JSON is unusable.",
          callSite,
          retrying: false,
        };
        await recordRecovery(notice);
        diagnostic(() =>
          options.log?.emit({
            severityText: "ERROR",
            body: "Malformed retained turn missing JSON quarantined during startup",
            attributes: { "turn.id": row.turn_id, "error.type": notice.errorClass },
          }),
        );
      }
    }
    const invalidReceipts = codeReceiptTablesExist(db)
      ? (db
          .query(`SELECT c.turn_id,c.checkout FROM turn_journal_code_receipts c JOIN turn_journal_turns t USING(turn_id)
      WHERE t.ended_at IS NOT NULL AND NOT (${USABLE_CODE_RECEIPT}) ORDER BY c.turn_id,c.checkout`)
          .all() as { turn_id: string; checkout: string }[])
      : [];
    // One commit each, so a refusal keeps what is already set aside. A full
    // journal is not asked again for the rest; their readers skip them.
    let quarantined = 0,
      row: (typeof invalidReceipts)[number] | undefined;
    for (const [index, damaged] of invalidReceipts.entries()) {
      const outcome = await attempt(
        "receipt_quarantine",
        () =>
          ledger.call(
            "statements",
            quarantineReceipts(damaged.turn_id, now(), callSite, damaged.checkout),
          ),
        { turnId: damaged.turn_id, checkout: damaged.checkout },
      );
      if (outcome === "full") {
        const { cause, errorClass, at } = [...deferred.values()].at(-1)!;
        for (const rest of invalidReceipts.slice(index + 1)) {
          const record = { turnId: rest.turn_id, checkout: rest.checkout };
          deferred.set(`receipt_quarantine:${JSON.stringify([record.turnId, record.checkout])}`, {
            step: "receipt_quarantine",
            ...record,
            at,
            errorClass,
            cause,
          });
        }
        break;
      }
      if (outcome !== "recovered") continue;
      quarantined++;
      row = damaged;
    }
    // A deferral's own notice names what is left; it is not replaced here.
    if (row && quarantined === invalidReceipts.length) {
      const notice = {
        kind: "code_receipt_invalid",
        scope: "retained_code_receipt",
        turnId: row.turn_id,
        checkout: row.checkout,
        at: now(),
        errorClass: DAMAGED_CODE_RECEIPT_CLASS,
        cause: DAMAGED_CODE_RECEIPT,
        callSite,
        invalidReceipts: quarantined,
        retrying: false,
      };
      await recordRecovery(notice);
      diagnostic(() =>
        options.log?.emit({
          severityText: "ERROR",
          body: "Malformed retained checkout receipt skipped during startup",
          attributes: {
            "turn.id": row.turn_id,
            checkout: row.checkout,
            "error.type": notice.errorClass,
          },
        }),
      );
    }
    const recordingReceipt = `CASE WHEN (${USABLE_CODE_RECEIPT}) THEN json_extract(receipt,'$.state') END='recording'
      AND turn_id IN (SELECT turn_id FROM turn_journal_turns WHERE ended_at IS NOT NULL)`;
    const recording = codeReceiptTablesExist(db)
      ? (
          db
            .query(
              `SELECT count(*) AS records FROM turn_journal_code_receipts WHERE ${recordingReceipt}`,
            )
            .get() as { records: number }
        ).records
      : 0;
    if (recording) {
      await attempt(
        "recording_receipts",
        () =>
          ledger.call("statements", [
            statement(
              `UPDATE turn_journal_code_receipts SET receipt=json_set(receipt,'$.state','partial') WHERE ${recordingReceipt}`,
            ),
          ]),
        { records: recording },
      );
    }
    for (const row of codeReceiptTablesExist(db)
      ? (db
          .query(
            "SELECT id,turn_id,pid,pid_start FROM turn_journal_code_reverts WHERE state='applying'",
          )
          .all() as { id: string; turn_id: string; pid: number; pid_start: string }[])
      : []) {
      if (processAlive(row.pid, row.pid_start)) continue;
      await attempt(
        "interrupted_code_revert",
        () =>
          ledger.call("statements", [
            statement(
              "UPDATE turn_journal_code_reverts SET state='unknown',result=? WHERE id=? AND state='applying' AND pid=? AND pid_start=?",
              JSON.stringify({
                id: row.id,
                status: "unknown",
                error:
                  "Interrupted checkout restoration; review partial work before another action.",
                at: now(),
                callSite: "turn-journal.recover",
              }),
              row.id,
              row.pid,
              row.pid_start,
            ),
          ]),
        { turnId: row.turn_id },
        row.id,
      );
    }
    // Index bytes earlier releases retained are purged once, a step per
    // commit, after interrupted turns have ended (#2903). A refused step is
    // left for the next pass; until then history already presents them as
    // metadata-only.
    await attempt("purge_index_versions", async () => {
      while (await ledger.call("purgeIndexVersions"));
    });
    // Per-turn configuration arrays recorded before #3257 move into stored
    // sets, a batch per commit. A refused step is left for the next pass;
    // readers understand the arrays until then.
    await attempt("configuration_sets", async () => {
      while (
        db
          .query("SELECT 1 FROM turn_journal_turns WHERE steering_inventory_missing!='[]' LIMIT 1")
          .get()
      )
        await ledger.call("migrateConfigurationSets");
    });
    setDeferredRecovery(deferred);
    return endedTurns;
  }
  /** Startup recovery settles before later writes; what storage refused is retried while idle. */
  const ready = (async () => {
    await ledger.ready;
    if (guarded()) installEscapeGuard(db);
    recoveryStatus = await ledger.call("recover");
    // Governance events live in the UI database; a commit split between the
    // two files is completed from the journal's rows (#2789).
    await createGovernanceWrites(db, writer).replaySteering();
    await recoverRows("turn-journal.ready");
  })();
  ready.catch(() => {});
  // Every later call passes through `ready` the same way, so calls reach the
  // worker, and commit, in the order they were made.
  const call: typeof ledger.call = (name, ...args) => ready.then(() => ledger.call(name, ...args));
  const write = (statements: JournalStatement[]) => call("statements", statements);
  const reservations = journalReservationBatch((entries) => call("reserveBatch", entries));
  const finishObjects = journalWriteBatch<
    { id: string; hash: string; bytes: number; turnIds: readonly string[] },
    void
  >(async (entries) => {
    try {
      await call("finishBatch", entries, []);
    } finally {
      reservations.settled(entries.map((entry) => entry.id));
    }
    return entries.map(() => undefined);
  });
  const objects = createJournalObjects(options.objectsRoot, {
    async reserve(bytes, hash, turnIds = []) {
      const id = await reservations.reserve({ bytes, hash, turnIds });
      if (id === null) throw new JournalObjectQuarantined();
      return {
        id,
        finish: (actual: string, size: number) =>
          finishObjects({ id, hash: actual, bytes: size, turnIds }),
        settled: () => reservations.settled([id]),
        cancel: async () => {
          try {
            await call("cancelBatchReservation", id);
          } finally {
            reservations.settled([id]);
          }
        },
      };
    },
  });
  /** Writes no admission awaits; `idle()` waits for them too. */
  const unserialized = new Set<Promise<unknown>>();
  function tracked<T>(work: Promise<T>): Promise<T> {
    unserialized.add(work);
    void work.finally(() => unserialized.delete(work)).catch(() => {});
    return work;
  }
  /** Active turns; `sessionId` is the binding their record holds once earlier writes commit. */
  const active = new Map<
    string,
    {
      policy: NativeJournalPolicy;
      stop: (error: Error) => void;
      sequence: number;
      sessionId: string | null;
      ordinaryWorkspaces: boolean;
      restrictedCheckout?: true;
      finalCheckpoint?: {
        changing: string;
        multipleFailures: boolean;
        checkoutFailureHash?: string;
      };
    }
  >();
  // The reservation durably pins actual owners before publication: shared
  // observations pin their window, private memory only its turn.
  const retainVersion = (source: number, bytes: number, signal?: AbortSignal) =>
    retain(() => objects.putFileAsync(source, bytes, signal, [...active.keys()]));
  const readIdentity = {
    brainPath: options.brainPath,
    async createTemporary(maximum: number) {
      const id = await retain(() => call("reserveTemporary", maximum));
      const reservation = { id, release: () => call("releaseTemporary", id) };
      const path = join(options.objectsRoot, `pending-${reservation.id}`);
      let file: Awaited<ReturnType<typeof open>> | undefined;
      const discard = async () => {
        try {
          await unlink(path);
        } catch (cleanup) {
          if ((cleanup as NodeJS.ErrnoException).code !== "ENOENT") throw cleanup;
        }
        const directory = await open(
          options.objectsRoot,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      };
      try {
        file = await open(
          path,
          constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        await discard(); // Persist anonymity before bytes or the ledger release.
        return { file, release: reservation.release };
      } catch (error) {
        if (file) {
          await file.close();
          await discard();
        }
        await reservation.release();
        throw error;
      }
    },
  };
  const cleanupActivity = createOffloopActivityStore(db, writer);
  /** Superseded checkpoint cleanup reclaims space; its committed observation remains valid. */
  const releaseFailed = (error: unknown, checkpointId: string) => {
    const notice = {
      kind: "checkpoint_release_retry",
      checkpointId,
      at: now(),
      scope: "superseded_checkpoint",
      errorClass: error instanceof Error ? error.name : "UnknownError",
      cause: String(error).slice(0, 2000),
      retrying: true,
    };
    options.log?.emit({
      severityText: "WARN",
      body: `Superseded checkpoint ${checkpointId} release failed; retrying`,
      attributes: {
        "journal.cleanup.scope": notice.scope,
        "journal.cleanup.checkpoint": checkpointId,
        "error.type": notice.errorClass,
        "journal.cleanup.retrying": true,
      },
    });
    tracked(
      Promise.resolve(settingsWrites.setSetting("journal.cleanup.lastFailure", notice)),
    ).catch(() => {});
    // The root span is kept with the turn in authenticated Activity, even
    // though its observation is complete and its workers keep running.
    const ids = [...active.keys()];
    if (!ids.length) {
      const latest = db
        .query("SELECT turn_id FROM turn_journal_turns ORDER BY started_at DESC LIMIT 1")
        .get() as { turn_id: string } | null;
      if (latest) ids.push(latest.turn_id);
    }
    for (const id of ids)
      tracked(
        Promise.resolve(
          cleanupActivity.appendEvent(`${id}:turn`, "checkpoint_release_retry", notice),
        ),
      ).catch(() => {});
  };
  const capture = createNativeJournalCapture(
    options.nativeManager,
    retainVersion,
    {},
    readIdentity,
    undefined,
    releaseFailed,
  );
  type Checkout = {
    turnId: string;
    checkout: string;
    manager: NativeJournalManager;
    relative: string;
    receipt: CodeChangeReceipt;
    hash: string;
    files: Map<string, number>;
    bytes: number;
  };
  const checkouts = new Map<string, Checkout>();
  const pendingCodeCheckpoints = new Map<
    string,
    { manager: NativeJournalManager; state: "pending" | "failed" }
  >();
  async function releaseCodeCheckpoint(id: string, manager: NativeJournalManager): Promise<void> {
    pendingCodeCheckpoints.set(id, { manager, state: "pending" });
    try {
      await manager.release(id);
      pendingCodeCheckpoints.delete(id);
    } catch (error) {
      pendingCodeCheckpoints.set(id, { manager, state: "failed" });
      releaseFailed(error, id);
      retryWorktreesLater();
    }
  }
  async function withCodeMaintenance<T>(
    operation: (host: MaintenanceHost) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const configured = options.codeChanges!;
    const startupView = configured.maintenance.startupView ?? (await configured.prepare?.(signal));
    if (!startupView)
      throw new JournalStorageUnavailable(
        "checkout receipts require native immutable maintenance inputs",
      );
    try {
      return await operation({ ...configured.maintenance, startupView });
    } finally {
      if (!configured.maintenance.startupView) await startupView.cleanup();
    }
  }

  const checkoutKey = (turnId: string, checkout: string) => JSON.stringify([turnId, checkout]);
  async function packBytes(hash: string): Promise<string> {
    const { body, bytes } = objects.stream(hash, () => {});
    if (bytes > CODE_EVIDENCE_BYTES) {
      await body.cancel();
      throw Error("Endpoint pack exceeds byte bound");
    }
    const chunks: string[] = [];
    let remainder = Buffer.alloc(0);
    for await (const chunk of body) {
      const joined = Buffer.concat([remainder, chunk]),
        length = joined.length - (joined.length % 3);
      chunks.push(joined.subarray(0, length).toString("base64"));
      remainder = joined.subarray(length);
    }
    if (remainder.length) chunks.push(remainder.toString("base64"));
    return chunks.join("");
  }
  async function retainPack(pack: string, turnId: string, signal?: AbortSignal): Promise<string> {
    const bytes = Buffer.byteLength(pack, "base64"),
      temporary = await readIdentity.createTemporary(bytes);
    try {
      for (let offset = 0; offset < pack.length; offset += 64 * 1024) {
        signal?.throwIfAborted();
        const chunk = Buffer.from(pack.slice(offset, offset + 64 * 1024), "base64");
        let written = 0;
        while (written < chunk.length) {
          const result = await temporary.file.write(chunk, written, chunk.length - written, null);
          if (!result.bytesWritten) throw Error("Endpoint pack write made no progress");
          written += result.bytesWritten;
        }
      }
      return await retain(() => objects.putFileAsync(temporary.file.fd, bytes, signal, [turnId]));
    } finally {
      await temporary.file.close();
      await temporary.release();
    }
  }
  // Active turns only, like `counters`: every write of a receipt invalidates its checkout here.
  const checkoutTotals = new Map<string, JournalCheckoutTotals>();
  function totalsOf(turnId: string): JournalCheckoutTotals {
    let totals = checkoutTotals.get(turnId);
    if (!totals) {
      totals = new JournalCheckoutTotals();
      checkoutTotals.set(turnId, totals);
    }
    if (codeReceiptTablesExist(db))
      totals.refresh((checkout) =>
        (
          db
            .query(
              `SELECT checkout,json_extract(receipt,'$.paths') AS paths FROM turn_journal_code_receipts
               WHERE turn_id=?1 AND (?2 IS NULL OR checkout=?2) AND ${USABLE_CODE_RECEIPT}`,
            )
            .all(turnId, checkout) as { checkout: string; paths: string }[]
        ).map((row) => ({
          checkout: row.checkout,
          paths: (JSON.parse(row.paths) as { path: string }[]).map((item) => item.path),
        })),
      );
    return totals;
  }
  // The very same typed refusal reaches both the checkout ledger and fail().
  // Bind the exact durable record without putting its message into the summary.
  const finalCheckoutFailures = new WeakMap<ChangingWorktreeCheckpoint, string>();
  const checkoutFailureHash = (cause: string) => createHash("sha256").update(cause).digest("hex");
  /**
   * Causes whose own row the journal could not take: its tables were never
   * admitted, or the write was refused (#4450). They live in the UI database,
   * newest last, until a later capture of that turn's checkout succeeds or
   * the turn expires.
   */
  type RefusedCause = { turnId: string; checkout: string; message: string };
  const REFUSED_CAUSES = "journal.checkoutFailures";
  let refusedCauses: RefusedCause[] | undefined;
  const refusals = () =>
    (refusedCauses ??= (() => {
      const stored = getSetting<unknown>(db, REFUSED_CAUSES, []);
      return Array.isArray(stored)
        ? (stored as Partial<RefusedCause>[]).filter(
            (item): item is RefusedCause =>
              typeof item?.turnId === "string" &&
              typeof item.checkout === "string" &&
              typeof item.message === "string",
          )
        : [];
    })());
  /** Best effort: losing a notice must not replace the failure it describes. */
  async function keepRefusals(next: RefusedCause[]): Promise<void> {
    refusedCauses = next.slice(-64);
    await Promise.resolve(settingsWrites.setSetting(REFUSED_CAUSES, refusedCauses)).catch(() => {});
  }
  async function forgetRefusals(turnId: string, checkout?: string): Promise<void> {
    const kept = refusals().filter(
      (item) => item.turnId !== turnId || (checkout !== undefined && item.checkout !== checkout),
    );
    if (kept.length < refusals().length) await keepRefusals(kept);
  }
  /** Names one checkout's failure durably before the caller restricts it or refuses the turn. */
  async function recordCheckoutFailure(
    turnId: string,
    checkout: string,
    error: unknown,
    site: { callSite: string; final?: boolean },
  ): Promise<void> {
    const cause = {
      checkout,
      at: now(),
      callSite: site.callSite,
      errorClass: error instanceof Error ? error.name : "UnknownError",
      message: String(error).slice(0, 2000),
    };
    diagnostic(() =>
      options.log?.emit({
        severityText: "ERROR",
        body: "Checkout receipt capture failed",
        attributes: { "turn.id": turnId, checkout: checkout, "error.type": cause.errorClass },
      }),
    );
    const keepOutsideJournal = async () => {
      await keepRefusals([
        ...refusals().filter((item) => item.turnId !== turnId || item.checkout !== checkout),
        { turnId, ...cause },
      ]);
      const notice = {
        kind: "code_capture_failed",
        scope: "checkout",
        turnId,
        ...cause,
        cause: cause.message,
        retrying: true,
      };
      await Promise.resolve(settingsWrites.setSetting("journal.cleanup.lastFailure", notice)).catch(
        () => {},
      );
    };
    try {
      // Bind before attempting the write. A refused write must leave
      // the cause unknown, just like a lost row after a restart.
      const recorded = JSON.stringify(cause);
      if (site.final && error instanceof ChangingWorktreeCheckpoint)
        finalCheckoutFailures.set(error, checkoutFailureHash(recorded));
      if (codeReceiptTablesExist(db)) {
        await write([
          statement(
            "INSERT INTO turn_journal_code_failures VALUES (?,?,?) ON CONFLICT(turn_id,checkout) DO UPDATE SET cause=excluded.cause",
            turnId,
            checkout,
            recorded,
          ),
          statement(
            "UPDATE turn_journal_code_receipts SET receipt=json_set(receipt,'$.state','partial') WHERE turn_id=? AND checkout=? AND json_valid(receipt)",
            turnId,
            checkout,
          ),
        ]);
        checkoutTotals.get(turnId)?.invalidate(checkout);
      } else await keepOutsideJournal();
    } catch {
      // The preallocated turn failure slot remains authoritative; this only
      // names the checkout, which that slot cannot.
      await keepOutsideJournal();
    }
  }
  /** The first capture creates these tables, reclaiming ended turns as any other write does. */
  const admitReceiptTables = () => retain(() => call("ensureCodeReceiptTables"));
  async function captureCheckout(
    turnId: string,
    checkout: string,
    manager: NativeJournalManager,
    relative: string,
    signal?: AbortSignal,
    final = false,
  ): Promise<void> {
    const key = checkoutKey(turnId, checkout),
      held = checkouts.get(key);
    const checkpointId = randomUUID();
    const maximum = relative
      ? CODE_CHECKOUT_BYTES
      : ((
          db
            .query("SELECT allowance FROM reference_worktrees WHERE id=?")
            .get(checkout.split("/")[2]!) as { allowance: number } | null
        )?.allowance ?? CODE_CHECKOUT_BYTES);
    let packLease: string | undefined,
      previousBody: ReadableStream<Uint8Array> | undefined,
      checkpointAttempted = false;
    try {
      await admitReceiptTables();
      // A damaged receipt may have been the latest complete one. An older
      // endpoint would charge this turn with changes made since, so it starts
      // from the checkout's own commit instead (#4430).
      const stored = held
        ? null
        : (db
            .query(`SELECT * FROM (SELECT c.receipt,c.pack_hash,t.started_at,${USABLE_CODE_RECEIPT} AS usable
              FROM turn_journal_code_receipts c JOIN turn_journal_turns t USING(turn_id) WHERE checkout=?)
              WHERE CASE WHEN usable THEN json_extract(receipt,'$.state')='complete' ELSE 1 END
              ORDER BY started_at DESC LIMIT 1`)
            .get(checkout) as { receipt: string; pack_hash: string; usable: number } | null);
      const earlier = held?.receipt ?? (stored && usableReceipt(stored)) ?? undefined;
      const previousHash = held?.hash ?? (earlier ? stored?.pack_hash : undefined);
      checkpointAttempted = true;
      const checkpoint = await manager.checkpoint(checkpointId, signal);
      const directory = await checkedCodeDirectory(checkpoint.path, relative);
      if (previousHash) {
        packLease = await call("openRead", previousHash);
        previousBody = objects.stream(previousHash, () => {}).body;
      }
      const result = await withCodeMaintenance(
        (host) =>
          captureCodeChanges(
            options.brainPath,
            directory,
            earlier && previousHash
              ? {
                  tree_before: held ? earlier.tree_before : earlier.tree_after,
                  head_before: held ? earlier.head_before : undefined,
                  pack: previousBody!,
                  pack_hash: previousHash,
                }
              : undefined,
            host,
            signal,
            maximum,
          ),
        signal,
      );
      const { pack, inventory, ...facts } = result;
      const receipt: CodeChangeReceipt = {
        ...facts,
        checkout,
        state: final ? "complete" : "recording",
      };
      const hash = await retainPack(pack, turnId, signal);
      // FULL commit pins the self-contained endpoint pack before coverage can
      // exclude a path or the source checkpoint can be released. A crash before
      // this commit retains file coverage; one after leaves a partial receipt.
      await retain(() =>
        write([
          statement("INSERT OR IGNORE INTO turn_journal_object_refs VALUES (?,?)", turnId, hash),
          statement(
            "INSERT INTO turn_journal_code_receipts VALUES (?,?,?,?) ON CONFLICT(turn_id,checkout) DO UPDATE SET receipt=excluded.receipt,pack_hash=excluded.pack_hash",
            turnId,
            checkout,
            JSON.stringify(receipt),
            hash,
          ),
          statement(
            "DELETE FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?",
            turnId,
            checkout,
          ),
          ...(relative
            ? [
                statement(
                  "DELETE FROM turn_journal_changes WHERE turn_id=? AND (path=? OR substr(path,1,?)=?)",
                  turnId,
                  relative,
                  relative.length + 1,
                  relative + "/",
                ),
              ]
            : []),
        ]),
      );
      checkoutTotals.get(turnId)?.invalidate(checkout);
      await forgetRefusals(turnId, checkout);
      const files = new Map(
        inventory.map((item) => [relative ? `${relative}/${item.path}` : item.path, item.bytes]),
      );
      checkouts.set(key, {
        turnId,
        checkout,
        manager,
        relative,
        receipt,
        hash,
        files,
        bytes: inventory.reduce((sum, item) => sum + item.bytes, 0),
      });
      publish(turnId);
    } catch (error) {
      await recordCheckoutFailure(turnId, checkout, error, { callSite: "captureCheckout", final });
      throw error;
    } finally {
      await previousBody?.cancel().catch(() => {});
      if (packLease) await releaseRead(packLease);
      if (checkpointAttempted) await releaseCodeCheckpoint(checkpointId, manager);
    }
  }
  /**
   * A mask hides a checkout's own names. A workspace directory that shares a
   * hard-linked file with it would keep a writable alias, so it is restricted
   * too, with its own recorded cause (#4504). A shared inode is an outside link
   * from both sides, so a directory whose links could not all be read counts
   * as sharing with every other that has one.
   */
  async function restrictLinkedCheckouts(
    turnId: string,
    refuse: (path: string, message: string, callSite: string) => Promise<void>,
  ): Promise<void> {
    if (!active.get(turnId)?.restrictedCheckout) return;
    const restricted = (
      db
        .query("SELECT checkout FROM turn_journal_code_failures WHERE turn_id=? ORDER BY checkout")
        .all(turnId) as { checkout: string }[]
    ).map((row) => row.checkout);
    const links = new Map<string, Set<string> | "unverified">();
    const linksOf = (path: string) => {
      const known = links.get(path);
      if (known) return known;
      const scan = scanForOutsideLinks(options.brainPath, join(options.brainPath, path));
      const found =
        scan.unverified !== undefined || scan.overLimit || scan.brainInside
          ? ("unverified" as const)
          : new Set(scan.aliases.map((alias) => alias.inode));
      links.set(path, found);
      return found;
    };
    const has = (found: Set<string> | "unverified") => found === "unverified" || found.size > 0;
    const shares = (a: Set<string> | "unverified", b: Set<string> | "unverified") =>
      a === "unverified" || b === "unverified"
        ? has(a) && has(b)
        : [...a].some((inode) => b.has(inode));
    let others: string[] | undefined;
    // `restricted` grows as it is walked: a widened directory's own links count.
    for (const path of restricted) {
      const own = linksOf(path);
      if (!has(own)) continue;
      others ??= readdirSync(join(options.brainPath, "workspaces"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `workspaces/${entry.name}`);
      for (const other of others) {
        if (restricted.includes(other) || !shares(own, linksOf(other))) continue;
        await refuse(
          other,
          `It shares, or may share, hard-linked files with ${path}, whose changes cannot be captured`,
          "restrictLinkedCheckouts",
        );
        // Its worker sees an empty mask, so a later capture must not replace the cause.
        checkouts.delete(checkoutKey(turnId, other));
        restricted.push(other);
      }
    }
  }
  async function attachBrainCheckouts(turnId: string, signal?: AbortSignal): Promise<void> {
    const id = randomUUID();
    try {
      const checkpoint = await options.nativeManager.checkpoint(id, signal);
      const { checkouts: found, uncertain } = await withCodeMaintenance(
        (host) => listCodeCheckouts(options.brainPath, checkpoint.path, host, signal),
        signal,
      );
      /**
       * Only typed checkout-content refusals with a durable cause may continue
       * under the host's checkout mask. Maintenance, checkpoint, pack-read and
       * shared-storage failures still refuse.
       */
      const restrict = (path: string, error: unknown) => {
        if (
          !(error instanceof CheckoutCaptureRefused) ||
          !codeReceiptTablesExist(db) ||
          !db
            .query("SELECT 1 FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?")
            .get(turnId, path)
        )
          throw error;
        // The restriction is known even if its own row is lost before finish.
        active.get(turnId)!.restrictedCheckout = true;
      };
      /** Restricts a checkout before any capture of it, naming where its cause was found. */
      const refuse = async (path: string, message: string, callSite: string) => {
        const error = new CheckoutCaptureRefused(message);
        await admitReceiptTables();
        await recordCheckoutFailure(turnId, path, error, { callSite });
        restrict(path, error);
      };
      const refusedRules = active.get(turnId)!.policy.refusedCheckouts;
      for (const [path, cause] of refusedRules)
        await refuse(path, cause, "freezeNativeJournalPolicy");
      for (const path of found) {
        if (checkouts.has(checkoutKey(turnId, path)) || refusedRules.has(path)) continue;
        try {
          await captureCheckout(turnId, path, options.nativeManager, path, signal);
        } catch (error) {
          signal?.throwIfAborted();
          restrict(path, error);
          continue;
        }
        // Exclusion changes only after the receipt and its pack are durable.
        active.get(turnId)!.policy.excludeCheckout(path);
      }
      // Discovery could not tell what these are. Each keeps its ordinary file
      // coverage and the restriction a failed capture has, with its own cause.
      for (const { path, cause } of uncertain) {
        if (checkouts.has(checkoutKey(turnId, path)) || refusedRules.has(path)) continue;
        await refuse(path, `Checkout discovery is uncertain: ${cause}`, "listCodeCheckouts");
      }
      await restrictLinkedCheckouts(turnId, refuse);
    } finally {
      await releaseCodeCheckpoint(id, options.nativeManager);
    }
  }
  /**
   * Run in `serialize` order only: an observation reads a turn's sequence
   * before its commit and stores the result after, so a record between the
   * two would reuse an observed sequence (#2814).
   */
  async function recordClaudeMemory(
    turnId: string,
    path: string,
    target: { directory: string; device: string; inode: string; note: string },
    before: JournalVersion | null,
    after: JournalVersion | null,
  ): Promise<void> {
    const turn = active.get(turnId);
    if (!turn) throw new JournalStorageUnavailable("memory observation requires an active turn");
    const sequence = ++turn.sequence;
    await retain(() =>
      call("recordClaudeMemory", turnId, sequence, path, target, before, after, now()),
    );
    publish(turnId);
  }
  /** Managed worktrees a running turn's workers can reach, each observed as its own root. */
  const worktrees = new Map<
    string,
    {
      turnId: string;
      capture: ReturnType<typeof createNativeJournalCapture>;
      policy: NativeJournalPolicy;
    }
  >();
  /** Closed captures still own their failed releases after their turn ends. */
  const retiredWorktrees = new Set<ReturnType<typeof createNativeJournalCapture>>();
  const worktreeCloses = new Map<ReturnType<typeof createNativeJournalCapture>, Promise<boolean>>();
  let worktreeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let worktreeRetry: Promise<void> | undefined;
  function retryWorktreesLater(): void {
    if (
      closing ||
      worktreeRetryTimer ||
      worktreeRetry ||
      (!retiredWorktrees.size && !pendingCodeCheckpoints.size)
    )
      return;
    worktreeRetryTimer = setTimeout(() => {
      worktreeRetryTimer = undefined;
      worktreeRetry = (async () => {
        for (const root of [...retiredWorktrees]) {
          if (closing) break;
          await retireWorktree(root);
        }
        for (const [id, { manager }] of [...pendingCodeCheckpoints]) {
          if (closing) break;
          await releaseCodeCheckpoint(id, manager);
        }
      })().finally(() => {
        worktreeRetry = undefined;
        retryWorktreesLater();
      });
    }, 30_000);
    worktreeRetryTimer.unref?.();
  }
  function retireWorktree(root: ReturnType<typeof createNativeJournalCapture>): Promise<boolean> {
    const pendingClose = worktreeCloses.get(root);
    if (pendingClose) return pendingClose;
    retiredWorktrees.add(root);
    const work = root
      .close()
      .then(
        () => {
          retiredWorktrees.delete(root);
          return true;
        },
        () => {
          // Keep the capture, its charge and its recorded cause until deletion is confirmed.
          return false;
        },
      )
      .finally(() => {
        worktreeCloses.delete(root);
        retryWorktreesLater();
      });
    worktreeCloses.set(root, work);
    return work;
  }
  async function dropWorktrees(turnId?: string) {
    let completed = true;
    for (const [id, root] of [...worktrees])
      if (turnId === undefined || root.turnId === turnId) {
        worktrees.delete(id);
        completed = (await retireWorktree(root.capture)) && completed;
      }
    return completed;
  }
  let tail: Promise<unknown> = Promise.resolve();
  type QueueAhead = NonNullable<
    import("@schlessera/brain-ui-sdk/protocol").ActivityTurnSubPhase["queueAhead"]
  >;
  type QueueKind = QueueAhead["kinds"][number];
  const pendingOperations = new Set<{ kind: QueueKind }>();
  function serialize<T>(
    kind: QueueKind,
    operation: () => Promise<T>,
    waited?: ReturnType<PhaseTimer>,
  ): Promise<T> {
    const snapshot: QueueAhead | undefined = waited?.annotate
      ? { count: pendingOperations.size, kinds: [] }
      : undefined;
    if (snapshot) {
      for (const ahead of pendingOperations) {
        if (snapshot.kinds.length === 8) break;
        snapshot.kinds.push(ahead.kind);
      }
    }
    const entry = { kind };
    pendingOperations.add(entry);
    const work = tail.then(async () => {
      try {
        return await operation();
      } finally {
        pendingOperations.delete(entry);
      }
    });
    tail = work.catch(() => {});
    if (snapshot) diagnostic(() => waited?.annotate?.({ queueAhead: snapshot }));
    return work;
  }
  /** A capacity refusal collects the oldest ended turn and retries, until none is left. */
  async function retain<T>(operation: () => Promise<T>): Promise<T> {
    await ready;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof JournalCapacityError) || !(await collectOne())) throw error;
      }
    }
  }
  const periodicObservers = new Set<{
    before(hold?: JournalHold): void;
    after(completed: boolean, hold?: JournalHold): void;
  }>();
  const evidence = new Map<
    string,
    {
      record: (hold: ActivityTurnHold) => void;
      inference: () => boolean;
      now: () => number | undefined;
    }
  >();
  let currentHold: JournalHold | undefined;
  const observers = new Set<
    (
      turnId: string,
      facts: {
        changedPaths: number;
        observedBytes: number;
        workspacePaths: number;
        checkoutBytes?: number;
        indexBytes?: number | null;
        partial: boolean;
        observationChangedPaths?: number;
        observationToolUseId?: string;
      },
    ) => void
  >();
  const pendingReadReleases = new Set<string>();
  const failures = new Map<string, string>();
  const failedAdmissions = new Set<string>();
  let scopeTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * Per-result schedule (#2834): calls of active turns whose results have not
   * arrived, and active turns that ran a call whose effects may outlast it.
   */
  const calls = new Map<
    string,
    { turnId: string; name: string | null; started: boolean; path?: ToolExecutionPath }
  >();
  const lasting = new Set<string>();
  const callKey = (turnId: string, toolUseId: string) => JSON.stringify([turnId, toolUseId]);
  let holds = 0;
  let observationFailures = 0;
  /** `trace` also times the hold itself; `lifecycle` sees every step but that one. */
  function held<T>(
    operation: (timing?: PhaseTimer) => Promise<T>,
    admission = false,
    trace?: PhaseTimer,
    lifecycle?: PhaseTimer,
    cause: {
      kind: ActivityTurnHold["cause"];
      turnId: string | null;
      toolUseId?: string;
      hold?: ActivityTurnHold;
      /** Whether nothing the other turns depend on is still unobserved, whatever a later step did. */
      observed?: () => boolean;
    } = { kind: "scope", turnId: null },
  ): Promise<T> {
    const holdId = cause.hold?.holdId ?? crypto.randomUUID();
    const interval: JournalHold = {
      records: new Map(),
      stoppedTurns: new Set(),
      paths: new Map(),
      inferenceInFlight: (id) => diagnostic(() => evidence.get(id)?.inference() ?? false) ?? null,
      participant(id) {
        const previous = interval.records.get(id);
        if (previous) return previous;
        const sink = evidence.get(id);
        if (!sink || (!active.has(id) && !(cause.kind === "begin" && cause.turnId === id))) return;
        const record: ActivityTurnHold =
          cause.hold && cause.turnId === id
            ? cause.hold
            : {
                holdId,
                cause: cause.kind,
                causeTurnId: cause.turnId === id ? id : null,
                ...(cause.turnId === id && cause.toolUseId ? { toolUseId: cause.toolUseId } : {}),
                requestedAt: diagnostic(sink.now) ?? Date.now(),
                stoppedAt: null,
                resumedAt: null,
                changedPaths: null,
                otherTurnsStopped: interval.stoppedTurns.size,
                inferenceInFlight: false,
              };
        interval.records.set(id, record);
        if (record !== cause.hold) diagnostic(() => sink.record(record));
        return record;
      },
    };
    for (const id of evidence.keys()) interval.participant(id);
    const timing = bothTimers(lifecycle, trace),
      hold = bothTimers(trace)?.("hold");
    const waited = timing?.("hold_wait");
    // Backend event emission is synchronous: establish the hold before yielding
    // or queueing so a provider cannot launch another tool past this boundary.
    const holders = [...periodicObservers];
    holds++;
    let acquired = 0;
    try {
      for (const holder of holders) {
        acquired++;
        holder.before(interval);
      }
    } catch (error) {
      holds--;
      for (const holder of holders.slice(0, acquired)) holder.after(false, interval);
      return Promise.reject(error);
    }
    return serialize(
      cause.kind,
      async () => {
        waited?.();
        currentHold = interval;
        let completed = false;
        const failedBefore = observationFailures;
        try {
          const result = await operation(timing);
          completed = true;
          return result;
        } finally {
          // A cancelled/refused new admission made no worker writes. Existing
          // participants resume when their shared observation itself succeeded,
          // even if reclaiming a superseded checkpoint failed. Neither does an
          // ended turn's refused terminal record: it concerns that turn alone (#4448).
          const safe =
            completed ||
            (admission && observationFailures === failedBefore) ||
            cause.observed?.() === true;
          holds--;
          for (const holder of holders) holder.after(safe, interval);
          currentHold = undefined;
          hold?.();
        }
      },
      waited,
    );
  }
  /** The turn is partial at once; its durable marker commits after. */
  async function fail(turnId: string, error: unknown, final = false) {
    const turn = active.get(turnId);
    if (turn?.finalCheckpoint) turn.finalCheckpoint.multipleFailures = true;
    else if (turn && final && error instanceof ChangingWorktreeCheckpoint)
      turn.finalCheckpoint = {
        changing: error.worktreeId,
        checkoutFailureHash: finalCheckoutFailures.get(error),
        multipleFailures: failures.has(turnId) || turn.restrictedCheckout === true,
      };
    const reason =
      error instanceof JournalCapacityError ? "journal_capacity" : "journal_unavailable";
    failures.set(turnId, reason);
    // Admission preallocates this fixed-size terminal slot. It never needs a
    // larger row when an observation has exhausted available capacity.
    try {
      await write([
        statement(
          "UPDATE turn_journal_turns SET state='partial',failure=? WHERE turn_id=?",
          reason.padEnd(64),
          turnId,
        ),
      ]);
    } catch {
      /* Busy storage remains recording on disk; restart marks it interrupted, never complete. */
    }
    publish(turnId);
  }
  async function releaseReads() {
    for (const id of pendingReadReleases) {
      await call("releaseRead", id);
      pendingReadReleases.delete(id);
    }
  }
  const releaseRead = (lease: string) =>
    call("releaseRead", lease).catch(() => {
      pendingReadReleases.add(lease);
    });

  const configurationPaths = (hash: string) => {
    const row = db
      .query("SELECT paths FROM turn_journal_configuration_sets WHERE hash=?")
      .get(hash) as { paths: string } | null;
    return row ? (JSON.parse(row.paths) as string[]) : undefined;
  };
  const configurationOf = (row: TurnRow) => recordedConfigurationSet(row, configurationPaths);

  // Only active turns use a cache. Historical reads retain the existing SQL
  // semantics; restart never trusts an in-memory aggregate.
  const counters = new Map<string, JournalObservationCounters>();
  function advanceCounters(turnId: string): JournalObservationCounters {
    let value = counters.get(turnId);
    if (!value) {
      value = new JournalObservationCounters();
      counters.set(turnId, value);
    }
    value.append(
      db
        .query(
          "SELECT sequence,path,before_json,after_json,class,overlaps FROM turn_journal_changes WHERE turn_id=? AND sequence>? ORDER BY sequence",
        )
        .all(turnId, value.sequence) as ChangeRow[],
    );
    return value;
  }
  /** What a summary is built from, read one turn at a time or many at once. */
  type SummaryFacts = {
    row: TurnRow;
    counts: {
      changedFiles: number;
      steeringFiles: number;
      keptFiles: number;
      sharedAttribution: number;
    };
    code: { n: number; damaged: number };
    checkpoint: TurnJournalSummary["checkpointFailure"];
    cost: { effective_cost_usd: number | null; pricing_estimate: number | null } | null;
    scope: { summary: string } | null;
    configuration: ReturnType<typeof configurationOf>;
  };
  const CHANGE_COUNTS = `count(DISTINCT path) AS changedFiles,count(DISTINCT CASE WHEN class='steering' THEN path END) AS steeringFiles,
      count(DISTINCT CASE WHEN ${KEPT_CHANGE} THEN path END) AS keptFiles,max(overlaps!='[]') AS sharedAttribution`;
  function state(turnId: string): TurnJournalSummary["state"] {
    const row = db
      .query("SELECT state,failure FROM turn_journal_turns WHERE turn_id=?")
      .get(turnId) as { state: TurnRow["state"]; failure: string } | null;
    if (!row) return "unknown";
    const partial =
      row.state !== "expired" &&
      (failures.has(turnId) || Boolean(row.failure.trim()) || row.state === "partial");
    return partial ? "partial" : row.state;
  }
  // Closing and replay must count the same missing observations, including
  // configuration imports and read-only checkout restrictions outside fail().
  // A managed checkout also records the final checkpoint itself under its root.
  function checkpointFailures(
    turns: Iterable<Pick<SummaryFacts, "row" | "configuration">>,
    hasCode: boolean,
  ) {
    const result = new Map<string, NonNullable<TurnJournalSummary["checkpointFailure"]>>();
    const candidates: { turnId: string; checkout: string }[] = [];
    const duplicates = new Map<string, string>();
    for (const { row, configuration } of turns) {
      // Expiry replaces the diagnostic with retained counts.
      if (row.state !== "partial" || row.ended_at === null || !row.summary) continue;
      const marker = diagnostic(
        () =>
          JSON.parse(row.summary!) as {
            changing?: unknown;
            multipleFailures?: unknown;
            checkoutFailureHash?: unknown;
          },
      );
      if (
        typeof marker?.changing !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          marker.changing,
        ) ||
        typeof marker.multipleFailures !== "boolean"
      )
        continue;
      const multipleFailures =
        marker.multipleFailures ||
        configuration.paths.length > 0 ||
        row.missing !== "[]" ||
        row.failure.trim() !== "journal_unavailable";
      if (marker.checkoutFailureHash !== undefined) {
        if (
          typeof marker.checkoutFailureHash !== "string" ||
          !/^[0-9a-f]{64}$/.test(marker.checkoutFailureHash)
        )
          continue;
        duplicates.set(row.turn_id, marker.checkoutFailureHash);
      }
      result.set(row.turn_id, {
        cause: "changing",
        phase: "final",
        turnId: row.turn_id,
        worktreeId: marker.changing,
        observedAt: row.ended_at,
        multipleFailures,
      });
      // A prior failure can settle the count, but cannot establish that the
      // checkout record supporting this diagnostic still exists.
      if (!multipleFailures || duplicates.has(row.turn_id))
        candidates.push({
          turnId: row.turn_id,
          checkout: referenceWorktreeJournalPath(marker.changing, ""),
        });
    }
    if (candidates.length) {
      // Recovery can replace the cause at the same checkout (for example
      // when quarantining a malformed receipt). Only an exact copy of the
      // original refusal is redundant. A legacy marker cannot vouch for it.
      const evidence = db
        .query(
          `WITH candidates AS (
           SELECT json_extract(value,'$.turnId') AS id,json_extract(value,'$.checkout') AS root FROM json_each(?)
         ) SELECT c.id,
           EXISTS (SELECT 1 FROM turn_journal_claude_memory WHERE turn_id=c.id AND state!='saved')
           ${hasCode ? "OR EXISTS (SELECT 1 FROM turn_journal_code_failures WHERE turn_id=c.id AND checkout!=c.root)" : ""} AS other,
           ${hasCode ? "(SELECT cause FROM turn_journal_code_failures WHERE turn_id=c.id AND checkout=c.root)" : "NULL"} AS same
         FROM candidates c`,
        )
        .all(JSON.stringify(candidates)) as { id: string; other: number; same: string | null }[];
      for (const { id, other, same } of evidence) {
        const original = duplicates.get(id);
        if (same === null && original !== undefined) result.delete(id);
        else if (
          other ||
          (same !== null && (typeof same !== "string" || checkoutFailureHash(same) !== original))
        )
          result.get(id)!.multipleFailures = true;
      }
    }
    return result;
  }
  function summary(turnId: string): TurnJournalSummary {
    const row = db
      .query("SELECT * FROM turn_journal_turns WHERE turn_id=?")
      .get(turnId) as TurnRow | null;
    if (!row) return summarize(null);
    const counts = {
      ...((active.has(turnId) ? advanceCounters(turnId).counts : undefined) ??
        (db
          .query(`SELECT ${CHANGE_COUNTS} FROM turn_journal_changes WHERE turn_id=?`)
          .get(DISPOSABLE_INDEX_PATHS, INDEX_PUBLICATION_COPY, turnId) as SummaryFacts["counts"])),
    };
    const hasCode = codeReceiptTablesExist(db);
    const code = active.has(turnId)
      ? // Damage is reported once the turn has ended.
        { n: totalsOf(turnId).receiptPaths, damaged: 0 }
      : hasCode
        ? (db
            .query(`SELECT ${CODE_RECEIPT_COUNTS} FROM turn_journal_code_receipts WHERE turn_id=?`)
            .get(turnId) as SummaryFacts["code"])
        : { n: 0, damaged: 0 };
    const cost = db
      .query("SELECT effective_cost_usd,pricing_estimate FROM activity_run_rollups WHERE run_id=?")
      .get(turnId) as SummaryFacts["cost"];
    const scope = db
      .query("SELECT summary FROM turn_scope WHERE turn_id=?")
      .get(turnId) as SummaryFacts["scope"];
    const turn = { row, configuration: configurationOf(row) };
    return summarize({
      ...turn,
      counts,
      code,
      checkpoint: checkpointFailures([turn], hasCode).get(turnId),
      cost,
      scope,
    });
  }
  /**
   * `summary` of many turns for history replay (#4800). An active turn keeps
   * the per-turn path and its in-memory counters; the ended turns are read
   * with one statement per kind over the whole list, and the schema is probed
   * once.
   */
  function summaries(turnIds: readonly string[]): Map<string, TurnJournalSummary> {
    const result = new Map<string, TurnJournalSummary>();
    const ended: string[] = [];
    for (const turnId of new Set(turnIds))
      if (active.has(turnId)) result.set(turnId, summary(turnId));
      else ended.push(turnId);
    if (!ended.length) return result;
    const ids = JSON.stringify(ended),
      listed = "IN (SELECT value FROM json_each(?))";
    const byTurn = <T extends { turn_id: string }>(rows: T[]) =>
      new Map(rows.map((row) => [row.turn_id, row]));
    const rows = db
      .query(`SELECT * FROM turn_journal_turns WHERE turn_id ${listed}`)
      .all(ids) as TurnRow[];
    const counts = byTurn(
      db
        .query(
          `SELECT turn_id,${CHANGE_COUNTS} FROM turn_journal_changes WHERE turn_id ${listed} GROUP BY turn_id`,
        )
        .all(DISPOSABLE_INDEX_PATHS, INDEX_PUBLICATION_COPY, ids) as (SummaryFacts["counts"] & {
        turn_id: string;
      })[],
    );
    const hasCode = codeReceiptTablesExist(db);
    const codeCounts = byTurn(
      hasCode
        ? (db
            .query(
              `SELECT turn_id,${CODE_RECEIPT_COUNTS} FROM turn_journal_code_receipts WHERE turn_id ${listed} GROUP BY turn_id`,
            )
            .all(ids) as (SummaryFacts["code"] & { turn_id: string })[])
        : [],
    );
    const costs = new Map(
      (
        db
          .query(
            `SELECT run_id,effective_cost_usd,pricing_estimate FROM activity_run_rollups WHERE run_id ${listed}`,
          )
          .all(ids) as (NonNullable<SummaryFacts["cost"]> & { run_id: string })[]
      ).map(({ run_id, ...cost }) => [run_id, cost]),
    );
    const scopes = byTurn(
      db.query(`SELECT turn_id,summary FROM turn_scope WHERE turn_id ${listed}`).all(ids) as {
        turn_id: string;
        summary: string;
      }[],
    );
    const hashes = [
      ...new Set(rows.flatMap((row) => (row.configuration_set ? [row.configuration_set] : []))),
    ];
    const sets = new Map(
      hashes.length
        ? (
            db
              .query(`SELECT hash,paths FROM turn_journal_configuration_sets WHERE hash ${listed}`)
              .all(JSON.stringify(hashes)) as { hash: string; paths: string }[]
          ).map((set) => [set.hash, JSON.parse(set.paths) as string[]])
        : [],
    );
    const turns = new Map(
      rows.map((row) => [
        row.turn_id,
        { row, configuration: recordedConfigurationSet(row, (hash) => sets.get(hash)) },
      ]),
    );
    const checkpoints = checkpointFailures(turns.values(), hasCode);
    for (const turnId of ended) {
      const turn = turns.get(turnId),
        count = counts.get(turnId);
      result.set(
        turnId,
        summarize(
          turn
            ? {
                ...turn,
                counts: count
                  ? {
                      changedFiles: count.changedFiles,
                      steeringFiles: count.steeringFiles,
                      keptFiles: count.keptFiles,
                      sharedAttribution: count.sharedAttribution,
                    }
                  : { changedFiles: 0, steeringFiles: 0, keptFiles: 0, sharedAttribution: 0 },
                code: codeCounts.get(turnId) ?? { n: 0, damaged: 0 },
                checkpoint: checkpoints.get(turnId),
                cost: costs.get(turnId) ?? null,
                scope: scopes.get(turnId) ?? null,
              }
            : null,
        ),
      );
    }
    return result;
  }
  function summarize(facts: SummaryFacts | null): TurnJournalSummary {
    if (!facts)
      return {
        state: "unknown",
        changedFiles: null,
        steeringFiles: null,
        keptFiles: null,
        costUsd: null,
        costIsEstimate: null,
        profile: null,
        actor: null,
        model: null,
        policyHash: null,
        sharedAttribution: false,
        observedAt: null,
      };
    const { row, counts, code, checkpoint, cost, scope, configuration } = facts;
    const retained =
      row.state === "expired" && row.summary
        ? (JSON.parse(row.summary) as {
            changedFiles: number;
            steeringFiles: number;
            keptFiles?: number | null;
            sharedAttribution: boolean;
          })
        : undefined;
    counts.changedFiles += code.n;
    counts.keptFiles += code.n;
    const partial =
      row.state !== "expired" &&
      (failures.has(row.turn_id) ||
        row.failure.trim() ||
        row.state === "partial" ||
        // A damaged receipt whose quarantine is still deferred (#4430).
        (row.ended_at !== null && code.damaged > 0));
    // Coverage is complete only for a set this turn actually recorded: a
    // legacy row without one never reads as complete (#3257).
    return {
      configurationCoverage: configuration.paths.length
        ? "incomplete"
        : configuration.recorded && !partial && row.state === "complete"
          ? "complete"
          : "unknown",
      ...(configuration.recorded && configuration.paths.length
        ? { configurationCoverageSet: configuration.hash }
        : {}),
      ...(scope ? { scope: JSON.parse(scope.summary) } : {}),
      ...(checkpoint ? { checkpointFailure: checkpoint } : {}),
      state: partial ? "partial" : row.state,
      changedFiles:
        retained?.changedFiles ?? (partial && !counts.changedFiles ? null : counts.changedFiles),
      steeringFiles:
        retained?.steeringFiles ?? (partial && !counts.changedFiles ? null : counts.steeringFiles),
      // A retained summary from before keptFiles existed stays unknown; its changes are gone.
      keptFiles: retained
        ? (retained.keptFiles ?? null)
        : partial && !counts.changedFiles
          ? null
          : counts.keptFiles,
      sharedAttribution: retained?.sharedAttribution ?? Boolean(counts.sharedAttribution),
      costUsd: cost?.effective_cost_usd ?? null,
      costIsEstimate: cost?.pricing_estimate == null ? null : Boolean(cost.pricing_estimate),
      profile: row.profile,
      actor: row.actor,
      kind: row.kind,
      ...(row.source_turn_id ? { sourceTurnId: row.source_turn_id } : {}),
      model: row.model,
      policyHash: row.policy_hash,
      observedAt: row.ended_at ?? row.started_at,
    };
  }
  function publish(turnId: string) {
    const row = db
      .query("SELECT session_id FROM turn_journal_turns WHERE turn_id=?")
      .get(turnId) as { session_id: string | null } | null;
    if (row?.session_id) options.changed?.(turnId, row.session_id, summary(turnId));
  }
  async function collectObjects() {
    await releaseReads();
    await call("collectObjects");
  }
  async function expire(turnId: string, removeSummary = false) {
    // A drained owner effect keeps its source and idempotency receipt until
    // completion; a dead owner is marked unknown by startup recovery above.
    if (
      codeReceiptTablesExist(db) &&
      db
        .query("SELECT 1 FROM turn_journal_code_reverts WHERE turn_id=? AND state='applying'")
        .get(turnId)
    )
      return;
    // Retention deletes the whole turn and does not need to parse its raw receipts.
    const before = removeSummary ? undefined : summary(turnId);
    await write([
      ...(codeReceiptTablesExist(db)
        ? [
            statement("DELETE FROM turn_journal_code_failures WHERE turn_id=?", turnId),
            statement("DELETE FROM turn_journal_code_receipts WHERE turn_id=?", turnId),
          ]
        : []),
      ...(db.query("SELECT 1 FROM journal.sqlite_schema WHERE name='turn_journal_path_peers'").get()
        ? [
            statement("DELETE FROM turn_journal_path_peers WHERE turn_id=?", turnId),
            statement("DELETE FROM turn_journal_path_conflicts WHERE turn_id=?", turnId),
          ]
        : []),
      statement("DELETE FROM turn_journal_changes WHERE turn_id=?", turnId),
      statement("DELETE FROM turn_journal_claude_memory WHERE turn_id=?", turnId),
      statement("DELETE FROM turn_journal_manifests WHERE turn_id=?", turnId),
      statement("DELETE FROM turn_journal_object_refs WHERE turn_id=?", turnId),
      removeSummary
        ? statement(
            "DELETE FROM turn_journal_turns WHERE turn_id=? AND ended_at IS NOT NULL",
            turnId,
          )
        : statement(
            "UPDATE turn_journal_turns SET state='expired',summary=? WHERE turn_id=? AND ended_at IS NOT NULL",
            JSON.stringify({
              changedFiles: before?.changedFiles,
              steeringFiles: before?.steeringFiles,
              keptFiles: before?.keptFiles,
              sharedAttribution: before?.sharedAttribution,
            }),
            turnId,
          ),
    ]);
    failures.delete(turnId);
    counters.delete(turnId);
    await forgetRefusals(turnId);
    await collectObjects();
    publish(turnId);
  }
  /** Turns that ended more than the retention period ago. */
  async function expireBacklog() {
    const expired = db
      .query("SELECT turn_id FROM turn_journal_turns WHERE ended_at IS NOT NULL AND ended_at<?")
      .all(now() - RETENTION_MS) as { turn_id: string }[];
    for (const row of expired) await expire(row.turn_id, true);
  }
  /**
   * The admission's own preparation, run while no turn is active (#3355). With
   * no active turn an observation attributes nothing and retains no content:
   * it only advances the observed root, as the next admission's would. It
   * protects no turn, so it takes no worker hold, and a failure is left for
   * that admission to meet again.
   */
  let maintaining: Promise<void> | undefined,
    idleTimer: ReturnType<typeof setInterval> | undefined,
    closing = false;
  // Closing aborts an idle pass's native work rather than waiting for it to
  // finish, then waits only for the pass to release the checkpoint it took,
  // so no lease outlives the journal.
  const shutdown = new AbortController();
  async function scrub(): Promise<JournalScrubResult> {
    // The principal its runs are attributed to, resolved without writing the
    // read-only app connection (#5507). A failure here has no span to carry
    // it, so the log records it, and the pass fails as any other scrub does.
    let principal: Awaited<ReturnType<typeof scheduledJobsPrincipalThroughWrites>>;
    try {
      principal = await scheduledJobsPrincipalThroughWrites(db);
    } catch (error) {
      options.log?.emit({
        severityText: "WARN",
        body: "Journal maintenance scrub failed",
        attributes: {
          site: "journal.scrub.principal",
          at: now(),
          errorClass: error instanceof Error ? error.name : "Error",
          message: String(error).slice(0, 2000),
        },
      });
      throw error;
    }
    const span = startCronSpan(db, cleanupActivity, "journal-scrub", undefined, principal);
    try {
      const result =
        active.size || holds
          ? {
              state: "skipped" as const,
              reason: "journal_busy" as const,
              listed: 0,
              unaccounted: 0,
              unaccountedBytes: 0,
              corrupt: 0,
              corruptBytes: 0,
              quarantined: 0,
              quarantinedBytes: 0,
              pending: 0,
              pendingBytes: 0,
            }
          : await call("scrubObjects");
      await cleanupActivity.appendEvent(span.rootSpanId, "journal_scrub", result);
      await cleanupActivity.endSpan(span.rootSpanId, {
        outcome: "success",
        attrs: { "maintenance.journal_scrub": JSON.stringify(result) },
      });
      await cleanupActivity.rollupRun(span.runId);
      options.log?.emit({
        severityText: journalScrubSeverity(result),
        body: "Journal maintenance scrub",
        attributes: { "maintenance.journal_scrub": JSON.stringify(result) },
      });
      return result;
    } catch (error) {
      const cause = {
        site: "journal.scrub",
        at: now(),
        errorClass: error instanceof Error ? error.name : "Error",
        message: String(error).slice(0, 2000),
      };
      await cleanupActivity.appendEvent(span.rootSpanId, "journal_scrub_failed", cause);
      await cleanupActivity.endSpan(span.rootSpanId, { outcome: "error", reason: cause.message });
      await cleanupActivity.rollupRun(span.runId);
      options.log?.emit({
        severityText: "WARN",
        body: "Journal maintenance scrub failed",
        attributes: cause,
      });
      throw error;
    }
  }
  function maintain(): Promise<void> {
    if (closing) return Promise.resolve();
    if (active.size || holds)
      return (maintaining ??= scrub()
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          maintaining = undefined;
        }));
    return (maintaining ??= serialize("refresh", async () => {
      if (closing || active.size) return;
      // Retry unresolved dead-producer barriers while idle, not on admission.
      // Refresh the authenticated status once the existing recovery path settles.
      recoveryStatus = await call("recover");
      await retryFinishes();
      await retryRecoveryNotice();
      if (deferredRecovery.size)
        await recoverRows("turn-journal.maintain").then(
          (ended) => ended.forEach(publish),
          (error) => warn("Deferred journal recovery failed", { "error.message": String(error) }),
        );
      await scrub().catch(() => {});
      if (active.size) return;
      await capture.initialize(shutdown.signal, { workspaces: false });
      await observe(false, undefined, shutdown.signal);
      await expireBacklog();
    })
      .catch(() => {})
      .finally(() => {
        maintaining = undefined;
      }));
  }
  if (options.idleObservationMs !== undefined) {
    const interval = options.idleObservationMs;
    void ready.then(
      () => {
        if (closing) return;
        void maintain();
        idleTimer = setInterval(() => {
          void maintain();
        }, interval);
        idleTimer.unref?.();
      },
      () => {},
    );
  }
  async function collectOne(): Promise<boolean> {
    const row = db
      .query(
        `SELECT turn_id,state FROM turn_journal_turns t WHERE ended_at IS NOT NULL ${codeReceiptTablesExist(db) ? "AND NOT EXISTS (SELECT 1 FROM turn_journal_code_reverts r WHERE r.turn_id=t.turn_id AND r.state='applying')" : ""} ORDER BY (state='expired'),ended_at LIMIT 1`,
      )
      .get() as { turn_id: string; state: string } | null;
    if (!row) return false;
    await expire(row.turn_id, row.state === "expired");
    return true;
  }
  async function finalizeRefusedAdmission(turnId: string) {
    await retain(() =>
      write([
        // The preallocated terminal slot shrinks more than ended_at grows.
        // A refused worker made no changes, so initial-only CAS pins are unneeded.
        statement(
          "UPDATE turn_journal_turns SET state='partial',failure=?,ended_at=? WHERE turn_id=?",
          failures.get(turnId) ?? "journal_unavailable",
          now(),
          turnId,
        ),
        ...(codeReceiptTablesExist(db)
          ? [statement("DELETE FROM turn_journal_code_receipts WHERE turn_id=?", turnId)]
          : []),
        statement("DELETE FROM turn_journal_manifests WHERE turn_id=?", turnId),
        statement("DELETE FROM turn_journal_object_refs WHERE turn_id=?", turnId),
      ]),
    );
    failedAdmissions.delete(turnId);
    await collectObjects();
    publish(turnId);
  }
  /**
   * Turns whose terminal record storage refused. Their workers are gone and
   * their observation is over; only the record is missing, so it is retried
   * at the next admission, a repeated finish and idle maintenance (#4448).
   */
  type PendingFinish = {
    endedAt: number;
    checkpoint: NonNullable<ReturnType<typeof active.get>>["finalCheckpoint"];
  };
  const pendingFinishes = new Map<string, PendingFinish>();
  async function recordFinish(turnId: string, pending: PendingFinish) {
    const { endedAt, checkpoint } = pending;
    await write([
      ...(codeReceiptTablesExist(db)
        ? [
            ...quarantineReceipts(turnId, now(), "turn-journal.finish"),
            statement(
              "UPDATE turn_journal_code_receipts SET receipt=json_set(receipt,'$.state','partial') WHERE turn_id=? AND json_extract(receipt,'$.state')='recording'",
              turnId,
            ),
            statement(
              "UPDATE turn_journal_turns SET state='partial' WHERE turn_id=? AND EXISTS (SELECT 1 FROM turn_journal_code_failures WHERE turn_id=?)",
              turnId,
              turnId,
            ),
          ]
        : []),
      ...(failures.has(turnId)
        ? [
            statement(
              "UPDATE turn_journal_turns SET state='partial',failure=? WHERE turn_id=?",
              failures.get(turnId)!.padEnd(64),
              turnId,
            ),
          ]
        : []),
      statement(
        "UPDATE turn_journal_turns SET ended_at=?,failure=trim(failure),state=CASE WHEN state='partial' OR missing!='[]' THEN 'partial' ELSE 'complete' END WHERE turn_id=?",
        endedAt,
        turnId,
      ),
      statement("DELETE FROM turn_journal_manifests WHERE turn_id=?", turnId),
      statement(
        codeReceiptTablesExist(db)
          ? FINISH_REFERENCE_CLEANUP
          : FINISH_REFERENCE_CLEANUP_WITHOUT_CODE,
        turnId,
      ),
    ]);
    pendingFinishes.delete(turnId);
    // Keep the preallocated partial/ended marker independent of any
    // extra storage. A failed diagnostic write leaves the cause unknown.
    if (!checkpoint) return;
    // Losing independent detail later cannot make this a sole refusal.
    const retained = diagnostic(() => {
      const row = db
        .query("SELECT * FROM turn_journal_turns WHERE turn_id=?")
        .get(turnId) as TurnRow | null;
      if (!row) return;
      const turn = {
        row: { ...row, summary: JSON.stringify(checkpoint) },
        configuration: configurationOf(row),
      };
      const projected = checkpointFailures([turn], codeReceiptTablesExist(db)).get(turnId);
      if (projected)
        return JSON.stringify({ ...checkpoint, multipleFailures: projected.multipleFailures });
    });
    if (retained)
      await write([
        statement(
          "UPDATE turn_journal_turns SET summary=? WHERE turn_id=? AND state='partial' AND ended_at IS NOT NULL",
          retained,
          turnId,
        ),
      ]).catch(() => {});
  }
  /** Retry one refused terminal record, reclaiming older ended turns when capacity refused it. */
  async function retryFinish(turnId: string) {
    const pending = pendingFinishes.get(turnId);
    if (!pending) return;
    await retain(() => recordFinish(turnId, pending));
    await collectObjects();
    publish(turnId);
  }
  /** A record storage still refuses stays pending; it refuses neither an admission nor maintenance. */
  async function retryFinishes() {
    for (const turnId of [...pendingFinishes.keys()]) await retryFinish(turnId).catch(() => {});
  }
  const pin = (turnId: string, entry: JournalVersion | null): JournalStatement[] =>
    entry?.hash
      ? [
          statement(
            "INSERT OR IGNORE INTO turn_journal_object_refs VALUES (?,?)",
            turnId,
            entry.hash,
          ),
        ]
      : [];

  async function observe(
    userPolicy: boolean = false,
    timing?: PhaseTimer,
    signal?: AbortSignal,
    finishingTurn?: string,
  ): Promise<void> {
    const released = pendingReadReleases.size ? timing?.("observe_release_reads") : undefined;
    await releaseReads();
    released?.();
    const overlaps = [...active.keys()];
    const changedPaths = new Set<string>();
    const stopActive = async (error: unknown) => {
      const recorded: Promise<void>[] = [];
      for (const [id, turn] of active) {
        // One failed notification must not leave another participant running.
        // Existing partial slot remains authoritative if the marker cannot be recorded.
        recorded.push(fail(id, error).catch(() => {}));
        try {
          turn.stop(error instanceof Error ? error : new Error(String(error)));
        } catch {
          /* Continue stopping every participant. */
        }
      }
      await Promise.all(recorded);
    };
    let observation: Awaited<ReturnType<typeof capture.observe>>;
    try {
      observation = await capture.observe(
        new Map([...active].map(([id, turn]) => [id, turn.policy])),
        signal,
        timing,
      );
    } catch (error) {
      observationFailures++;
      const failure = storageError(error);
      await stopActive(failure);
      throw failure;
    }
    // Each managed worktree is observed through its own checkpoints, for the one turn that holds it.
    const separate: {
      worktreeId: string;
      turnId: string;
      observation: Awaited<ReturnType<typeof capture.observe>>;
    }[] = [];
    const separated = worktrees.size ? timing?.("observe_worktrees") : undefined;
    for (const [worktreeId, root] of [...worktrees]) {
      const holder = active.get(root.turnId);
      if (!holder) continue;
      try {
        separate.push({
          worktreeId,
          turnId: root.turnId,
          observation: await root.capture.observe(new Map([[root.turnId, root.policy]])),
        });
      } catch (error) {
        // Only the holding turn depends on this root: it stops, and its record stays partial.
        worktrees.delete(worktreeId);
        void tracked(retireWorktree(root.capture));
        const failure = storageError(error);
        const recorded = fail(root.turnId, error, root.turnId === finishingTurn).catch(() => {
          /* The partial slot remains authoritative. */
        });
        try {
          holder.stop(failure);
        } catch {
          /* Continue with the other participants. */
        }
        await recorded;
      }
    }
    separated?.();
    try {
      for (const changes of observation.changes.values())
        for (const item of changes) {
          if (identity(item.before) === identity(item.after)) continue;
          changedPaths.add(item.path);
        }
      for (const [turnId, turn] of active) {
        const steering = observation.steering.get(turnId)!;
        const worktree = separate
          .filter((root) => root.turnId === turnId)
          .flatMap((root) =>
            (root.observation.changes.get(turnId) ?? [])
              .filter((change) => identity(change.before) !== identity(change.after))
              .map((change) => ({
                path: referenceWorktreeJournalPath(root.worktreeId, change.path),
                scope: REFERENCE_WORKTREE_JOURNAL_SCOPE,
                before: version(change.before),
                after: version(change.after),
              })),
          );
        const unreadable = [
          ...observation.unreadable,
          ...separate
            .filter((root) => root.turnId === turnId)
            .flatMap((root) =>
              root.observation.unreadable.map((item) => ({
                ...item,
                path: referenceWorktreeJournalPath(
                  root.worktreeId,
                  item.path === "." ? "" : item.path,
                ),
              })),
            ),
        ];
        let step = timing?.("observe_record");
        turn.sequence = await retain(() =>
          call("recordObservation", {
            turnId,
            sequence: turn.sequence,
            at: now(),
            userPolicy,
            changed: (observation.changes.get(turnId) ?? [])
              .filter((item) => identity(item.before) !== identity(item.after))
              .map((item) => ({
                path: item.path,
                scope: item.after?.scope ?? item.before?.scope ?? "",
                before: version(item.before),
                after: version(item.after),
              })),
            steeringPaths: [...steering.paths].filter((path) => !turn.policy.excluded(path)),
            overlaps,
            pathObservers: Object.fromEntries(
              [...changedPaths].map((path) => [
                path,
                [...active].filter(([, peer]) => !peer.policy.excluded(path)).map(([id]) => id),
              ]),
            ),
            worktree,
            steeringUnavailable: [...steering.unavailable].filter(
              (path) => !turn.policy.excluded(path),
            ),
            steeringInventoried: steering.inventoried === true,
            unreadable: unreadable.filter((item) => !turn.policy.excluded(item.path)),
          }),
        );
        step?.();
        step = timing?.("observe_publish");
        publish(turnId);
        step?.();
        step = timing?.("observe_facts");
        const facts = { ...advanceCounters(turnId).facts };
        const code = totalsOf(turnId);
        const covered = [...checkouts.values()].filter(
          (root) => root.turnId === turnId && root.relative,
        );
        for (const change of observation.metadataChanges) {
          const root = covered.find((root) => isWithin(root.relative, change.path));
          if (!root || change.path.split("/").includes(".git")) continue;
          const before = root.files.get(change.path) ?? 0;
          const present =
            change.after &&
            ["file", "symlink"].includes(change.after.kind) &&
            (root.files.has(change.path) || !turn.policy.ignored(change.path));
          const after = present ? change.after!.bytes : 0;
          root.bytes += after - before;
          // Keep admitted names at zero after deletion: tracked ignored files
          // remain part of the checkout ceiling when recreated later.
          if (present || root.files.has(change.path)) root.files.set(change.path, after);
          if (change.before?.kind === "directory" && change.after?.kind === "directory") continue;
          if (
            change.before?.stamp === change.after?.stamp &&
            change.before?.kind === change.after?.kind
          )
            continue;
          code.observe(change.path, change.after?.kind === "file" ? change.after.bytes : undefined);
        }
        facts.observedBytes += code.observedBytes;
        facts.changedPaths += code.changedPaths;
        facts.workspacePaths += code.workspacePaths;
        for (const observer of observers)
          observer(turnId, {
            ...(currentHold?.records.get(turnId)?.toolUseId
              ? { observationToolUseId: currentHold.records.get(turnId)!.toolUseId }
              : {}),
            observationChangedPaths: new Set([
              ...changedPaths,
              ...worktree.map((item) => item.path),
            ]).size,
            ...facts,
            workspacePaths: turn.ordinaryWorkspaces ? 0 : facts.workspacePaths,
            checkoutBytes: Math.max(0, ...covered.map((root) => root.bytes)),
            indexBytes: observation.indexBytes,
            partial: summary(turnId).state === "partial",
          });
        step?.();
      }
      const committed = timing?.("observe_commit");
      await observation.commit();
      for (const root of separate) await root.observation.commit();
      diagnostic(() => {
        for (const [id, record] of currentHold?.records ?? []) {
          const paths = currentHold!.paths.get(id) ?? new Set<string>();
          for (const path of changedPaths) paths.add(path);
          for (const root of separate.filter((root) => root.turnId === id)) {
            for (const item of root.observation.changes.get(id) ?? []) {
              if (identity(item.before) !== identity(item.after))
                paths.add(referenceWorktreeJournalPath(root.worktreeId, item.path));
            }
          }
          currentHold!.paths.set(id, paths);
          record.changedPaths = paths.size;
        }
      });
      committed?.();
    } catch (error) {
      observationFailures++;
      const failure = storageError(error);
      await stopActive(failure);
      await observation.abort().catch(() => {});
      for (const root of separate) await root.observation.abort().catch(() => {});
      throw failure;
    }
  }
  const journal = {
    /**
     * @internal Host scope monitor consumes this same observation window.
     * `changedPaths` counts every changed path; `workspacePaths` counts paths
     * exempted as an admitted workspace (#3793). Content created beneath an
     * absent optional area is ordinary content, so it receives no exemption.
     */
    scopeHold(
      turnId: string,
      toolUseId?: string,
      changedPaths: number | null = null,
    ): ActivityTurnHold | undefined {
      const sink = evidence.get(turnId);
      if (!sink || !active.has(turnId)) return;
      const record: ActivityTurnHold = {
        holdId: crypto.randomUUID(),
        cause: "scope",
        causeTurnId: turnId,
        requestedAt: diagnostic(sink.now) ?? Date.now(),
        ...(toolUseId ? { toolUseId } : {}),
        stoppedAt: null,
        resumedAt: null,
        changedPaths,
        otherTurnsStopped: 0,
        inferenceInFlight: false,
      };
      diagnostic(() => sink.record(record));
      return record;
    },
    /**
     * The time on the clock of this turn's own record (#4421): what its holds are
     * stamped with, so a wall-clock correction cannot move one outside the turn.
     */
    holdTime(turnId: string): number | null {
      const sink = evidence.get(turnId);
      return (sink && diagnostic(sink.now)) ?? null;
    },
    inferenceInFlight(turnId: string): boolean | null {
      return diagnostic(() => evidence.get(turnId)?.inference() ?? false) ?? null;
    },
    evidence(
      turnId: string,
      record?: (hold: ActivityTurnHold) => void,
      inference: () => boolean = () => false,
      now: () => number | undefined = Date.now,
    ) {
      if (record) evidence.set(turnId, { record, inference, now });
      else evidence.delete(turnId);
    },
    onObservation(
      observer: (
        turnId: string,
        facts: {
          changedPaths: number;
          observedBytes: number;
          workspacePaths: number;
          checkoutBytes?: number;
          indexBytes?: number | null;
          partial: boolean;
          observationChangedPaths?: number;
          observationToolUseId?: string;
        },
      ) => void,
      periodic?: {
        before(hold?: JournalHold): void;
        after(completed: boolean, hold?: JournalHold): void;
      },
    ) {
      observers.add(observer);
      if (periodic) periodicObservers.add(periodic);
      return () => {
        if (periodic) periodicObservers.delete(periodic);
        return observers.delete(observer);
      };
    },
    begin(
      turnId: string,
      metadata: {
        sessionId: string | null;
        actor: "interactive" | "voice" | "user";
        principalId?: string | null;
        model: string | null;
        profile: "strict" | "governed";
        policyHash: string | null;
        coveredPaths?: readonly string[];
        workspaceReadOnly?: boolean;
        workspacesWritable?: boolean;
        workspaceMissing?: boolean;
      },
      stop: (error: Error) => void,
      signal?: AbortSignal,
      /** Each step of the admission (#3355); a failed step is left unended. */ timing?: PhaseTimer,
    ) {
      return held(
        async (steps) => {
          signal?.throwIfAborted();
          let end = steps?.("initialize");
          try {
            await capture.initialize(signal, { workspaces: false });
          } catch (error) {
            if (signal?.aborted) throw error;
            throw storageError(error);
          }
          end?.();
          if (failedAdmissions.size) {
            end = steps?.("refused_admissions");
            for (const refused of failedAdmissions) await finalizeRefusedAdmission(refused);
            end?.();
          }
          if (pendingFinishes.size) {
            end = steps?.("refused_finishes");
            await retryFinishes();
            end?.();
          }
          end = steps?.("observe");
          await observe(false, steps);
          end?.();
          signal?.throwIfAborted();
          end = steps?.("expiry");
          await expireBacklog();
          end?.();
          end = steps?.("turn_insert");
          const recordedPrincipalId =
            typeof metadata.principalId === "string" && metadata.principalId.length > 0
              ? metadata.principalId
              : null;
          await retain(() =>
            write([
              statement(
                "INSERT INTO turn_journal_turns (turn_id,session_id,actor,principal_id,model,profile,policy_hash,pid,pid_start,started_at,state) VALUES (?,?,?,?,?,?,?,?,?,?,'recording') ON CONFLICT(turn_id) DO UPDATE SET started_at=excluded.started_at,principal_id=COALESCE(turn_journal_turns.principal_id,excluded.principal_id) WHERE turn_journal_turns.kind='revert' AND turn_journal_turns.ended_at IS NULL",
                turnId,
                metadata.sessionId,
                metadata.actor,
                recordedPrincipalId,
                metadata.model,
                metadata.profile,
                metadata.policyHash,
                SELF.pid,
                SELF.start,
                now(),
              ),
            ]),
          );
          end?.();
          try {
            end = steps?.("policy");
            const policy = await capture.policy(
              metadata.coveredPaths,
              {
                // Nothing beneath a refused checkout is ignored, so its coverage
                // stays complete. A turn with checkout receipts masks it as well.
                isolateCheckouts: true,
                workspaces: metadata.workspaceReadOnly !== true || metadata.actor === "user",
                ordinaryWorkspaces: metadata.workspaceMissing === true,
              },
              signal,
            );
            end?.();
            signal?.throwIfAborted();
            active.set(turnId, {
              policy,
              stop,
              sequence: 0,
              sessionId: metadata.sessionId,
              ordinaryWorkspaces: metadata.workspaceMissing === true,
            });
            if (
              options.codeChanges &&
              metadata.workspacesWritable === true &&
              !metadata.workspaceMissing &&
              metadata.actor !== "user"
            )
              await attachBrainCheckouts(turnId, signal);
            publish(turnId);
            if (!scopeTimer) {
              scopeTimer = setInterval(() => {
                void held(
                  (timing) => observe(false, timing),
                  false,
                  traceFor("periodic", null),
                  undefined,
                  { kind: "periodic", turnId: null },
                ).catch((error) => {
                  for (const [id, turn] of active) {
                    void fail(id, error).catch(() => {});
                    turn.stop(error instanceof Error ? error : new Error(String(error)));
                  }
                });
              }, 15_000);
              scopeTimer.unref?.();
            }
          } catch (error) {
            failures.set(
              turnId,
              error instanceof JournalCapacityError ? "journal_capacity" : "journal_unavailable",
            );
            active.delete(turnId);
            checkoutTotals.delete(turnId);
            for (const [key, root] of checkouts) if (root.turnId === turnId) checkouts.delete(key);
            failedAdmissions.add(turnId);
            try {
              await finalizeRefusedAdmission(turnId);
            } catch {
              /* finish/next admission retries without reviving the worker. */
            }
            publish(turnId);
            throw error instanceof JournalCapacityError ||
              error instanceof JournalStorageUnavailable
              ? error
              : Object.assign(
                  new JournalStorageUnavailable(
                    `native journal admission could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
                  ),
                  { cause: error },
                );
          }
        },
        true,
        traceFor("begin", turnId),
        timing,
        { kind: "begin", turnId },
      );
    },
    async bindSession(turnId: string, sessionId: string): Promise<void> {
      const turn = active.get(turnId);
      if (!turn) return;
      turn.sessionId = sessionId;
      await tracked(
        write([
          statement(
            "UPDATE turn_journal_turns SET session_id=? WHERE turn_id=?",
            sessionId,
            turnId,
          ),
        ]),
      );
      publish(turnId);
    },
    /**
     * Decided at once from the active turn's binding, so the caller adopts the
     * model before its next event; the record commits after every earlier write.
     */
    bindModel(turnId: string, sessionId: string | null, model: string): boolean {
      const turn = active.get(turnId);
      if (!model || !turn || turn.sessionId !== sessionId) return false;
      void tracked(call("bindModel", turnId, sessionId, model)).then(
        (bound) => {
          if (bound) publish(turnId);
        },
        () => {},
      );
      return true;
    },
    observe(cause?: {
      turnId: string;
      toolUseId?: string;
      hold?: ActivityTurnHold;
    }): Promise<void> {
      return held(() => observe(), false, undefined, undefined, {
        kind: "scope",
        turnId: cause?.turnId ?? null,
        ...(cause?.toolUseId ? { toolUseId: cause.toolUseId } : {}),
        ...(cause?.hold ? { hold: cause.hold } : {}),
      });
    },
    /**
     * @internal A call of an active turn started (`start`) or was described; only its
     * own ending settles it. A second start under a running call's identity,
     * or another name, makes that call unproven.
     */
    toolStarted(turnId: string, toolUseId: string, name: string, start: boolean): void {
      if (!active.has(turnId)) return;
      const key = callKey(turnId, toolUseId),
        call = calls.get(key);
      if (!call) {
        calls.set(key, { turnId, name, started: start });
        return;
      }
      if (call.name !== name || (start && call.started)) call.name = null;
      call.started ||= start;
    },
    /** @internal The backend's evidence of where the call actually ran (`StartTurnRequest.toolExecution`). */
    toolExecuted(turnId: string, toolUseId: string, path: ToolExecutionPath): void {
      const call = calls.get(callKey(turnId, toolUseId));
      if (call) call.path = call.path === undefined || call.path === path ? path : undefined;
    },
    /**
     * @internal A call's result: observed, unless the call is proven read-only, no
     * other call is still running and no active turn ran a call whose effects
     * may outlast it. A call that could write is observed after its own result.
     */
    toolEnded(turnId: string, toolUseId: string): Promise<void> {
      const key = callKey(turnId, toolUseId),
        call = calls.get(key);
      calls.delete(key);
      const effect = call ? toolObservation(call.name, call.path) : "unproven";
      if (effect === "unproven" && active.has(turnId)) lasting.add(turnId);
      if (effect === "read" && !lasting.size && !calls.size) return Promise.resolve();
      return held(
        (timing) => observe(false, timing),
        false,
        traceFor("tool", turnId, toolUseId),
        undefined,
        { kind: "tool", turnId, toolUseId },
      );
    },
    /**
     * Cover one managed worktree (#2430) for an active turn before any of its
     * workers can reach it: a baseline checkpoint and inventory of that root.
     */
    attachWorktree(turnId: string, worktreeId: string, signal?: AbortSignal): Promise<void> {
      return serialize("worktree", async () => {
        if (!options.referencePool)
          throw new JournalStorageUnavailable(
            "managed worktree coverage requires the reference pool",
          );
        if (!active.has(turnId) || failures.has(turnId))
          throw new JournalStorageUnavailable(
            "worktree coverage requires an active complete observation window",
          );
        const receiptHolder = [...checkouts.values()].find(
          (root) => root.checkout === referenceWorktreeJournalPath(worktreeId, ""),
        );
        if (receiptHolder) {
          if (receiptHolder.turnId === turnId) return;
          throw new JournalStorageUnavailable("another turn already observes this worktree");
        }
        const existing = worktrees.get(worktreeId);
        if (existing) {
          if (existing.turnId === turnId) return;
          throw new JournalStorageUnavailable("another turn already observes this worktree");
        }
        if (options.codeChanges) {
          const manager = referenceWorktreeJournalManager(
            options.referencePool,
            worktreeId,
            options.referenceCheckpoints,
          );
          await captureCheckout(
            turnId,
            referenceWorktreeJournalPath(worktreeId, ""),
            manager,
            "",
            signal,
          );
          return;
        }
        const root = createNativeJournalCapture(
          referenceWorktreeJournalManager(
            options.referencePool,
            worktreeId,
            options.referenceCheckpoints,
          ),
          (source, bytes, signal) =>
            retain(() => objects.putFileAsync(source, bytes, signal, [turnId])),
          {},
          readIdentity,
          { steering: false, index: false },
          releaseFailed,
        );
        try {
          await root.initialize(signal);
          const policy = await root.policy([], {}, signal);
          signal?.throwIfAborted();
          worktrees.set(worktreeId, { turnId, capture: root, policy });
        } catch (error) {
          await retireWorktree(root);
          throw signal?.aborted ? error : storageError(error);
        }
      });
    },
    /** Release captures a held endpoint; turn end captures again after writers exit. */
    releaseWorktree(turnId: string, worktreeId: string): Promise<void> {
      if (!options.codeChanges) return Promise.resolve();
      return held(async () => {
        const checkout = referenceWorktreeJournalPath(worktreeId, "");
        const root = checkouts.get(checkoutKey(turnId, checkout));
        if (root) {
          try {
            await captureCheckout(turnId, checkout, root.manager, "");
          } catch (error) {
            await fail(turnId, error);
            // Stopping the turn is the narrowest restriction that holds. Its
            // running workers were launched with this worktree mounted
            // writable, no mask reaches a live mount, and nothing they write
            // after this failed endpoint would be recorded. Other turns and
            // the partial receipt are kept.
            try {
              active.get(turnId)?.stop(storageError(error));
            } catch {
              /* The partial cause remains durable. */
            }
          }
        }
      });
    },
    /** Worktrees an active turn's journal observes. */
    worktrees(turnId: string): string[] {
      return [...worktrees]
        .filter(([, root]) => root.turnId === turnId)
        .map(([id]) => id)
        .concat(
          [...checkouts.values()]
            .filter((root) => root.turnId === turnId && !root.relative)
            .map((root) => root.checkout.split("/")[2]!),
        );
    },
    isHeld(): boolean {
      return holds > 0;
    },
    /** Unresolved object verification from the most recent startup or idle recovery pass. */
    recoveryStatus(): JournalRecoveryStatus {
      return recoveryStatus;
    },
    /** Current retained charges, plus the durable historical cause even before any turn existed. */
    cleanupStatus() {
      const retained = capture.releases();
      for (const root of [...worktrees.values()]
        .map((root) => root.capture)
        .concat([...retiredWorktrees])) {
        const other = root.releases();
        retained.pending += other.pending;
        retained.failed += other.failed;
        retained.retainedBytes += other.retainedBytes;
      }
      for (const checkpoint of pendingCodeCheckpoints.values())
        retained[checkpoint.state === "failed" ? "failed" : "pending"]++;
      return {
        retained,
        lastFailure: getSetting<unknown>(db, "journal.cleanup.lastFailure", null),
      };
    },
    /** @internal Settles once every previous checkpoint handed to release so far has been attempted (#2872). */
    async releasesSettled(): Promise<void> {
      await worktreeRetry;
      await capture.releasesSettled();
      for (const root of worktrees.values()) await root.capture.releasesSettled();
      for (const root of retiredWorktrees) await root.releasesSettled();
    },
    async idle(): Promise<void> {
      await untilStable(() => tail);
      // Background worktree cleanup (#3825) is not awaited here: every turn's
      // host effects wait on idle(), and one ended turn's slow release must not
      // delay them. releasesSettled() waits for it.
      await Promise.allSettled([...unserialized]);
    },
    /** Settles once startup recovery has run; rejects with its refusal. */
    ready,
    /** @internal Only the authenticated history service selects generated sibling coverage. */
    coverPaths(turnId: string, paths: readonly string[]): void {
      const turn = active.get(turnId);
      if (!turn)
        throw new JournalStorageUnavailable(
          "history coverage requires an active observation window",
        );
      turn.policy.cover(paths);
    },
    /** Host Settings audit identity is retained by its durable operation store.
     * Observe user policy changes across existing turns without minting a turn. */
    observeSettingsPolicy(
      _operationId: string,
      operation: (publish?: (write: () => void) => Promise<void>) => void | Promise<void>,
    ): Promise<void> {
      return held(async () => {
        await observe();
        let open = true,
          publication: Promise<void> | undefined;
        try {
          await operation((write) => {
            if (!open || publication)
              throw new JournalStorageUnavailable(
                "Settings publication window is no longer available",
              );
            publication = (async () => {
              // Metadata waits are not approved writes. Attribute their changes
              // before entering the synchronous descriptor publication boundary.
              await observe();
              if (!open) throw new JournalStorageUnavailable("Settings publication window ended");
              let completed = false;
              try {
                write();
                completed = true;
              } finally {
                await observe(completed);
              }
            })();
            void publication.catch(() => {});
            return publication;
          });
          await publication;
        } finally {
          open = false;
          await publication?.catch(() => {});
          await observe();
        }
      });
    },
    /** The caller retains approval/current-principal authority; this never revives a completed turn. */
    observeUserPolicy(turnId: string, approvedWrite: () => void): Promise<void> {
      return held(
        async () => {
          if (!active.has(turnId) || summary(turnId).state !== "recording")
            throw new JournalStorageUnavailable(
              "approved policy write requires an active complete observation window",
            );
          await observe();
          if (summary(turnId).state !== "recording")
            throw new JournalStorageUnavailable(
              "policy observation became incomplete before the approved write",
            );
          let completed = false;
          try {
            approvedWrite();
            completed = true;
          } finally {
            await observe(completed);
          }
        },
        false,
        undefined,
        undefined,
        { kind: "scope", turnId },
      );
    },
    finish(turnId: string, lifecycle?: PhaseTimer) {
      let observed = false;
      return held(
        async (timing) => {
          if (!active.has(turnId)) {
            // Nothing is left to observe: only this turn's own record can be refused.
            observed = true;
            if (failedAdmissions.has(turnId)) await finalizeRefusedAdmission(turnId);
            else await retryFinish(turnId);
            return;
          }
          try {
            const end = bothTimers(lifecycle)?.("final_observation");
            for (const root of [...checkouts.values()].filter((root) => root.turnId === turnId)) {
              try {
                await captureCheckout(
                  turnId,
                  root.checkout,
                  root.manager,
                  root.relative,
                  undefined,
                  true,
                );
              } catch (error) {
                await fail(turnId, error, true);
              }
            }
            // A checkout-local capture failure must not discard final note versions
            // or another checkout's independently recoverable endpoint. A successful
            // shared observation must resume other turns' held workers.
            await observe(false, timing, undefined, turnId);
            observed = true;
            end?.();
          } catch (error) {
            await fail(turnId, error);
            throw error;
          } finally {
            for (const [key, root] of checkouts) if (root.turnId === turnId) checkouts.delete(key);
            const checkpoint = active.get(turnId)?.finalCheckpoint;
            active.delete(turnId);
            counters.delete(turnId);
            checkoutTotals.delete(turnId);
            lasting.delete(turnId);
            for (const [key, call] of calls) if (call.turnId === turnId) calls.delete(key);
            let step = [...worktrees.values()].some((root) => root.turnId === turnId)
              ? timing?.("finish_worktrees")
              : undefined;
            if (await dropWorktrees(turnId)) step?.();
            if (!active.size) {
              clearInterval(scopeTimer);
              scopeTimer = undefined;
            }
            step = timing?.("finish_record");
            const pending: PendingFinish = { endedAt: now(), checkpoint };
            await recordFinish(turnId, pending).catch(async (error) => {
              pendingFinishes.set(turnId, pending);
              await fail(turnId, error);
              throw error;
            });
            step?.();
            step = timing?.("finish_collect");
            await collectObjects();
            step?.();
            step = timing?.("finish_publish");
            publish(turnId);
            step?.();
          }
        },
        false,
        traceFor("finish", turnId),
        lifecycle,
        { kind: "finish", turnId, observed: () => observed },
      );
    },
    /** Ordinary current coverage only; never adds selected paths to ignored content. */
    removalCoverage(
      paths: readonly string[],
      signal?: AbortSignal,
      absent = false,
    ): Promise<boolean[]> {
      return held(async () => {
        if (paths.length > 32)
          throw new JournalStorageUnavailable("Too many selected attachments.");
        await capture.initialize(signal);
        await observe();
        signal?.throwIfAborted();
        const policy = await capture.policy();
        return paths.map((path) =>
          absent ? capture.allowed(path, policy) : capture.eligible(path, policy),
        );
      });
    },
    /** Targeted user removal retains its original before effects; no ignore/retention override. */
    retainBefore(
      turnId: string,
      path: string,
      signal?: AbortSignal,
    ): Promise<JournalVersion | null> {
      return held(
        async () => {
          const turn = active.get(turnId);
          if (!turn || summary(turnId).state !== "recording")
            throw new JournalStorageUnavailable(
              "A complete active journal is required before removal.",
            );
          const before = version(await capture.retainBefore(path, turn.policy, signal));
          if (
            !before ||
            before.ignored ||
            before.metadataOnly ||
            before.kind !== "file" ||
            !before.hash
          )
            return null;
          await write(pin(turnId, before));
          if (!objects.verify(before.hash, before.bytes))
            throw new JournalStorageUnavailable("The retained original could not be verified.");
          return before;
        },
        false,
        undefined,
        undefined,
        { kind: "scope", turnId },
      );
    },
    hasRetainedVersion(turnId: string, selected: JournalVersion): boolean {
      if (
        !selected.hash ||
        selected.ignored ||
        selected.metadataOnly ||
        selected.kind !== "file" ||
        ["unknown", "expired"].includes(summary(turnId).state)
      )
        return false;
      if (
        !db
          .query("SELECT 1 FROM turn_journal_object_refs WHERE turn_id=? AND hash=?")
          .get(turnId, selected.hash) ||
        db.query("SELECT 1 FROM turn_journal_object_quarantine WHERE hash=?").get(selected.hash)
      )
        return false;
      try {
        return objects.verify(selected.hash, selected.bytes);
      } catch {
        return false;
      }
    },
    /**
     * Validated copy-out is the only native source of an external destination.
     * Every retained object and record commits before `save()` runs. It takes
     * its turn beside observations: a save requested before `finish` is
     * recorded before the turn ends, and one requested after is refused unsaved.
     */
    persistClaudeMemory(
      turnId: string,
      change: {
        directory: string;
        note: string;
        before: Uint8Array | null;
        beforeMode: number;
        after: Uint8Array;
      } | null,
      save: () => void,
    ): Promise<void> {
      return serialize("memory", async () => {
        if (!active.has(turnId))
          throw new JournalStorageUnavailable("memory persistence requires an active turn");
        const path = change ? `claude-memory://${change.note}` : "claude-memory://";
        try {
          if (!change)
            throw new JournalStorageUnavailable("native memory persistence could not be inspected");
          if (
            !change.note.endsWith(".md") ||
            /[\\/\u0000-\u001f\u007f]/u.test(change.note) ||
            [".", ".."].includes(change.note)
          )
            throw new Error("invalid memory note");
          const directory = realpathSync(change.directory),
            info = lstatSync(directory);
          if (
            directory !== change.directory ||
            !info.isDirectory() ||
            isWithin(options.brainPath, directory)
          )
            throw new Error("invalid external memory store");
          const retained = async (
            bytes: Uint8Array | null,
            mode: number,
          ): Promise<JournalVersion | null> =>
            bytes === null
              ? null
              : {
                  kind: "file",
                  mode,
                  bytes: bytes.length,
                  hash: await retain(() => objects.putBytes(bytes, [turnId])),
                  ignored: false,
                };
          const before = await retained(change.before, change.beforeMode);
          // Pin the first object before a second admission can collect under pressure.
          await retain(() => write(pin(turnId, before)));
          const after = await retained(change.after, 0o600);
          await retain(() => write(pin(turnId, after)));
          await retain(() =>
            write([
              statement(
                "INSERT OR REPLACE INTO turn_journal_claude_memory VALUES (?,?,?,?,?,?,?,?,?)",
                turnId,
                path,
                directory,
                String(info.dev),
                String(info.ino),
                change.note,
                before ? JSON.stringify(before) : null,
                JSON.stringify(after),
                "pending",
              ),
            ]),
          );
          save();
          await recordClaudeMemory(
            turnId,
            path,
            { directory, device: String(info.dev), inode: String(info.ino), note: change.note },
            before,
            after,
          );
        } catch (error) {
          // A note-specific refusal does not erase other successfully retained
          // changes. If even this bounded missing receipt cannot fit, use the
          // admission's preallocated partial terminal slot instead.
          try {
            if (!(await retain(() => call("markMemoryUnconfirmed", turnId, path)))) throw error;
            publish(turnId);
          } catch {
            await fail(turnId, error);
          }
          if (change) throw error;
        }
      });
    },
    /** @internal Reads only a durable host-created destination, never a requested path. */
    claudeMemoryTarget(turnId: string, path: string) {
      return db
        .query(
          "SELECT directory,device,inode,note FROM turn_journal_claude_memory WHERE turn_id=? AND path=?",
        )
        .get(turnId, path) as {
        directory: string;
        device: string;
        inode: string;
        note: string;
      } | null;
    },
    /**
     * @internal Record a successful native save or authenticated recovery with existing retained objects.
     * Takes its turn beside observations, so its sequence follows any committing one.
     */
    recordClaudeMemory(
      turnId: string,
      path: string,
      target: { directory: string; device: string; inode: string; note: string },
      before: JournalVersion | null,
      after: JournalVersion | null,
    ): Promise<void> {
      return serialize("memory", () => recordClaudeMemory(turnId, path, target, before, after));
    },
    /** All operation metadata uses the journal's existing physical allocation owner: one accounted write of these statements. */
    async writeOperation(statements: readonly JournalStatement[]): Promise<number[]> {
      const result = await call("operationStatements", [...statements]);
      // The statements are the caller's own, so any turn's receipts may be among them.
      for (const totals of checkoutTotals.values()) totals.invalidate();
      for (const row of result.turns) {
        if (row.reset) counters.delete(row.turn_id);
        const turn = active.get(row.turn_id);
        if (turn) {
          const last = db
            .query(
              "SELECT coalesce(max(sequence),0) AS sequence FROM turn_journal_changes WHERE turn_id=?",
            )
            .get(row.turn_id) as { sequence: number };
          turn.sequence = Math.max(turn.sequence, last.sequence);
          advanceCounters(row.turn_id);
        }
      }
      return result.changes;
    },
    async reserveRevert(
      turnId: string,
      sourceTurnId: string,
      versions: readonly (JournalVersion | null)[],
      principalId?: string | null,
    ): Promise<void> {
      const source = db
        .query(
          "SELECT * FROM turn_journal_turns WHERE turn_id=? AND ended_at IS NOT NULL AND state IN ('complete','partial')",
        )
        .get(sourceTurnId) as TurnRow | null;
      if (!source) throw new JournalStorageUnavailable("source journal is unavailable");
      const recordedPrincipalId =
        typeof principalId === "string" && principalId.length > 0 ? principalId : null;
      await write([
        statement(
          "INSERT INTO turn_journal_turns (turn_id,session_id,actor,principal_id,model,profile,policy_hash,pid,pid_start,started_at,state,kind,source_turn_id) VALUES (?,?,'user',?,NULL,?,?,?,?,?,'recording','revert',?)",
          turnId,
          source.session_id,
          recordedPrincipalId,
          source.profile,
          source.policy_hash,
          SELF.pid,
          SELF.start,
          now(),
          sourceTurnId,
        ),
        ...versions.flatMap((entry) => pin(turnId, entry)),
      ]);
    },
    async finishReserved(turnId: string): Promise<void> {
      if (active.has(turnId)) throw new Error("active revert must finish its observation");
      await write([
        statement(
          "UPDATE turn_journal_turns SET ended_at=?,state='partial',failure='revert_not_observed' WHERE turn_id=? AND ended_at IS NULL",
          now(),
          turnId,
        ),
        statement("DELETE FROM turn_journal_object_refs WHERE turn_id=?", turnId),
      ]);
      await collectObjects();
    },
    /** Acquire the read lease while the selected source still owns its original. */
    async withRetainedRemoval<T>(
      turnId: string,
      selected: JournalVersion,
      apply: (copy: (fd: number) => void) => T,
    ): Promise<T> {
      if (!selected.hash || selected.ignored || selected.metadataOnly || selected.kind !== "file")
        throw new JournalStorageUnavailable("retained original is unavailable");
      const lease = await call("openRead", selected.hash, turnId);
      try {
        return await objects.withVerifiedCopy(selected.hash, selected.bytes, apply);
      } finally {
        await releaseRead(lease);
      }
    },
    async withRetainedVersion<T>(
      selected: JournalVersion | null,
      apply: (copy: (fd: number) => void) => T,
    ): Promise<T> {
      if (!selected || selected.kind === "symlink") return apply(() => {});
      if (!selected.hash || selected.ignored || selected.metadataOnly || selected.kind !== "file")
        throw new JournalStorageUnavailable("retained version is unavailable");
      const lease = await call("openRead", selected.hash);
      try {
        return await objects.withVerifiedCopy(selected.hash, selected.bytes, apply);
      } finally {
        await releaseRead(lease);
      }
    },
    /** Host history only; the pack is leased for the entire isolated operation. */
    async withCodeEvidence<T>(
      sessionId: string,
      turnId: string,
      checkout: string,
      operation: (receipt: CodeChangeReceipt, pack: string) => Promise<T>,
    ): Promise<T> {
      if (
        !this.details(sessionId, turnId) ||
        ["unknown", "expired"].includes(summary(turnId).state)
      )
        throw new JournalStorageUnavailable("checkout receipt unavailable");
      if (!codeReceiptTablesExist(db))
        throw new JournalStorageUnavailable("checkout receipt unavailable");
      const row = db
        .query(
          `SELECT receipt,pack_hash,${USABLE_CODE_RECEIPT} AS usable FROM turn_journal_code_receipts WHERE turn_id=? AND checkout=?`,
        )
        .get(turnId, checkout) as { receipt: string; pack_hash: string; usable: number } | null;
      const receipt = row && usableReceipt(row);
      if (!receipt) throw new JournalStorageUnavailable("checkout receipt unavailable");
      const lease = await call("openRead", row.pack_hash, turnId);
      try {
        return await operation(receipt, await packBytes(row.pack_hash));
      } finally {
        await releaseRead(lease);
      }
    },
    async codePreview(sessionId: string, turnId: string, checkout: string) {
      return this.withCodeEvidence(sessionId, turnId, checkout, (receipt, pack) =>
        withCodeMaintenance((host) =>
          previewCodeChanges(options.brainPath, { ...receipt, pack }, host),
        ),
      );
    },
    summary,
    summaries,
    /**
     * The brain's current untraced configuration-input set (#3257): the one the
     * most recent complete turn recorded from a configuration inventory. A
     * partial, expired or still recording turn never replaces it, and neither
     * does a turn that changed nothing, whose capture took no inventory.
     */
    configurationCoverage(): ConfigurationCoverageRead {
      const row = db
        .query(`SELECT * FROM turn_journal_turns WHERE state='complete' AND ended_at IS NOT NULL AND trim(failure)=''
        AND ((configuration_set IS NOT NULL AND configuration_inventoried=1) OR steering_inventory_missing!='[]') ORDER BY ended_at DESC, rowid DESC LIMIT 1`)
        .get() as TurnRow | null;
      const configuration = row ? configurationOf(row) : undefined;
      if (!row || !configuration?.recorded) return { state: "unknown" };
      return {
        state: "known",
        hash: configuration.hash,
        paths: configuration.paths,
        count: configuration.paths.length,
        turnId: row.turn_id,
        observedAt: row.ended_at!,
      };
    },
    /** Checkout restrictions are turn-scoped, including before a new session is bound. */
    restrictedCheckouts(turnId: string): string[] {
      return codeReceiptTablesExist(db)
        ? (
            db
              .query(
                "SELECT checkout FROM turn_journal_code_failures WHERE turn_id=? ORDER BY checkout",
              )
              .all(turnId) as { checkout: string }[]
          ).map((row) => row.checkout)
        : [];
    },
    /** Every checkout some running turn sees masked now, for the owner's status. */
    runningRestrictedCheckouts(): string[] {
      const paths = [...active]
        .filter(([, turn]) => turn.restrictedCheckout)
        .flatMap(([turnId]) => this.restrictedCheckouts(turnId));
      return [...new Set(paths)].sort();
    },
    /** The principal recorded for this session turn, or null when absent or unattributed. */
    turnPrincipal(sessionId: string, turnId: string): string | null {
      const row = db
        .query("SELECT principal_id FROM turn_journal_turns WHERE turn_id=? AND session_id=?")
        .get(turnId, sessionId) as { principal_id: unknown } | null;
      return typeof row?.principal_id === "string" && row.principal_id.length > 0
        ? row.principal_id
        : null;
    },
    /** The chat a journaled turn ran in, or null when the journal holds none for it (#5948). */
    turnChat(turnId: string): string | null {
      const row = db
        .query("SELECT session_id FROM turn_journal_turns WHERE turn_id=?")
        .get(turnId) as { session_id: unknown } | null;
      return typeof row?.session_id === "string" && row.session_id.length > 0
        ? row.session_id
        : null;
    },
    details(sessionId: string, turnId: string): TurnJournalDetails | null {
      const row = db
        .query("SELECT * FROM turn_journal_turns WHERE turn_id=? AND session_id=?")
        .get(turnId, sessionId) as TurnRow | null;
      if (!row) return null;
      const recorded = db
        .query("SELECT * FROM turn_journal_changes WHERE turn_id=? ORDER BY sequence,path")
        .all(turnId) as ChangeRow[];
      const hasConflicts = db
        .query(
          "SELECT 1 FROM journal.sqlite_schema WHERE type='table' AND name='turn_journal_path_conflicts'",
        )
        .get();
      const boundaries = new Map(
        (hasConflicts
          ? (db
              .query("SELECT path,first_sequence FROM turn_journal_path_conflicts WHERE turn_id=?")
              .all(turnId) as { path: string; first_sequence: number }[])
          : []
        ).map((item) => [item.path, item.first_sequence]),
      );
      const newRowsFrom = new Map(
        (hasConflicts
          ? (db
              .query(
                "SELECT path,first_sequence FROM turn_journal_path_peers WHERE turn_id=? AND peer_id=?",
              )
              .all(turnId, turnId) as { path: string; first_sequence: number }[])
          : []
        ).map((item) => [item.path, item.first_sequence]),
      );
      const conflicts = new Map<string, JournalObservationReference[]>(),
        latest = new Map<string, number>();
      for (const item of recorded) {
        latest.set(item.path, item.sequence);
        const first = boundaries.get(item.path);
        if (first !== undefined && item.sequence >= first) {
          let refs = conflicts.get(item.path);
          if (!refs) {
            refs = [];
            conflicts.set(item.path, refs);
          }
          refs.push({ turnId, sequence: item.sequence, side: "after" });
        }
      }
      const changes = recorded.map((item) => {
        const stored = JSON.parse(item.conflict_observations) as JournalObservationReference[];
        const refs =
          item.sequence >= (newRowsFrom.get(item.path) ?? Infinity) && !stored.length
            ? (conflicts.get(item.path) ?? stored)
            : stored;
        return {
          sequence: item.sequence,
          path: item.path,
          scope: item.scope,
          class: item.class,
          actor: item.actor,
          before: presented(item.path, item.before_json),
          after: presented(item.path, item.after_json),
          overlappingTurnIds: JSON.parse(item.overlaps) as string[],
          ...(item.effective_taint === 1 || item.taint_source_event_id
            ? { tainted: true as const }
            : {}),
          ...(item.taint_source_event_id ? { taintSourceEventId: item.taint_source_event_id } : {}),
          ...(refs.length && !journalMetadataOnlyPath(item.path)
            ? {
                conflict: {
                  versions: refs,
                  latest: { turnId, sequence: latest.get(item.path)!, side: "after" as const },
                },
              }
            : {}),
        };
      });
      const failure = failures.get(turnId) ?? row.failure.trim();
      const outward = queryGovernanceEvents(db, {
        sessionId,
        turnId,
        kinds: ["outward_action"],
        limit: 1001,
      });
      const outwardActions: JournalOutwardAction[] = outward.slice(0, 1000).map((event) => ({
        id: event.id,
        at: event.at,
        tool: String(event.payload.tool),
        action: event.payload.action as JournalOutwardAction["action"],
        target: event.payload.target as string | null,
        decision: event.payload.decision as JournalOutwardAction["decision"],
        historyRewrite: event.payload.historyRewrite === true,
        revertible: false,
        ...(event.payload.google
          ? { google: event.payload.google as JournalOutwardAction["google"] }
          : {}),
      }));
      const google = queryGovernanceEvents(db, {
        sessionId,
        turnId,
        kinds: ["google_reversible_action"],
        limit: 1001,
      });
      const googleActions: JournalGoogleAction[] = google.slice(0, 1000).map((event) => ({
        id: event.id,
        at: event.at,
        callId: String(event.payload.callId),
        tool: String(event.payload.tool),
        operation: String(event.payload.operation),
        effect: "reversible",
        target: event.payload.target as string | null,
        tainted: event.payload.tainted === true,
        decision: event.payload.decision as JournalGoogleAction["decision"],
        admission: event.payload.admission as JournalGoogleAction["admission"],
        revertible: false,
        undoAvailable: false,
      }));
      const receipts = (
        codeReceiptTablesExist(db)
          ? (db
              .query(
                `SELECT checkout,receipt,${USABLE_CODE_RECEIPT} AS usable FROM turn_journal_code_receipts WHERE turn_id=? ORDER BY checkout`,
              )
              .all(turnId) as { checkout: string; receipt: string; usable: number }[])
          : []
      ).map((row) => ({ checkout: row.checkout, receipt: usableReceipt(row) }));
      const codeChanges = receipts.flatMap((item) => item.receipt ?? []);
      const parsedMissing = parseMissingObservations(row.missing);
      const missingEntries = parsedMissing.malformed
        ? [{ path: ".", reason: "missing_json_malformed" }]
        : parsedMissing.entries;
      const recordedFailures = new Map(
        codeReceiptTablesExist(db)
          ? (
              db
                .query("SELECT checkout,cause FROM turn_journal_code_failures WHERE turn_id=?")
                .all(turnId) as { checkout: string; cause: string }[]
            ).map((item) => [item.checkout, item.cause])
          : [],
      );
      return {
        turnId,
        sessionId,
        summary: summary(turnId),
        changes,
        ...(googleActions.length
          ? { googleActions, googleActionsTruncated: google.length > 1000 }
          : {}),
        ...(codeChanges.length ? { codeChanges } : {}),
        ...(outwardActions.length
          ? { outwardActions, outwardActionsTruncated: outward.length > 1000 }
          : {}),
        missing: [
          ...refusals()
            .filter((item) => item.turnId === turnId && !recordedFailures.has(item.checkout))
            .map((item) => ({
              path: item.checkout,
              reason: `code_capture_failed: ${item.message}`,
            })),
          ...receipts
            .filter((item) => !item.receipt)
            .map((item) => ({
              path: item.checkout,
              reason: `code_capture_failed: ${DAMAGED_CODE_RECEIPT}`,
            })),
          ...[...recordedFailures].map(([checkout, stored]) => {
            const cause = diagnostic(() => JSON.parse(stored) as { message?: unknown } | null);
            return {
              path: checkout,
              reason: `code_capture_failed: ${typeof cause?.message === "string" ? cause.message : "Retained checkout failure cause is unavailable."}`,
            };
          }),
          ...missingEntries,
          ...(
            db
              .query(
                "SELECT path FROM turn_journal_claude_memory WHERE turn_id=? AND state!='saved'",
              )
              .all(turnId) as { path: string }[]
          )
            .filter((item) => !missingEntries.some((missing) => missing.path === item.path))
            .map((item) => ({ path: item.path, reason: "memory_persistence_unconfirmed" })),
          ...configurationOf(row).paths.map((path) => ({
            path,
            reason: "configuration_inputs_not_fully_identified",
          })),
          ...(failure ? [{ path: ".", reason: failure }] : []),
        ],
      };
    },
    version(sessionId: string, turnId: string, sequence: number, side: "before" | "after") {
      const details = this.details(sessionId, turnId),
        change = details?.changes.find((item) => item.sequence === sequence);
      const selected = change?.[side];
      if (
        !selected?.hash ||
        selected.metadataOnly ||
        details?.summary.state === "expired" ||
        db.query("SELECT 1 FROM turn_journal_object_quarantine WHERE hash=?").get(selected.hash)
      )
        return null;
      return {
        selected,
        bytes: (maxBytes: number) => objects.read(selected.hash!, maxBytes),
        async stream() {
          const lease = await call("openRead", selected.hash!);
          const release = () => releaseRead(lease);
          try {
            return objects.stream(selected.hash!, release);
          } catch (error) {
            release();
            throw error;
          }
        },
      };
    },
    /** @internal Runs one idle maintenance pass now; settles once it has (#3355). */
    maintain,
    async close() {
      closing = true;
      clearInterval(idleTimer);
      shutdown.abort(new Error("turn journal closed"));
      clearTimeout(worktreeRetryTimer);
      worktreeRetryTimer = undefined;
      clearInterval(scopeTimer);
      try {
        await maintaining;
        await tail;
        await worktreeRetry;
        await Promise.allSettled([...unserialized]);
        await dropWorktrees();
        const failures: unknown[] = [];
        for (const [id, { manager }] of [...pendingCodeCheckpoints]) {
          try {
            await manager.release(id);
            pendingCodeCheckpoints.delete(id);
          } catch (error) {
            releaseFailed(error, id);
            failures.push(error);
          }
        }
        try {
          await capture.close();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length)
          throw new AggregateError(failures, "Journal checkpoint cleanup remains incomplete");
      } finally {
        await Promise.allSettled([...unserialized]);
        objects.close();
        await ledger.close();
        if (ownWriter) await writer.close();
      }
    },
  };
  TURN_JOURNAL_IDLE.set(
    journal,
    () => holds === 0 && pendingOperations.size === 0 && unserialized.size === 0,
  );
  TURN_JOURNAL_STATE.set(journal, state);
  return journal;
}

export type TurnJournal = ReturnType<typeof createTurnJournal>;

const TURN_JOURNAL_IDLE = new WeakMap<TurnJournal, () => boolean>();
const TURN_JOURNAL_STATE = new WeakMap<
  TurnJournal,
  (turnId: string) => TurnJournalSummary["state"]
>();

/**
 * Internal synchronous idle check for `afterHolds` (#6083), kept off the public
 * `TurnJournal` surface via a module-private WeakMap. Unknown/mock journals fail
 * closed (`false`) so they always run the full `idle()` wait path.
 */
export function isTurnJournalIdle(journal: TurnJournal): boolean {
  return TURN_JOURNAL_IDLE.get(journal)?.() ?? false;
}

/**
 * Internal lightweight state-only lookup on `turn_journal_turns` (#6205), kept
 * off the public `TurnJournal` surface via a module-private WeakMap. Falls back
 * to `journal.summary(turnId).state` for mock journals.
 */
export function turnJournalState(
  journal: Pick<TurnJournal, "summary">,
  turnId: string,
): TurnJournalSummary["state"] {
  const fast = TURN_JOURNAL_STATE.get(journal as TurnJournal);
  return fast ? fast(turnId) : journal.summary(turnId).state;
}
