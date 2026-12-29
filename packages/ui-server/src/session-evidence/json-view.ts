import { escapedCharacter, hexDigit } from "./json-machine.js";

/** One value's place in a record buffer. `start` is -1 when it is absent. */
export interface Span {
  start: number;
  end: number;
}
const ABSENT: Span = Object.freeze({ start: -1, end: -1 });

/**
 * Reads places, not values, out of one JSON document that `JsonCopier` has
 * already accepted, so nothing here checks grammar again. A value stays bytes
 * in the record buffer until something asks for a short scalar.
 */
export class JsonView {
  constructor(private readonly bytes: Uint8Array) {}

  /** The members named, last spelling winning as in `JSON.parse`. Not an object: all absent. */
  fields<K extends string>(at: number, names: readonly K[]): Record<K, Span> {
    const found = Object.fromEntries(names.map((name) => [name, ABSENT])) as Record<K, Span>;
    if (this.bytes[at] !== 0x7b) return found;
    for (let next = this.space(at + 1); this.bytes[next] === 0x22;) {
      const keyEnd = this.stringEnd(next),
        key = this.string({ start: next, end: keyEnd }, 32) as K | undefined;
      const start = this.space(this.space(keyEnd) + 1),
        end = this.valueEnd(start);
      if (key !== undefined && Object.hasOwn(found, key)) found[key] = { start, end };
      next = this.space(end);
      if (this.bytes[next] === 0x2c) next = this.space(next + 1);
    }
    return found;
  }

  /** The items of an array, in order. Not an array: none. */
  *items(at: number): Generator<Span> {
    if (this.bytes[at] !== 0x5b) return;
    for (let next = this.space(at + 1); this.bytes[next] !== 0x5d;) {
      const end = this.valueEnd(next);
      yield { start: next, end };
      next = this.space(end);
      if (this.bytes[next] === 0x2c) next = this.space(next + 1);
    }
  }

  first(value: Span): number | undefined {
    return value.start < 0 ? undefined : this.bytes[value.start];
  }
  isString(value: Span): boolean {
    return this.first(value) === 0x22;
  }
  isObject(value: Span): boolean {
    return this.first(value) === 0x7b;
  }
  isArray(value: Span): boolean {
    return this.first(value) === 0x5b;
  }
  isTrue(value: Span): boolean {
    return this.first(value) === 0x74;
  }
  /** Present and not `null`. */
  isValue(value: Span): boolean {
    return value.start >= 0 && this.first(value) !== 0x6e;
  }

  /** A string of at most `max` characters, decoded; undefined for a longer one or another type. */
  string(value: Span, max: number): string | undefined {
    if (!this.isString(value)) return undefined;
    let text = "";
    for (let at = value.start + 1; at < value.end - 1; at++) {
      if (text.length >= max) return undefined;
      let code = this.bytes[at]!;
      if (code === 0x5c) {
        const kind = this.bytes[++at]!;
        if (kind === 0x75) {
          code = 0;
          for (let digit = 0; digit < 4; digit++) code = code * 16 + hexDigit(this.bytes[++at]!);
        } else code = escapedCharacter(kind)!;
      }
      text += String.fromCharCode(code);
    }
    return text;
  }

  /** The stored size of a string's content, or of any other value whole. */
  size(value: Span): number {
    return value.start < 0 ? 0 : value.end - value.start - (this.isString(value) ? 2 : 0);
  }

  private space(at: number): number {
    while (this.bytes[at] === 0x20 || this.bytes[at] === 0x09 || this.bytes[at] === 0x0d) at++;
    return at;
  }

  private stringEnd(at: number): number {
    for (at++; this.bytes[at] !== 0x22; at++) if (this.bytes[at] === 0x5c) at++;
    return at + 1;
  }

  private valueEnd(at: number): number {
    const first = this.bytes[at];
    if (first === 0x22) return this.stringEnd(at);
    if (first !== 0x7b && first !== 0x5b) {
      while (!END.has(this.bytes[at])) at++;
      return at;
    }
    let depth = 0;
    do {
      const byte = this.bytes[at];
      if (byte === 0x22) {
        at = this.stringEnd(at);
        continue;
      }
      if (byte === 0x7b || byte === 0x5b) depth++;
      else if (byte === 0x7d || byte === 0x5d) depth--;
      at++;
    } while (depth > 0);
    return at;
  }
}
const END: ReadonlySet<number | undefined> = new Set([
  0x2c,
  0x7d,
  0x5d,
  0x20,
  0x09,
  0x0d,
  undefined,
]);
