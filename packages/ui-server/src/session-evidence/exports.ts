import type { SettingsPlaces } from "./settings-places.js";
import { randomBytes } from "node:crypto";
import { constants, ftruncateSync, writeSync } from "node:fs";
import { open, rename, type FileHandle } from "node:fs/promises";
import type {
  SessionExportLimits,
  SessionExportList,
  SessionExportRefusal,
  SessionExportRefusalCode,
  SessionExportSqlite,
  SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import {
  diskBytes,
  ExportLedger,
  ExportStoreUnavailable,
  type ExportRow,
} from "../db/export-ledger.js";
import { sqliteStatus } from "./capability.js";
import { EvidenceRefused } from "./outcome.js";
import { EXPORT_METADATA_BYTES, exportReservation } from "./policy.js";
import type { SessionExportSettings } from "../config/session-exports.js";
import { prepareEvidence, type EvidenceJob } from "./prepare.js";
import { validateEvidence } from "./validate.js";

const CHUNK_BYTES = 64 * 1024;
const RECLAIM_MS = 60_000;
/** How often a running job looks at its caller's rights and at its ledger row. */
const CHECK_MS = 100;
const EXPORT_ID = /^[0-9a-f]{32}$/;

export interface ExportClock {
  now(): number;
  /** Runs `work` once after `ms`. Returns its cancellation. */
  after(ms: number, work: () => void): () => void;
}

const realClock: ExportClock = {
  now: () => Date.now(),
  after(ms, work) {
    const timer = setTimeout(work, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** Why a started transfer ended before its last byte. Its reader's `read()` rejects with it. */
export class ExportTransferStopped extends Error {
  constructor(
    readonly code:
      | "cancelled"
      | "revoked"
      | "interrupted"
      | "artifact-lost"
      | "deadline"
      | "read-failed",
  ) {
    super(`session export transfer stopped: ${code}`);
  }
}

/** Who asks, and for which session. The host decides; nothing here trusts an id. */
export interface ExportRequester {
  readonly surface: "api" | "bridge";
  readonly principalId: string;
  readonly sessionId: string;
}

export interface SessionExportsOptions {
  /** The UI database's path. The store is the directory `<dbPath>.exports` beside it. */
  readonly dbPath: string;
  readonly settings: SessionExportSettings;
  /** Read again at the request, while preparing, before publication, and for every chunk sent. */
  readonly authorize: (requester: ExportRequester) => boolean;
  /** The backend that stored the session's transcript, or null when it is gone. */
  readonly backend: (
    sessionId: string,
  ) => Promise<Pick<AgentBackend, "id" | "openEvidence"> | null>;
  /** What startup found. The result of each export replaces it. */
  readonly sqlite: () => SessionExportSqlite;
  /** Where settings and logins are kept, for exclusion rule 2. */
  readonly settingsPlaces?: SettingsPlaces;
  readonly clock?: ExportClock;
  readonly prepare?: typeof prepareEvidence;
  readonly log?: (message: string) => void;
}

/** A named refusal of one request. Nothing was admitted, reserved or written. */
export interface ExportRefused {
  readonly refused: SessionExportRefusal;
}

export interface ExportTransfer {
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  /** 64 KiB at a time, and only when the reader asks. */
  readonly stream: ReadableStream<Uint8Array>;
}

interface Job {
  readonly id: string;
  readonly epoch: number;
  readonly requester: ExportRequester;
  readonly abort: AbortController;
  inspectedBytes: number;
  done: Promise<void>;
}

interface Transfer {
  readonly exportId: string;
  readonly requester: ExportRequester;
  stop(why: ExportTransferStopped["code"]): Promise<void>;
}

const refusal = (
  code: SessionExportRefusalCode,
  retry: boolean,
  details: Omit<SessionExportRefusal, "code" | "retry"> = {},
): SessionExportRefusal => ({ code, retry, ...details });

/**
 * The host's session exports: one preparation at a time, a bounded private
 * store of finished files, and a bounded number of downloads (#2777, epic
 * #1767). Both the HTTP routes and the agent bridge go through here, so they
 * share every limit.
 */
export class SessionExports {
  private readonly ledger: ExportLedger;
  private readonly clock: ExportClock;
  private readonly jobs = new Map<string, Job>();
  private readonly transfers = new Map<string, Transfer>();
  private stopTimer: (() => void) | undefined;
  private closed = false;
  private admissionSqlite: SessionExportSqlite | undefined;

  constructor(private readonly options: SessionExportsOptions) {
    const { dbPath, clock = realClock } = options;
    this.clock = clock;
    this.ledger = new ExportLedger(
      dbPath === "" || dbPath === ":memory:" ? null : `${dbPath}.exports`,
      newId(),
      (id) => this.jobs.has(id) || this.transfers.has(id),
      () => clock.now(),
    );
    // A store left by an earlier process is settled before anyone asks.
    this.sweep();
  }

  /** Whether this requester may export this session at all, now. */
  permits(requester: ExportRequester): boolean {
    return this.options.authorize(requester);
  }

  limits(): SessionExportLimits {
    const { policy, poolBytes, ttlMs, transfers } = this.options.settings;
    return {
      outputBytes: policy.outputBytes,
      sourceBytes: policy.sourceBytes,
      recordBytes: policy.recordBytes,
      ttlSeconds: ttlMs / 1_000,
      transfers,
      effectiveMaxSizeAllowances: Math.floor(poolBytes / exportReservation(policy)),
      sqlite: this.admissionSqlite ?? this.options.sqlite(),
    };
  }

  /**
   * Admits one export and returns while it is being prepared, or refuses by
   * name. The slot and the full output allowance are taken in one step,
   * before the backend is asked for anything.
   */
  start(requester: ExportRequester): SessionExportStatus | ExportRefused {
    if (!this.options.authorize(requester)) return { refused: refusal("not-permitted", false) };
    if (this.closed) return { refused: refusal("store-unavailable", true, { reason: "closing" }) };
    const { policy, poolBytes, ttlMs } = this.options.settings;
    const id = newId();
    try {
      const admission = this.ledger.admit({
        ...requester,
        id,
        reservation: exportReservation(policy),
        poolBytes,
        ttlMs,
        sourceLimit: policy.sourceBytes,
      });
      if (admission.kind === "busy") return { refused: refusal("preparation-busy", true) };
      if (admission.kind === "full")
        return {
          refused: refusal("artifact-capacity", true, {
            limitBytes: poolBytes,
            observedBytes: admission.heldBytes,
            ...(admission.freesAt === null ? {} : { freesAt: iso(admission.freesAt) }),
          }),
        };
      const job: Job = {
        id,
        epoch: admission.epoch,
        requester,
        abort: new AbortController(),
        inspectedBytes: 0,
        done: Promise.resolve(),
      };
      this.jobs.set(id, job);
      job.done = this.run(job);
      this.schedule();
      return this.describe(this.ledger.get(id)!);
    } catch (error) {
      const refused = this.storeRefusal(error);
      this.jobs.get(id)?.abort.abort(refused);
      return { refused };
    }
  }

  /**
   * Admits one export and waits for its end: `ready`, or why not. The caller's
   * abort cancels it, so an export never outlives the turn that waits for it.
   */
  async prepare(
    requester: ExportRequester,
    signal: AbortSignal,
  ): Promise<SessionExportStatus | ExportRefused> {
    const cancelled = refusal("cancelled", true);
    if (signal.aborted) return { refused: cancelled };
    const started = this.start(requester);
    if ("refused" in started) return started;
    const job = this.jobs.get(started.id);
    const cancel = () => job?.abort.abort(cancelled);
    signal.addEventListener("abort", cancel);
    try {
      await job?.done;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    return this.status(requester, started.id) ?? { refused: refusal("revoked", false) };
  }

  /** This session's exports, newest first, and what a new one would be held to. */
  list(requester: ExportRequester): SessionExportList | ExportRefused {
    if (!this.permits(requester)) return { refused: refusal("not-permitted", false) };
    if (this.closed) return { refused: refusal("store-unavailable", true, { reason: "closing" }) };
    try {
      return {
        limits: this.limits(),
        exports: this.ledger
          .ofSession(requester.sessionId)
          .flatMap(({ id }) => this.ledger.get(id) ?? [])
          .map((row) => this.describe(row)),
      };
    } catch (error) {
      return { refused: this.storeRefusal(error) };
    }
  }

  /** Null: this requester has no such export. A guessed id looks the same as a missing one. */
  status(requester: ExportRequester, id: string): SessionExportStatus | ExportRefused | null {
    try {
      const row = this.find(requester, id);
      return row && this.describe(row);
    } catch (error) {
      return { refused: this.storeRefusal(error) };
    }
  }

  /** Cancels a running preparation or discards a finished export, and stops its downloads. */
  async cancel(
    requester: ExportRequester,
    id: string,
  ): Promise<SessionExportStatus | ExportRefused | null> {
    try {
      if (!this.find(requester, id)) return null;
      await this.end(id, "cancelled");
    } catch (error) {
      return { refused: this.storeRefusal(error) };
    }
    return this.status(requester, id);
  }

  /** Why a download would be refused now, or undefined when it would start. Takes no slot. */
  downloadable(requester: ExportRequester, id: string): SessionExportRefusal | undefined | null {
    try {
      const row = this.find(requester, id);
      if (!row) return null;
      const settled = this.unavailable(row);
      if (settled) return settled;
      return this.ledger.activeTransfers() < this.options.settings.transfers
        ? undefined
        : refusal("transfer-busy", true);
    } catch (error) {
      return this.storeRefusal(error);
    }
  }

  /** Admits one download of a finished export, or refuses it by name. */
  async open(
    requester: ExportRequester,
    id: string,
    signal?: AbortSignal,
  ): Promise<ExportTransfer | ExportRefused | null> {
    let row: ExportRow | null;
    const transferId = newId();
    try {
      row = this.find(requester, id);
      if (!row) return null;
      const settled = this.unavailable(row);
      if (settled) return { refused: settled };
      const admitted = this.ledger.startTransfer(
        transferId,
        id,
        requester.surface,
        this.options.settings.transfers,
      );
      if (admitted === "busy") return { refused: refusal("transfer-busy", true) };
      if (admitted === "gone")
        return {
          refused: this.unavailable(this.ledger.get(id) ?? row) ?? refusal("expired", false),
        };
    } catch (error) {
      return { refused: this.storeRefusal(error) };
    }
    return this.transfer(transferId, row, requester, signal);
  }

  /** Ends every preparation and download these principals started. */
  revoke(principalIds: Iterable<string>): void {
    const revoked = new Set(principalIds);
    for (const job of this.jobs.values())
      if (revoked.has(job.requester.principalId)) job.abort.abort(refusal("revoked", false));
    for (const transfer of this.transfers.values())
      if (revoked.has(transfer.requester.principalId)) void transfer.stop("revoked");
  }

  /** Removes a deleted chat's exports, finished or not. */
  async discardSession(sessionId: string): Promise<void> {
    try {
      for (const { id } of this.ledger.ofSession(sessionId)) await this.end(id, "cancelled");
    } catch (error) {
      this.report(error);
    }
  }

  /** Stops everything, waits for it, and leaves finished exports for the next start. */
  async close(): Promise<void> {
    this.closed = true;
    this.stopTimer?.();
    for (const job of this.jobs.values()) job.abort.abort(refusal("interrupted", true));
    await Promise.all([
      ...[...this.jobs.values()].map(({ done }) => done),
      ...[...this.transfers.values()].map((transfer) => transfer.stop("interrupted")),
    ]);
    this.ledger.close();
  }

  private find(requester: ExportRequester, id: string): ExportRow | null {
    if (!EXPORT_ID.test(id) || !this.options.authorize(requester)) return null;
    if (this.closed) throw new ExportStoreUnavailable("closing");
    const row = this.ledger.get(id);
    return row?.session_id === requester.sessionId ? row : null;
  }

  private async end(id: string, code: "cancelled"): Promise<void> {
    const outcome = refusal(code, true);
    const job = this.jobs.get(id);
    // First, so that the work stops even when the ledger cannot record it now.
    job?.abort.abort(outcome);
    this.ledger.end(id, "cancelled", outcome);
    await Promise.all([
      job?.done,
      ...[...this.transfers.values()]
        .filter(({ exportId }) => exportId === id)
        .map((transfer) => transfer.stop(code)),
    ]);
    this.ledger.reclaim();
  }

  /** Why a row cannot be downloaded, or undefined when it can. */
  private unavailable(row: ExportRow): SessionExportRefusal | undefined {
    if (this.expired(row)) return refusal("expired", false);
    if (row.state === "ready") return undefined;
    if (row.outcome) return row.outcome;
    return refusal("preparation-busy", true);
  }

  private expired(row: ExportRow): boolean {
    return (
      row.state === "expired" || (row.state === "ready" && row.expires_at! <= this.clock.now())
    );
  }

  private describe(row: ExportRow): SessionExportStatus {
    const preparing = row.state === "preparing" || row.state === "publishing";
    const transfer = this.ledger.latestTransfer(row.id);
    return {
      id: row.id,
      sessionId: row.session_id,
      surface: row.surface,
      state: preparing
        ? "preparing"
        : this.expired(row)
          ? "expired"
          : (row.state as SessionExportStatus["state"]),
      createdAt: iso(row.created_at),
      ...(preparing && {
        progress: {
          inspectedBytes: this.jobs.get(row.id)?.inspectedBytes ?? 0,
          limitBytes: row.source_limit,
        },
      }),
      ...(row.ready_at !== null && {
        artifact: {
          bytes: row.bytes!,
          sha256: row.sha256!,
          filename: filename(row),
          readyAt: iso(row.ready_at),
          expiresAt: iso(row.expires_at!),
          coverage: row.coverage!,
        },
      }),
      ...(row.outcome && { outcome: row.outcome }),
      ...(transfer && {
        transfer: {
          surface: transfer.surface,
          state: transfer.state,
          bytesSent: transfer.bytes_sent,
          startedAt: iso(transfer.started_at),
          ...(transfer.ended_at !== null && { endedAt: iso(transfer.ended_at) }),
        },
      }),
    };
  }

  /**
   * Whoever reads that a job is over may start the next one at once. So its
   * last commit comes after everything it still had to wait for, and nothing
   * runs between that commit and the slot being free.
   */
  private async run(job: Job): Promise<void> {
    try {
      const result = await this.publish(job);
      this.check(job);
      if (!this.ledger.ready(job.id, job.epoch, result)) throw lost();
    } catch (error) {
      const outcome = this.jobRefusal(job, error);
      try {
        this.ledger.end(
          job.id,
          outcome.code === "cancelled" ? "cancelled" : "refused",
          outcome,
          job.epoch,
        );
      } catch (failure) {
        this.report(failure);
      }
    } finally {
      this.jobs.delete(job.id);
      this.sweep();
    }
  }

  /**
   * Prepare, validate by reading the file back, then give it its final name.
   * `run` makes the row `ready` after that. A crash between any two steps
   * leaves a row that is not `ready`, and such a row is never promoted.
   */
  private async publish(job: Job): Promise<Parameters<ExportLedger["ready"]>[2]> {
    const { id, epoch, requester, abort } = job;
    const { policy, poolBytes } = this.options.settings;
    const { signal } = abort;
    const part = this.ledger.path(id, "part");
    // Everything above this line ran in the caller's turn; the work does not.
    await new Promise((resolve) => setImmediate(resolve));
    this.check(job);
    const backend = await this.options.backend(requester.sessionId);
    this.check(job);
    const file = await open(
      part,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      let checkedAt = performance.now();
      const evidence: EvidenceJob = {
        sessionId: requester.sessionId,
        backend: backend ?? { id: "unknown" },
        dbPath: this.options.dbPath,
        policy,
        settings: this.options.settingsPlaces,
        workspace: {
          path: this.ledger.path(id, "work"),
          grant: (bytes) => this.ledger.grant(id, epoch, bytes, poolBytes),
        },
        sink: fileSink(file),
        signal,
        onSqlite: (sqlite) => {
          this.admissionSqlite = sqliteStatus(sqlite, this.clock.now());
        },
        onProgress: (inspectedBytes) => {
          job.inspectedBytes = inspectedBytes;
          if (performance.now() - checkedAt < CHECK_MS) return;
          checkedAt = performance.now();
          this.check(job);
        },
      };
      const prepared = await (this.options.prepare ?? prepareEvidence)(evidence);
      await file.sync();
      const validated = await validateEvidence(readAll(file, signal), prepared);
      const validatedAt = this.clock.now();
      this.check(job);
      if (!this.ledger.publishing(id, epoch, validated)) throw lost();
      await rename(part, this.ledger.path(id, "jsonl"));
      await syncDirectory(this.ledger.directory!);
      const charged = diskBytes(await file.stat()) + EXPORT_METADATA_BYTES;
      if (!this.ledger.dropWorkspace(id)) throw new Error("the lookup file could not be removed");
      return { charged, validatedAt, coverage: prepared.coverage };
    } finally {
      await file.close();
    }
  }

  /** Throws when the job was stopped, its caller lost the right to it, or another process ended it. */
  private check(job: Job): void {
    job.abort.signal.throwIfAborted();
    if (!this.options.authorize(job.requester)) {
      job.abort.abort(refusal("revoked", false));
      job.abort.signal.throwIfAborted();
    }
    if (!this.ledger.owns(job.id, job.epoch)) throw lost();
  }

  private jobRefusal(job: Job, error: unknown): SessionExportRefusal {
    const { signal } = job.abort;
    // The abort says why; what broke because of it does not.
    if (signal.aborted) return signal.reason as SessionExportRefusal;
    if (error instanceof EvidenceRefused) return error.refusal;
    if (error instanceof ExportStoreUnavailable) return this.storeRefusal(error);
    if (isDiskFull(error)) return refusal("storage-full", true);
    this.report(error);
    return refusal("preparation-failed", true);
  }

  private async transfer(
    transferId: string,
    row: ExportRow,
    requester: ExportRequester,
    signal?: AbortSignal,
  ): Promise<ExportTransfer | ExportRefused> {
    const bytes = row.bytes!;
    let file: FileHandle | undefined,
      controller: ReadableStreamDefaultController<Uint8Array> | undefined,
      sent = 0,
      ended: Promise<void> | undefined;
    let clearDeadline = () => {};
    const finish = (state: "sent" | "incomplete", code?: ExportTransferStopped["code"]) =>
      (ended ??= (async () => {
        clearDeadline();
        signal?.removeEventListener("abort", disconnect);
        await file?.close().catch(() => {});
        this.transfers.delete(transferId);
        try {
          this.ledger.endTransfer(transferId, state, sent);
        } catch (error) {
          this.report(error);
        }
        if (code === "artifact-lost") this.lose(row.id);
        // Last: whoever reads that it stopped finds the slot free and the loss recorded.
        if (code) controller?.error(new ExportTransferStopped(code));
      })());
    const disconnect = () => void finish("incomplete", "cancelled");
    this.transfers.set(transferId, {
      exportId: row.id,
      requester,
      stop: (code) => finish("incomplete", code),
    });
    clearDeadline = this.clock.after(this.options.settings.transferMs, () => {
      void finish("incomplete", "deadline");
    });
    signal?.addEventListener("abort", disconnect);

    try {
      file = await open(
        this.ledger.path(row.id, "jsonl"),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const stats = await file.stat();
      if (!stats.isFile() || stats.nlink !== 1 || stats.size !== bytes) throw new ArtifactChanged();
    } catch (error) {
      await finish("incomplete");
      // Only a file that is gone or changed is lost. One that cannot be read now may be later.
      return { refused: isLost(error) ? this.lose(row.id) : this.storeRefusal(error) };
    }
    if (ended || signal?.aborted) {
      await finish("incomplete");
      await file.close().catch(() => {});
      return { refused: refusal("cancelled", true) };
    }

    const source = file,
      hash = new Bun.CryptoHasher("sha256");
    const pull = async (): Promise<void> => {
      if (ended) return;
      if (sent === bytes) {
        await finish("sent");
        return controller!.close();
      }
      if (!this.options.authorize(requester)) return finish("incomplete", "revoked");
      // Another process may have discarded it. Expiry alone does not stop a started download.
      const state = this.ledger.get(row.id)?.state;
      if (state !== "ready" && state !== "expired") return finish("incomplete", "cancelled");
      const chunk = new Uint8Array(Math.min(CHUNK_BYTES, bytes - sent));
      let filled = 0;
      while (filled < chunk.length) {
        const { bytesRead } = await source.read(
          chunk,
          filled,
          chunk.length - filled,
          sent + filled,
        );
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (ended) return;
      hash.update(chunk);
      // The last chunk goes out only if the file is still what was validated.
      if (filled < chunk.length || (sent + filled === bytes && hash.digest("hex") !== row.sha256)) {
        return finish("incomplete", "artifact-lost");
      }
      sent += filled;
      controller!.enqueue(chunk);
    };
    return {
      filename: filename(row),
      bytes,
      sha256: row.sha256!,
      stream: new ReadableStream<Uint8Array>(
        {
          start(created) {
            controller = created;
          },
          pull: () =>
            pull().catch((error: unknown) => {
              this.report(error);
              return finish("incomplete", "read-failed");
            }),
          cancel: () => finish("incomplete"),
        },
        { highWaterMark: 0 },
      ),
    };
  }

  /** The stored file is gone or changed: the export is over, by name. */
  private lose(id: string): SessionExportRefusal {
    const outcome = refusal("artifact-lost", true);
    try {
      this.ledger.end(id, "refused", outcome);
      this.ledger.reclaim();
    } catch (error) {
      this.report(error);
    }
    return outcome;
  }

  private storeRefusal(error: unknown): SessionExportRefusal {
    this.report(error);
    if (isDiskFull((error as { cause?: unknown } | null)?.cause))
      return refusal("storage-full", true);
    const reason = error instanceof ExportStoreUnavailable ? error.reason : "io";
    return refusal("store-unavailable", reason !== "no-database-file", { reason });
  }

  private report(error: unknown): void {
    this.options.log?.(
      `[session-export] ${error instanceof Error ? error.message : "unknown failure"}`,
    );
  }

  private sweep(): void {
    if (!this.ledger.exists) return;
    try {
      this.ledger.reclaim();
    } catch (error) {
      this.report(error);
    }
    this.schedule();
  }

  /** Only a server that has a store needs the timer. */
  private schedule(): void {
    if (this.closed || this.stopTimer || !this.ledger.exists) return;
    this.stopTimer = this.clock.after(RECLAIM_MS, () => {
      this.stopTimer = undefined;
      this.sweep();
    });
  }
}

const newId = (): string => randomBytes(16).toString("hex");
const iso = (at: number): string => new Date(at).toISOString();

function filename({ session_id: session, sha256 }: ExportRow): string {
  const short = session.replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  return `session-${short}-${sha256!.slice(0, 8)}.jsonl`;
}

class ArtifactChanged extends Error {}
/** Nothing has the export's name, or a link does (`O_NOFOLLOW`), or another file. */
const isLost = (error: unknown): boolean =>
  error instanceof ArtifactChanged ||
  /^(?:ENOENT|ELOOP)$/.test(String((error as { code?: unknown } | null)?.code));

const isDiskFull = (error: unknown): boolean =>
  /^(?:ENOSPC|EDQUOT|SQLITE_FULL)$/.test(
    String((error as { code?: unknown } | null | undefined)?.code),
  );

const lost = (): EvidenceRefused => new EvidenceRefused(refusal("interrupted", true));

function fileSink(file: FileHandle): EvidenceJob["sink"] {
  let at = 0;
  return {
    write(bytes) {
      for (let from = 0; from < bytes.length;)
        from += writeSync(file.fd, bytes, from, bytes.length - from, at + from);
      at += bytes.length;
    },
    truncate(length) {
      ftruncateSync(file.fd, length);
      at = length;
    },
  };
}

async function* readAll(file: FileHandle, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const buffer = new Uint8Array(CHUNK_BYTES);
  for (let at = 0; ;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, at);
    if (bytesRead === 0) return;
    at += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
