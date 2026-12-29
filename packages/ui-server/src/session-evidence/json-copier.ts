import {
  BROKEN,
  EMIT,
  escapedCharacter,
  hexDigit,
  JsonMachine,
  MARK,
  plainRun,
  type JsonMachineOptions,
} from "./json-machine.js";
import type { EvidenceWriter } from "./writer.js";

export interface JsonCopierOptions extends JsonMachineOptions {
  /**
   * A top-level key whose string value may itself hold serialized JSON, cut
   * off at any byte: Activity stores a tool's input that way (`capPayload`,
   * `packages/ui-server/src/activity/store.ts`). The same rules then apply
   * inside the string, and what follows a break in its grammar is withheld,
   * because no rule can be applied to it.
   */
  readonly nestedKey?: string;
  /** `onString` for the nested document. */
  readonly onNestedString?: JsonMachineOptions["onString"];
}

const marker = (reason: string) => `{"excluded":"${reason}"}`;
const escapedMarker = (reason: string) => marker(reason).replaceAll('"', '\\"');

/**
 * Copies one JSON value from stored bytes to the export, chunk by chunk,
 * keeping its original escaped bytes, with the exclusion rules applied.
 * Without a writer it only checks and classifies.
 */
export class JsonCopier {
  private readonly machine: JsonMachine;
  private readonly nested: JsonMachine | undefined;
  private nestedState: "outside" | "start" | "json" | "text" | "withheld" = "outside";
  private nestedWithheld = 0;
  private nestedCut = false;
  /** The bytes of the escape sequence being read inside the nested string. */
  private readonly escape = new Uint8Array(6);
  private escapeLength = 0;

  constructor(
    private readonly out: EvidenceWriter | null,
    private readonly options: JsonCopierOptions = {},
  ) {
    this.machine = new JsonMachine(options);
    this.nested =
      options.nestedKey === undefined
        ? undefined
        : new JsonMachine({
            ...options,
            // The nested document's own members are not the outer value's.
            onTrue: undefined,
            ...(options.onNestedString
              ? { onString: options.onNestedString }
              : { onString: undefined }),
          });
  }

  /** Whether the bytes so far are one complete JSON value. */
  get complete(): boolean {
    return this.machine.complete;
  }

  /** Whether a nested document ended before its own JSON value did, or broke it. */
  get cutNested(): boolean {
    return this.nestedCut;
  }

  /** False once the value is not JSON. */
  push(bytes: Uint8Array, from = 0, to: number = bytes.length): boolean {
    const { machine, out } = this;
    for (let at = from; at < to;) {
      if (machine.inPlainString) {
        const end = plainRun(bytes, at, to);
        if (end > at) {
          const emit = machine.plain(bytes, at, end);
          if (this.enterNested()) this.nestedPlain(bytes, at, end);
          else if (emit) out?.bytes(bytes, at, end);
          at = end;
          continue;
        }
      }
      const byte = bytes[at++]!;
      const nested = this.enterNested();
      const flags = machine.step(byte);
      if (flags & BROKEN) return false;
      if (nested) {
        // The closing quote ends the nested document and belongs to the outer one.
        if (this.escapeLength > 0 || byte === 0x5c) {
          this.nestedEscape(byte);
          continue;
        }
        this.leaveNested();
      }
      if (flags & MARK) out?.text(marker(machine.withheld!));
      // Whitespace between tokens is dropped only where it would break the line format.
      if (flags & EMIT && byte !== 0x0a && byte !== 0x0d) out?.byte(byte);
    }
    return true;
  }

  private enterNested(): boolean {
    if (!this.nested || !this.machine.inStringAt(this.options.nestedKey!)) return false;
    if (this.nestedState === "outside") {
      this.nested.reset();
      this.nestedState = "start";
      this.nestedWithheld = 0;
      this.escapeLength = 0;
    }
    return true;
  }

  private leaveNested(): void {
    if (this.nestedState === "withheld" || (this.nestedState === "json" && !this.nested!.complete))
      this.nestedCut = true;
    if (this.nestedState === "withheld")
      this.options.onWithheld?.("unsupported", this.nestedWithheld);
    else if (this.nestedState === "json" && this.nested!.withheld !== undefined)
      // Cut off inside a withheld value: its marker is written, its size is what was stored.
      this.options.onWithheld?.(this.nested!.withheld, 0);
    this.nestedState = "outside";
  }

  private nestedPlain(bytes: Uint8Array, from: number, to: number): void {
    const nested = this.nested!;
    for (let at = from; at < to;) {
      if (this.nestedState === "text") {
        this.out?.bytes(bytes, at, to);
        return;
      }
      if (this.nestedState === "withheld") {
        this.nestedWithheld += to - at;
        return;
      }
      if (this.nestedState === "json" && nested.inPlainString) {
        // A quote reaches here only as an escape, so the run has no nested string end.
        if (nested.plain(bytes, at, to)) this.out?.bytes(bytes, at, to);
        return;
      }
      this.nestedCharacter(bytes[at]!, bytes, at, at + 1);
      at++;
    }
  }

  private nestedEscape(byte: number): void {
    this.escape[this.escapeLength++] = byte;
    if (this.escapeLength === 1) return;
    const kind = this.escape[1]!;
    if (kind === 0x75 && this.escapeLength < 6) return;
    let code = escapedCharacter(kind) ?? 0;
    if (kind === 0x75) for (let at = 2; at < 6; at++) code = code * 16 + hexDigit(this.escape[at]!);
    const length = this.escapeLength;
    this.escapeLength = 0;
    this.nestedCharacter(code, this.escape, 0, length);
  }

  /** One character of the nested document, with the source bytes that spelled it. */
  private nestedCharacter(code: number, raw: Uint8Array, from: number, to: number): void {
    if (this.nestedState === "start" && code !== 0x20)
      this.nestedState = code === 0x7b || code === 0x5b ? "json" : "text";
    if (this.nestedState === "withheld") {
      this.nestedWithheld += to - from;
      return;
    }
    if (this.nestedState !== "json") {
      this.out?.bytes(raw, from, to);
      return;
    }
    const nested = this.nested!;
    // The machine reads bytes. A character outside ASCII is legal only inside
    // a string, where all of them mean the same.
    const flags = nested.step(code < 0x80 ? code : 0xbf);
    if (flags & BROKEN) {
      this.nestedState = "withheld";
      this.nestedWithheld = to - from;
      this.out?.text(escapedMarker("unsupported"));
      return;
    }
    if (flags & MARK) this.out?.text(escapedMarker(nested.withheld!));
    if (flags & EMIT) this.out?.bytes(raw, from, to);
  }
}
