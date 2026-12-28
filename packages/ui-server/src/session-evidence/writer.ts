import { refuse } from "./outcome.js";

/** Where the export's bytes go. The artifact store supplies a file; tests supply memory. */
export interface EvidenceSink {
  write(bytes: Uint8Array): void;
  /** Drops everything after `length` bytes. */
  truncate(length: number): void;
}

export const WRITE_BUFFER_BYTES: number = 64 * 1024;
const BASE64_SLICE = 48 * 1024;
const encoder = new TextEncoder();

/**
 * The export file's one writer: a fixed 64 KiB buffer in front of the sink.
 * The output cap is checked before bytes are accepted, so the sink never
 * holds more than the cap. `rewind` drops a value that turned out malformed.
 */
export class EvidenceWriter {
  private readonly buffer = new Uint8Array(WRITE_BUFFER_BYTES);
  private used = 0;
  private flushed = 0;

  constructor(
    private readonly sink: EvidenceSink,
    private readonly limit: number,
  ) {}

  get length(): number {
    return this.flushed + this.used;
  }

  private admit(bytes: number): void {
    if (this.length + bytes > this.limit)
      refuse("output-too-large", {
        limitBytes: this.limit,
        observedBytes: this.length + bytes,
      });
  }

  byte(value: number): void {
    this.admit(1);
    if (this.used === this.buffer.length) this.flush();
    this.buffer[this.used++] = value;
  }

  bytes(source: Uint8Array, from = 0, to: number = source.length): void {
    this.admit(to - from);
    for (let at = from; at < to;) {
      if (this.used === this.buffer.length) this.flush();
      const size = Math.min(to - at, this.buffer.length - this.used);
      this.buffer.set(source.subarray(at, at + size), this.used);
      this.used += size;
      at += size;
    }
  }

  /** Text this code wrote itself: names, punctuation, numbers and small JSON. */
  text(value: string): void {
    this.bytes(encoder.encode(value));
  }

  flush(): void {
    if (this.used === 0) return;
    this.sink.write(this.buffer.subarray(0, this.used));
    this.flushed += this.used;
    this.used = 0;
  }

  rewind(length: number): void {
    if (length < this.flushed) {
      this.sink.truncate(length);
      this.flushed = length;
      this.used = 0;
    } else this.used = length - this.flushed;
  }
}

/** Writes stored text as one JSON string, chunk by chunk, and checks that it is UTF-8. */
export class TextEscaper {
  private pending = 0;
  private low = 0x80;
  private high = 0xbf;
  private invalid = false;

  constructor(private readonly out: EvidenceWriter) {}

  /** False once the bytes are not UTF-8; the caller rewinds and writes them another way. */
  push(bytes: Uint8Array): boolean {
    let from = 0;
    for (let at = 0; at < bytes.length; at++) {
      const byte = bytes[at]!;
      if (this.pending > 0 || byte >= 0x80) {
        if (!this.continues(byte)) {
          this.invalid = true;
          return false;
        }
      } else if (byte < 0x20 || byte === 0x22 || byte === 0x5c) {
        this.out.bytes(bytes, from, at);
        this.out.text(JSON.stringify(String.fromCharCode(byte)).slice(1, -1));
        from = at + 1;
      }
    }
    this.out.bytes(bytes, from, bytes.length);
    return true;
  }

  finish(): boolean {
    return !this.invalid && this.pending === 0;
  }

  private continues(byte: number): boolean {
    if (this.pending > 0) {
      if (byte < this.low || byte > this.high) return false;
      this.pending--;
      this.low = 0x80;
      this.high = 0xbf;
      return true;
    }
    this.low = byte === 0xe0 ? 0xa0 : byte === 0xf0 ? 0x90 : 0x80;
    this.high = byte === 0xed ? 0x9f : byte === 0xf4 ? 0x8f : 0xbf;
    this.pending =
      byte >= 0xc2 && byte <= 0xdf
        ? 1
        : byte >= 0xe0 && byte <= 0xef
          ? 2
          : byte >= 0xf0 && byte <= 0xf4
            ? 3
            : 0;
    return this.pending > 0;
  }
}

/** Writes bytes as base64, chunk by chunk, carrying the bytes that do not fill a group. */
export class Base64Encoder {
  private readonly carry = new Uint8Array(3);
  private carried = 0;

  constructor(private readonly out: EvidenceWriter) {}

  push(bytes: Uint8Array): void {
    let from = 0;
    while (this.carried > 0 && this.carried < 3 && from < bytes.length)
      this.carry[this.carried++] = bytes[from++]!;
    if (this.carried === 3) {
      this.write(this.carry);
      this.carried = 0;
    }
    const whole = from + Math.floor((bytes.length - from) / 3) * 3;
    for (let at = from; at < whole; at += BASE64_SLICE)
      this.write(bytes.subarray(at, Math.min(whole, at + BASE64_SLICE)));
    for (let at = whole; at < bytes.length; at++) this.carry[this.carried++] = bytes[at]!;
  }

  finish(): void {
    if (this.carried > 0) this.write(this.carry.subarray(0, this.carried));
    this.carried = 0;
  }

  private write(bytes: Uint8Array): void {
    this.out.text(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString("base64"));
  }
}
