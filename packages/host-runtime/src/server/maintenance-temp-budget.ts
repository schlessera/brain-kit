/** Cross-process admission for maintenance temporary storage (#1708). */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import {
  alive,
  connect,
  directory,
  identity,
  ledgerFile,
  sharedState,
  type Entry,
} from "./maintenance-temp-ledger.js";
import { WorkerStateError } from "./worker-state-budget.js";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/internal/failure-classes";
import {
  mib,
  resolveMaintenanceTempLimits,
  type WorkerStateLimits,
} from "./worker-state-limits.js";
// Declared in the SDK, whose public types name them (#5256).
import type { MaintenanceTempDomain } from "@schlessera/brain-ui-sdk/internal";
export type { MaintenanceTempDomain } from "@schlessera/brain-ui-sdk/internal";

/**
 * What a reservation is for, recorded with it so a busy refusal names its
 * holders (#3461). A label only: no path, brain or process identity.
 */
export type MaintenanceTempKind = "index" | "scratch_query" | "git" | "sync" | "probe" | "command";
const KIND_LABELS: Record<MaintenanceTempKind, string> = {
  index: "index",
  scratch_query: "scratch query",
  git: "git",
  sync: "sync",
  probe: "probe",
  command: "command",
};
const kindLabel = (kind: string | null | undefined) =>
  kind && Object.hasOwn(KIND_LABELS, kind)
    ? KIND_LABELS[kind as MaintenanceTempKind]
    : "unlabelled";

// Keep this consumer-facing type here. The ledger's database type is Bun-only.
export interface MaintenanceTempReservation {
  readonly id: string;
  readonly directory: string;
  readonly statePath?: string;
  /** The bootstrap attaches its own PID before exec; no repository code has run. */
  release(): void;
}

/**
 * The server keeps each validated ledger open, so a reservation or release
 * is one commit, not an open, commit, checkpoint and close (#2789). Each use
 * validates the path again and reopens when it names another file.
 * Reservations bind live processes of this boot only: an OS crash ends every
 * owner, and the next boot prunes their rows by boot identity. So commits
 * need not reach the disk before admission returns (NORMAL); a process crash
 * still loses no committed reservation.
 */
const held = new Map<string, { db: Database; dev: number; ino: number }>();
function ledger(directoryPath: string, domain?: MaintenanceTempDomain): Database {
  const { file, node } = ledgerFile(directoryPath, domain);
  // An open handle outlives a revoked mode; reuse it only while a fresh open could succeed.
  accessSync(file, constants.R_OK | constants.W_OK);
  const cached = held.get(file);
  if (cached && cached.dev === node.dev && cached.ino === node.ino) return cached.db;
  if (cached) {
    held.delete(file);
    cached.db.close();
  }
  const db = connect(file);
  try {
    db.exec("PRAGMA synchronous=NORMAL");
  } catch (error) {
    db.close();
    throw error;
  }
  held.set(file, { db, dev: node.dev, ino: node.ino });
  return db;
}
function prune(db: Database): Entry[] {
  const entries = db.query("SELECT * FROM reservations").all() as Entry[];
  return entries.filter((entry) => {
    const workerAlive = entry.worker !== null && alive(entry.worker);
    if (!workerAlive && (entry.released || !alive(entry.owner))) {
      db.query("DELETE FROM reservations WHERE id = ?").run(entry.id);
      return false;
    }
    return true;
  });
}

/**
 * A maintenance-temp admission refusal: nothing ran. Its message and
 * `holders` name what holds the budget by kind only (#3461), and `freed()`
 * settles once this command's allowance would fit again, so an automatic
 * caller can keep its work pending instead of failing it.
 */
export class MaintenanceTempBusyError extends WorkerStateError {
  constructor(
    message: string,
    readonly holders: readonly string[],
    private readonly capacity: () => boolean,
  ) {
    super(FIRST_PARTY_FAILURE_CLASSES.worker_state_busy, message);
    this.name = "WorkerStateError";
  }
  /** Resolves when the budget can take this allowance again; rejects with the signal's reason. */
  freed(signal?: AbortSignal): Promise<void> {
    return waitFor(this.capacity, signal);
  }
  /**
   * A bounded `freed()` (#4079): true once the allowance would fit again,
   * false when `ms` passes first. Rejects with the signal's reason.
   */
  async freedWithin(ms: number, signal?: AbortSignal): Promise<boolean> {
    const bound = new AbortController();
    const timer = setTimeout(() => bound.abort(), Math.max(0, ms));
    try {
      await this.freed(signal ? AbortSignal.any([signal, bound.signal]) : bound.signal);
      return true;
    } catch (error) {
      if (bound.signal.aborted && !signal?.aborted) return false;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** In-process releases wake waiters at once; another process's release is found by the bounded recheck. */
const releaseWaiters = new Set<() => void>();
const RECHECK_MIN_MS = 250,
  RECHECK_MAX_MS = 2_000;
function waitFor(capacity: () => boolean, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = RECHECK_MIN_MS;
    const finish = (error?: unknown) => {
      releaseWaiters.delete(check);
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      if (error === undefined) resolve();
      else reject(error);
    };
    const aborted = () => finish(signal!.reason);
    const check = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      let fits: boolean;
      try {
        fits = capacity();
      } catch (error) {
        finish(error);
        return;
      }
      if (fits) {
        finish();
        return;
      }
      timer = setTimeout(check, delay);
      delay = Math.min(delay * 2, RECHECK_MAX_MS);
    };
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener("abort", aborted, { once: true });
    releaseWaiters.add(check);
    check();
  });
}
function holderSummary(entries: readonly Entry[]): string[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const label = kindLabel(entry.kind);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => (count === 1 ? label : `${label} ×${count}`));
}

/** Immediate atomic admission, shared by server, cron and recreated backends. */
export function reserveMaintenanceTemp(
  configured: WorkerStateLimits,
  domain?: MaintenanceTempDomain,
  kind: MaintenanceTempKind = "command",
): MaintenanceTempReservation {
  const limits = resolveMaintenanceTempLimits(configured);
  const shared = domain ? sharedState(domain) : undefined;
  const path = shared?.parent ?? directory();
  const selected = shared ? { statePath: shared.statePath } : undefined;
  const db = ledger(path, selected);
  const id = randomUUID();
  db.transaction(() => {
    const entries = prune(db);
    const held = entries.reduce((total, entry) => total + BigInt(entry.bytes), 0n);
    if (held + BigInt(limits.allowanceBytes) > BigInt(limits.budgetBytes)) {
      const holders = holderSummary(entries);
      throw new MaintenanceTempBusyError(
        `Maintenance temporary storage is busy: this command needs ${mib(limits.allowanceBytes)}, ` +
          `${entries.length} maintenance reservations hold ${mib(Number(held))} of the separate ${mib(limits.budgetBytes)} budget` +
          `${holders.length ? ` (held by: ${holders.join(", ")})` : ""}. ` +
          "Nothing ran. Retry after a maintenance command finishes; no agent runtime state was lost.",
        holders,
        () => {
          const db = ledger(path, selected);
          return db
            .transaction(() => {
              const current = prune(db).reduce((total, entry) => total + BigInt(entry.bytes), 0n);
              return current + BigInt(limits.allowanceBytes) <= BigInt(limits.budgetBytes);
            })
            .immediate();
        },
      );
    }
    db.query("INSERT INTO reservations (id, bytes, owner, kind) VALUES (?, ?, ?, ?)").run(
      id,
      limits.allowanceBytes,
      JSON.stringify(identity()),
      kind,
    );
  }).immediate();
  let released = false;
  return {
    id,
    directory: path,
    ...(selected ?? {}),
    release() {
      if (released) return;
      const db = ledger(path, selected);
      db.transaction(() => {
        db.query("UPDATE reservations SET released = 1 WHERE id = ?").run(id);
        prune(db);
      }).immediate();
      released = true;
      for (const wake of [...releaseWaiters]) wake();
    },
  };
}
