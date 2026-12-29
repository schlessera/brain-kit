import type { SettingsPlaces } from "./settings-places.js";
import { isUtf8 } from "node:buffer";
import { createGunzip } from "node:zlib";
import { EVIDENCE_CHUNK_BYTES, type EvidenceStream } from "@schlessera/brain-ui-sdk/server";
import type { CallLookup } from "../db/evidence-workspace.js";
import type { Coverage } from "./coverage.js";
import { JsonCopier } from "./json-copier.js";
import type { Checkpoints } from "./memory.js";
import { refuse } from "./outcome.js";
import type { PiBranchIndex } from "./pi-index.js";
import type { EvidencePolicy } from "./policy.js";
import type { RecordWriter } from "./records.js";
import { ClaudeEntries, PiEntries } from "./transcript-entries.js";

/** Lets the server answer other work: called between records, it waits at most once per slice. */
type Pause = () => Promise<void> | undefined;

export interface PassContext {
  readonly policy: EvidencePolicy;
  readonly coverage: Coverage;
  readonly records: RecordWriter;
  readonly checkpoints: Checkpoints;
  readonly pause: Pause;
  /** Counts bytes against the source cap before they are used. */
  readonly inspect: (bytes: number) => void;
}

/**
 * Reads the transcript once, a line at a time, into one preallocated buffer
 * of the record cap. The caller releases that buffer before the Activity pass
 * starts.
 */
export class TranscriptPass {
  private readonly buffer: Uint8Array<ArrayBuffer>;
  private readonly mapper: ClaudeEntries | PiEntries;
  private used = 0;

  constructor(
    private readonly context: PassContext,
    private readonly stream: EvidenceStream,
    lookup: CallLookup,
    index: PiBranchIndex | undefined,
    settings: SettingsPlaces,
  ) {
    this.buffer = new Uint8Array(context.policy.recordBytes);
    const entries = {
      records: context.records,
      lookup,
      settings,
      ...(index ? { index } : {}),
    };
    this.mapper =
      stream.kind === "pi-jsonl"
        ? new PiEntries(entries, this.buffer)
        : new ClaudeEntries(entries, this.buffer);
  }

  async run(): Promise<void> {
    const { coverage, pause, inspect } = this.context;
    const { storedBytes, compressed } = this.stream.admitted;
    coverage.storedBytes = storedBytes;
    coverage.subordinateFiles = this.stream.subordinateFiles ?? 0;
    for await (const chunk of compressed ? this.inflated() : this.stored()) {
      inspect(chunk.length);
      for (let from = 0; from < chunk.length;) {
        const newline = chunk.indexOf(0x0a, from),
          to = newline < 0 ? chunk.length : newline;
        this.append(chunk, from, to);
        from = to + 1;
        if (newline < 0) break;
        this.line();
        await pause();
      }
    }
    if (coverage.storedBytesRead !== storedBytes)
      refuse("source-changed", { source: "transcript", retry: true });
    if (this.used > 0) coverage.trailingPartial = true;
  }

  /**
   * Gives the record buffer's memory back now. Dropping the reference would
   * leave that to the collector, which may still find it on an old stack.
   */
  release(): void {
    this.buffer.buffer.transfer(0);
  }

  private append(chunk: Uint8Array, from: number, to: number): void {
    const limit = this.buffer.length;
    if (this.used + to - from > limit)
      refuse("record-too-large", {
        source: "transcript",
        limitBytes: limit,
        observedBytes: this.used + to - from,
      });
    this.buffer.set(chunk.subarray(from, to), this.used);
    this.used += to - from;
  }

  private line(): void {
    const length = this.used;
    this.used = 0;
    const { coverage, records } = this.context;
    const line = this.buffer.subarray(0, length);
    if (line.every(isBlank)) return;
    const syntax = new JsonCopier(null);
    // Not JSON, nested too deep, or not text: counted where it stood, never guessed at.
    if (!isUtf8(line) || !syntax.push(line) || !syntax.complete) {
      coverage.gap("record-unsupported", records.seq);
      return;
    }
    this.mapper.entry();
  }

  private async *stored(): AsyncGenerator<Uint8Array> {
    for await (const chunk of this.stream.chunks()) {
      this.context.coverage.storedBytesRead += chunk.length;
      yield chunk;
    }
  }

  private async *inflated(): AsyncGenerator<Uint8Array> {
    const gunzip = createGunzip({ chunkSize: EVIDENCE_CHUNK_BYTES });
    // A chunk is reused after the write that takes it has finished with it.
    const fed = (async () => {
      for await (const chunk of this.stored())
        await new Promise<void>((resolve, reject) =>
          gunzip.write(chunk, (error) => (error ? reject(error) : resolve())),
        );
      gunzip.end();
    })().catch((error: unknown) => {
      gunzip.destroy(error as Error);
    });
    try {
      for await (const chunk of gunzip as AsyncIterable<Buffer>) {
        this.context.checkpoints.allocated(chunk.length);
        yield chunk;
      }
      await fed;
    } catch (error) {
      if (String((error as { code?: unknown }).code).startsWith("Z_"))
        refuse("source-unsupported", { source: "transcript" });
      throw error;
    } finally {
      gunzip.destroy();
    }
  }
}

const isBlank = (byte: number) => byte === 0x20 || byte === 0x09 || byte === 0x0d;
