import type { SettingsPlaces } from "./settings-places.js";
import type { SessionExportCoverage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, EvidenceStream } from "@schlessera/brain-ui-sdk/server";
import {
  ActivityEvidence,
  type ActivityObserver,
  type SqliteCapability,
} from "../db/evidence-activity.js";
import { CallLookup, WorkspaceFull, type EvidenceWorkspace } from "../db/evidence-workspace.js";
import { ActivityPass } from "./activity-pass.js";
import { Coverage } from "./coverage.js";
import {
  Checkpoints,
  MemoryLedger,
  SLOT_BYTES,
  type CheckpointKind,
  type MemorySlot,
} from "./memory.js";
import { EvidenceRefused, refuse } from "./outcome.js";
import { PiBranchIndex } from "./pi-index.js";
import {
  EVIDENCE_EXCLUSIONS_VERSION,
  EVIDENCE_FORMAT_VERSION,
  type EvidencePolicy,
} from "./policy.js";
import { RecordWriter } from "./records.js";
import { TranscriptPass, type PassContext } from "./transcript-pass.js";
import { EvidenceWriter, type EvidenceSink } from "./writer.js";

/** The longest one job keeps the event loop before other work may run. */
const SLICE_MS = 12;

export interface EvidenceJob {
  readonly sessionId: string;
  readonly backend: Pick<AgentBackend, "id" | "openEvidence">;
  /** The app's own UI database, the one its Activity is written to. */
  readonly dbPath: string;
  readonly policy: EvidencePolicy;
  readonly workspace: EvidenceWorkspace;
  readonly sink: EvidenceSink;
  readonly signal: AbortSignal;
  /** Settings files of this host, for exclusion rule 2. */
  readonly settings?: SettingsPlaces;
  readonly onProgress?: (inspectedBytes: number) => void;
  /** What this export found of SQLite, also when it is refused for that. */
  readonly onSqlite?: (sqlite: SqliteCapability) => void;
}

/** Seams the resource proofs read and break. Production passes none. */
export interface EvidenceInstruments {
  readonly collect?: () => void;
  readonly onCheckpoint?: (kind: CheckpointKind) => void;
  readonly onMemory?: (
    phase: "transcript" | "activity",
    total: number,
    slots: ReadonlySet<MemorySlot>,
  ) => void;
  readonly activity?: ActivityObserver;
  readonly openActivity?: (dbPath: string, observer?: ActivityObserver) => ActivityEvidence;
}

export interface PreparedEvidence {
  readonly bytes: number;
  readonly records: number;
  readonly coverage: SessionExportCoverage;
  readonly sqlite: SqliteCapability;
  /** Disk granted to the lookup and paging cursor. */
  readonly workspaceBytes: number;
  readonly checkpointsMs: readonly number[];
}

/**
 * Writes one session's retained evidence to the sink, or refuses the whole
 * export by name (#2776, epic #1767). The order is the contract: the SQLite
 * capability is settled before any evidence is read; each source is read once;
 * the transcript buffer is gone before the Activity snapshot opens; and branch
 * membership and coverage come last, when they are known.
 *
 * The same stored bytes and Activity snapshot always give the same file.
 */
export async function prepareEvidence(
  job: EvidenceJob,
  instruments: EvidenceInstruments = {},
): Promise<PreparedEvidence> {
  const { signal, policy, workspace } = job;
  let opened: ActivityEvidence | undefined,
    stream: EvidenceStream | null | undefined,
    lookup: CallLookup | undefined;
  try {
    signal.throwIfAborted();
    const activity = openActivity(job, instruments);
    opened = activity;
    const sqlite = activity.probe();
    job.onSqlite?.(sqlite);
    if (sqlite.octetLength !== "supported") refuseCapability(sqlite);

    stream = (await job.backend.openEvidence?.(job.sessionId, signal)) ?? null;
    if (!stream) refuse("source-unsupported", { source: "transcript" });
    const pi = stream.kind === "pi-jsonl";

    let phase: "transcript" | "activity" = "transcript";
    const ledger = new MemoryLedger((total, slots) => instruments.onMemory?.(phase, total, slots));
    const checkpoints = new Checkpoints(instruments.collect, instruments.onCheckpoint);
    checkpoints.run("admission");

    const coverage = new Coverage();
    const out = new EvidenceWriter(job.sink, policy.outputBytes);
    const records = new RecordWriter(out, coverage);
    const context: PassContext = {
      policy,
      coverage,
      records,
      checkpoints,
      pause: createPause(signal),
      inspect(bytes) {
        const observedBytes = coverage.inspectedBytes + bytes;
        if (observedBytes > policy.sourceBytes)
          refuse("source-too-large", { limitBytes: policy.sourceBytes, observedBytes });
        coverage.inspectedBytes = observedBytes;
        job.onProgress?.(observedBytes);
      },
    };
    const settings = job.settings ?? {};
    writeHeader(out, job, stream);
    ledger.set("tok", SLOT_BYTES.tokenizer);
    ledger.set("cov", SLOT_BYTES.coverage);

    let index: PiBranchIndex | undefined;
    if (pi) {
      index = new PiBranchIndex(policy.indexEntries);
      ledger.set("index", index.arena.byteLength);
    }
    lookup = new CallLookup(workspace);
    await transcript(new TranscriptPass(context, stream, lookup, index, settings), context, ledger);
    const afterTranscript = records.seq + 1;
    coverage.lookupKeys = lookup.keys;
    lookup.finish();
    await stream.close();
    checkpoints.run("transcript-dropped");

    phase = "activity";
    if (!activity.open(workspace, lookup.grantedBytes))
      refuse("activity-snapshot-unavailable", { source: "activity" });
    await new ActivityPass(context, activity, ledger, settings).run(job.sessionId);

    if (index) {
      const branches = index.finish(afterTranscript, (seq) => coverage.gap("broken-parent", seq));
      out.text(
        `{"type":"branches","status":"${branches.status}","matching":"digest-128","indexedEntries":${branches.indexedEntries}`,
      );
      if (branches.status === "unknown") out.text(`,"reason":"${branches.reason}"`);
      else {
        let separator = ',"activeSeqs":[';
        for (const [from, to] of branches.active) {
          out.text(`${separator}[${from},${to}]`);
          separator = ",";
        }
        out.text(separator === "," ? "]" : `${separator}]`);
      }
      out.text("}\n");
      index = undefined;
      ledger.set("index", 0);
    }
    coverage.write(out);
    out.flush();
    signal.throwIfAborted();
    return {
      bytes: out.length,
      records: records.seq,
      coverage: coverage.summary(),
      sqlite,
      workspaceBytes: Math.max(lookup.grantedBytes, activity.grantedBytes),
      checkpointsMs: checkpoints.durationsMs,
    };
  } catch (error) {
    if (error instanceof EvidenceRefused) throw error;
    if (signal.aborted) refuse("cancelled", { retry: true });
    if (error instanceof WorkspaceFull) refuse("artifact-capacity", { retry: true });
    throw error;
  } finally {
    // Each step runs whatever the others do, and none hides why the job ended.
    await stream?.close().catch(() => {});
    try {
      lookup?.close();
    } finally {
      opened?.close();
    }
  }
}

/** The transcript phase, from its buffer's allocation to its release. */
async function transcript(
  pass: TranscriptPass,
  { policy, checkpoints }: PassContext,
  ledger: MemoryLedger,
): Promise<void> {
  ledger.set("tx.record", policy.recordBytes);
  ledger.set("tx.io", SLOT_BYTES.io);
  await pass.run();
  checkpoints.run("transcript-end");
  pass.release();
  ledger.set("tx.record", 0);
  ledger.set("tx.io", 0);
}

function openActivity(job: EvidenceJob, instruments: EvidenceInstruments): ActivityEvidence {
  try {
    return instruments.openActivity
      ? instruments.openActivity(job.dbPath, instruments.activity)
      : new ActivityEvidence(job.dbPath, instruments.activity);
  } catch {
    const sqlite = {
      version: null,
      sourceId: null,
      octetLength: "unknown",
      reason: "probe-error",
      retry: false,
    } as const;
    job.onSqlite?.(sqlite);
    return refuseCapability(sqlite);
  }
}

const REQUIRED_SQLITE = "octet_length (SQLite ≥ 3.43)";

function refuseCapability(sqlite: Exclude<SqliteCapability, { octetLength: "supported" }>): never {
  return refuse("activity-size-unenforceable", {
    reason: sqlite.reason,
    retry: sqlite.retry,
    sqlite: { version: sqlite.version, sourceId: sqlite.sourceId },
    required: REQUIRED_SQLITE,
  });
}

function writeHeader(out: EvidenceWriter, job: EvidenceJob, stream: EvidenceStream): void {
  out.text(
    `${JSON.stringify({
      format: "brain-session-evidence",
      version: EVIDENCE_FORMAT_VERSION,
      exclusions: EVIDENCE_EXCLUSIONS_VERSION,
      sessionId: job.sessionId,
      backend: job.backend.id,
      sources: [
        { source: "transcript", kind: stream.kind, role: "primary" },
        { source: "activity", role: "secondary" },
      ],
    })}\n`,
  );
}

function createPause(signal: AbortSignal): () => Promise<void> | undefined {
  let started = performance.now();
  return () => {
    signal.throwIfAborted();
    if (performance.now() - started < SLICE_MS) return undefined;
    return new Promise((resolve) =>
      setImmediate(() => {
        started = performance.now();
        resolve();
      }),
    );
  };
}
