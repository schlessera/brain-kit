/**
 * The session evidence export's fixtures (#2776): Telemachus asks an assistant
 * about the fleet at Ithaca, in both runtimes' stored formats, and Activity
 * rows for the same turns. Everything is written, never captured.
 */
import type { SettingsPlaces } from "../../src/session-evidence/settings-places.js";
import type { SessionExportRefusal } from "@schlessera/brain-ui-sdk/protocol";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { AgentBackend, EvidenceStream } from "@schlessera/brain-ui-sdk/server";
import type { EvidenceWorkspace } from "../../src/db/evidence-workspace.js";
import { EvidenceRefused } from "../../src/session-evidence/outcome.js";
import { DEFAULT_EVIDENCE_POLICY, type EvidencePolicy } from "../../src/session-evidence/policy.js";
import {
  prepareEvidence,
  type EvidenceInstruments,
  type PreparedEvidence,
} from "../../src/session-evidence/prepare.js";
import type { EvidenceSink } from "../../src/session-evidence/writer.js";
import { createTestUiDb } from "./seed-ui-db.js";

export const EVIDENCE_SESSION = "11111111-1111-4111-8111-111111111111";
const AT = Date.parse("2026-07-12T08:00:00Z");
export const at = (minute: number): string => new Date(AT + minute * 60_000).toISOString();
export const lines = (entries: readonly unknown[]): string =>
  entries
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
    .map((line) => `${line}\n`)
    .join("");

/** One Claude line: `content` is a string or blocks. */
export function claudeLine(
  role: "user" | "assistant",
  uuid: string,
  parentUuid: string | null,
  minute: number,
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: role,
    uuid,
    parentUuid,
    timestamp: at(minute),
    sessionId: EVIDENCE_SESSION,
    isSidechain: false,
    message:
      role === "user"
        ? { role, content }
        : {
            role,
            id: `msg_${uuid}`,
            model: "claude-fable-5",
            stop_reason: "end_turn",
            usage: { input_tokens: 120, output_tokens: 12 },
            content,
          },
    ...extra,
  };
}
export const toolUse = (id: string, name: string, input: unknown) => ({
  type: "tool_use",
  id,
  name,
  input,
});
export const toolResult = (tool_use_id: string, content: unknown, is_error?: boolean) => ({
  type: "tool_result",
  tool_use_id,
  content,
  ...(is_error === undefined ? {} : { is_error }),
});

/** pi's tree: a header, then entries that name their parents. */
export const piHeader = (cwd = "/srv/ithaca") => ({
  type: "session",
  version: 3,
  id: EVIDENCE_SESSION,
  timestamp: at(0),
  cwd,
});
export const piEntry = (
  type: string,
  id: string,
  parentId: string | null,
  minute: number,
  fields: Record<string, unknown>,
) => ({ type, id, parentId, timestamp: at(minute), ...fields });
export const piMessage = (
  id: string,
  parentId: string | null,
  minute: number,
  message: Record<string, unknown>,
) => piEntry("message", id, parentId, minute, { message });

/** A held stream over bytes in memory, reusing one buffer as a real reader does. */
export function evidenceStream(
  source: string | Uint8Array,
  kind: EvidenceStream["kind"] = "claude-jsonl",
  options: { chunk?: number; subordinateFiles?: number; storedBytes?: number } = {},
): EvidenceStream & { closed: number } {
  const plain = typeof source === "string" ? new TextEncoder().encode(source) : source;
  const bytes = kind === "claude-jsonl-gz" ? gzipSync(plain) : plain;
  return {
    kind,
    closed: 0,
    admitted: {
      storedBytes: options.storedBytes ?? bytes.length,
      compressed: kind === "claude-jsonl-gz",
    },
    ...(options.subordinateFiles ? { subordinateFiles: options.subordinateFiles } : {}),
    async *chunks() {
      const buffer = new Uint8Array(options.chunk ?? 64 * 1024);
      for (let from = 0; from < bytes.length; from += buffer.length) {
        const part = bytes.subarray(from, from + buffer.length);
        buffer.set(part);
        yield buffer.subarray(0, part.length);
        buffer.fill(0x7e);
      }
    },
    async close() {
      this.closed++;
    },
  };
}

/** A sink that keeps the file in memory. */
export class MemorySink implements EvidenceSink {
  private readonly parts: Uint8Array[] = [];
  length = 0;
  writes = 0;
  write(bytes: Uint8Array): void {
    this.parts.push(bytes.slice());
    this.length += bytes.length;
    this.writes++;
  }
  truncate(length: number): void {
    const kept = this.bytes().slice(0, length);
    this.parts.splice(0, this.parts.length, kept);
    this.length = kept.length;
  }
  bytes(): Uint8Array {
    return Buffer.concat(this.parts);
  }
}

export interface EvidenceRun {
  readonly prepared: PreparedEvidence;
  readonly text: string;
  readonly records: readonly Record<string, unknown>[];
}

/** Writes Activity rows into one database, as a recorder left them. */
export class ActivityRows {
  constructor(readonly db: Database) {}

  span(fields: Record<string, unknown>): void {
    this.insert("activity_spans", {
      kind: "tool",
      origin: "session",
      writer: "ithaca",
      name: "execute_tool Bash",
      started_at: AT,
      ...fields,
    });
  }
  event(fields: Record<string, unknown>): void {
    this.insert("activity_events", {
      ts: AT,
      event_index: 0,
      event_type: "tool_output",
      ...fields,
    });
  }
  insert(table: string, row: Record<string, unknown>): void {
    const names = Object.keys(row);
    this.db
      .query(`INSERT INTO ${table}(${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`)
      .run(...(Object.values(row) as (string | number | null)[]));
  }
  /** One recorded turn of the session. */
  root(runId = "run-1", fields: Record<string, unknown> = {}): void {
    this.span({
      span_id: `${runId}-root`,
      run_id: runId,
      session_id: EVIDENCE_SESSION,
      name: "invoke_agent",
      kind: "turn",
      ...fields,
    });
  }
}

/** A private directory with the app's migrated database in it. */
export class EvidenceHost extends ActivityRows {
  readonly directory: string;
  readonly dbPath: string;
  granted = 0;
  /** The most the workspace may be granted. */
  capacity = Infinity;
  private jobs = 0;

  constructor() {
    const directory = mkdtempSync(join(tmpdir(), "session-evidence-"));
    const dbPath = join(directory, "ui.db");
    super(createTestUiDb(dbPath));
    this.directory = directory;
    this.dbPath = dbPath;
  }

  workspace(): EvidenceWorkspace {
    return {
      path: join(this.directory, `lookup-${++this.jobs}.sqlite`),
      grant: (bytes) => {
        if (this.granted + bytes > this.capacity) return false;
        this.granted += bytes;
        return true;
      },
    };
  }

  async prepare(
    source: EvidenceStream | string,
    options: {
      kind?: EvidenceStream["kind"];
      policy?: Partial<EvidencePolicy>;
      sink?: MemorySink;
      instruments?: EvidenceInstruments;
      signal?: AbortSignal;
      settings?: SettingsPlaces;
      backend?: Pick<AgentBackend, "id" | "openEvidence">;
      sessionId?: string;
      collect?: boolean;
    } = {},
  ): Promise<EvidenceRun> {
    const sink = options.sink ?? new MemorySink();
    const stream = typeof source === "string" ? evidenceStream(source, options.kind) : source;
    const prepared = await prepareEvidence(
      {
        sessionId: options.sessionId ?? EVIDENCE_SESSION,
        backend: options.backend ?? {
          id: stream.kind === "pi-jsonl" ? "pi" : "claude",
          openEvidence: async () => stream,
        },
        dbPath: this.dbPath,
        policy: { ...DEFAULT_EVIDENCE_POLICY, ...options.policy },
        workspace: this.workspace(),
        sink,
        signal: options.signal ?? new AbortController().signal,
        ...(options.settings ? { settings: options.settings } : {}),
      },
      // A forced collection per checkpoint is what the memory proofs measure, not these.
      { ...(options.collect ? {} : { collect: () => {} }), ...options.instruments },
    );
    const text = Buffer.from(sink.bytes()).toString();
    return {
      prepared,
      text,
      records: text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    };
  }

  async refusal(...args: Parameters<EvidenceHost["prepare"]>): Promise<SessionExportRefusal> {
    try {
      await this.prepare(...args);
    } catch (error) {
      if (error instanceof EvidenceRefused) return error.refusal;
      throw error;
    }
    throw new Error("the export was not refused");
  }

  close(): void {
    this.db.close();
    rmSync(this.directory, { recursive: true, force: true });
  }
}
