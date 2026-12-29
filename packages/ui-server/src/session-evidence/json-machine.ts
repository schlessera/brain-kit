/**
 * The evidence export's one JSON recogniser: a byte state machine that never
 * builds a value (#2776). It checks the grammar strictly (RFC 8259, depth at
 * most `MAX_DEPTH`), tells its driver what to do with each byte, and applies
 * the credential-field rule while it does.
 *
 * Its whole state is bounded: a 257-byte stack with one short list name for
 * each level, one short key and one captured string of at most
 * `CAPTURE_BYTES`. Chunk boundaries therefore cannot matter:
 * a key split across two chunks is the same key.
 */

export const MAX_DEPTH = 256;
/** The most bytes one captured classification value keeps; a longer one is "unknown". */
const CAPTURE_BYTES = 4096;
const KEY_BYTES = 32;

/** What the driver does with the byte it just stepped: a bit set. */
export const EMIT = 1;
/** Write the exclusion marker before this byte is (or is not) emitted. */
export const MARK = 2;
/** The byte breaks the grammar. Nothing after it can be trusted. */
export const BROKEN = 4;

const CREDENTIAL_KEY =
  /^(api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|passphrase|authorization|cookie|private[_-]?key|client[_-]?secret)$/i;
export const isCredentialKey = (key: string): boolean => CREDENTIAL_KEY.test(key);

const S = {
  value: 0, // a value must start
  firstKey: 1, // after `{`
  key: 2, // after `,` in an object
  colon: 3,
  after: 4, // a value just ended
  string: 5,
  escape: 6,
  unicode: 7,
  literal: 8,
  minus: 9,
  zero: 10,
  digits: 11,
  dot: 12,
  fraction: 13,
  exponent: 14,
  exponentSign: 15,
  exponentDigits: 16,
  firstItem: 17, // after `[`
  broken: 18,
} as const;
const LITERALS: Record<number, string> = { 0x74: "true", 0x66: "false", 0x6e: "null" };
const NUMBER_END: ReadonlySet<number> = new Set([S.zero, S.digits, S.fraction, S.exponentDigits]);

export interface JsonMachineOptions {
  /** Withhold values under credential-named keys. */
  readonly credentials?: boolean;
  /** A further key whose value is withheld, by exact name, with its own reason. */
  readonly withheldKeys?: ReadonlyMap<string, string>;
  /**
   * Called when a string value ends, with its key, or `<key>[]` for an item of
   * the array under that key, also in arrays inside it, and how many
   * containers are open around it. The value is the text itself, however it was
   * spelled. Null: longer than `CAPTURE_BYTES` in UTF-8.
   */
  readonly onString?: (key: string, depth: number, value: string | null) => void;
  /** Called when a member's value is `true`. */
  readonly onTrue?: (key: string, depth: number) => void;
  /** Called when a withheld value ends, with its stored size. */
  readonly onWithheld?: (reason: string, bytes: number) => void;
}

export class JsonMachine {
  private state: number = S.value;
  private readonly stack = new Uint8Array(MAX_DEPTH + 1);
  depth = 0;
  private inKey = false;
  private key = "";
  /** For each open array, the name its items are reported under. */
  private readonly itemKeys: string[] = [];
  private keyUsable = true;
  /** The captured string's UTF-8, one character for each byte. */
  private capture = "";
  /** The first half of a surrogate pair, until the escape after it. */
  private highSurrogate = 0;
  private captureUsable = true;
  private hex = 0;
  private hexDigits = 0;
  private literal = "";
  private literalAt = 0;
  /** The reason the current value is withheld, and the depth it ends at. */
  withheld: string | undefined;
  private withheldDepth = 0;
  private withheldBytes = 0;

  constructor(private readonly options: JsonMachineOptions = {}) {}

  reset(): void {
    this.state = S.value;
    this.depth = 0;
    this.inKey = false;
    this.key = "";
    this.withheld = undefined;
  }

  /** True once exactly one complete value, and only whitespace after it, was seen. */
  get complete(): boolean {
    return this.depth === 0 && (this.state === S.after || NUMBER_END.has(this.state));
  }
  get broken(): boolean {
    return this.state === S.broken;
  }
  /** Inside a string's characters, where a run of plain bytes changes nothing. */
  get inPlainString(): boolean {
    return this.state === S.string;
  }
  /** In the top-level object, inside the string value under `key`. */
  inStringAt(key: string): boolean {
    return (
      this.depth === 1 &&
      !this.inKey &&
      this.key === key &&
      this.stack[1] === 1 &&
      this.withheld === undefined &&
      (this.state === S.string || this.state === S.escape || this.state === S.unicode)
    );
  }

  /**
   * Skips a run of plain string bytes the driver found (no quote, backslash
   * or control byte). Returns whether they are emitted.
   */
  plain(bytes: Uint8Array, from: number, to: number): boolean {
    if (this.withheld !== undefined) {
      this.withheldBytes += to - from;
      return false;
    }
    if (this.inKey) {
      if (this.keyUsable && this.key.length + (to - from) <= KEY_BYTES)
        this.key += latin1(bytes, from, to);
      else this.keyUsable = false;
    } else if (this.options.onString) {
      this.endSurrogate();
      if (this.captureUsable && this.capture.length + (to - from) <= CAPTURE_BYTES)
        this.capture += latin1(bytes, from, to);
      else this.captureUsable = false;
    }
    return true;
  }

  step(byte: number): number {
    // A number ends at the byte after it, which is not part of it.
    if (NUMBER_END.has(this.state) && !isNumberByte(byte)) this.endValue();
    const wasWithheld = this.withheld !== undefined;
    let mark = 0;
    if (
      !wasWithheld &&
      (this.state === S.value || this.state === S.firstItem) &&
      !isSpace(byte) &&
      this.beginWithheld()
    )
      mark = MARK;
    const suppressed = this.withheld !== undefined;
    if (suppressed) this.withheldBytes++;
    this.advance(byte);
    if (this.state === S.broken) return BROKEN;
    return mark | (suppressed ? 0 : EMIT);
  }

  /** Steps a character that was not stored as its own bytes: legal only inside a string. */
  wide(code: number): number {
    // Between tokens any byte outside ASCII breaks the grammar alike.
    if (this.state !== S.string) return this.step(0xbf);
    this.character(code);
    if (this.withheld === undefined) return EMIT;
    this.withheldBytes++;
    return 0;
  }

  private beginWithheld(): boolean {
    if (this.stack[this.depth] !== 1 || !this.keyUsable) return false;
    const reason =
      this.options.withheldKeys?.get(this.key) ??
      (this.options.credentials && isCredentialKey(this.key) ? "credential-field" : undefined);
    if (reason === undefined) return false;
    this.withheld = reason;
    this.withheldDepth = this.depth;
    this.withheldBytes = 0;
    return true;
  }

  private endValue(): void {
    this.state = S.after;
    if (this.withheld !== undefined && this.depth === this.withheldDepth) {
      this.options.onWithheld?.(this.withheld, this.withheldBytes);
      this.withheld = undefined;
    }
  }

  private open(kind: 1 | 2): void {
    if (this.depth >= MAX_DEPTH) {
      this.state = S.broken;
      return;
    }
    let items = "";
    if (kind === 2) {
      if (this.stack[this.depth] === 2) items = this.itemKeys[this.depth]!;
      else if (this.stack[this.depth] === 1 && this.keyUsable) items = `${this.key}[]`;
    }
    this.stack[++this.depth] = kind;
    this.itemKeys[this.depth] = items;
    this.key = "";
    this.keyUsable = true;
    this.state = kind === 1 ? S.firstKey : S.firstItem;
  }

  private close(kind: 1 | 2): void {
    if (this.stack[this.depth] !== kind) {
      this.state = S.broken;
      return;
    }
    this.depth--;
    this.key = "";
    this.endValue();
  }

  private character(code: number): void {
    if (this.inKey) {
      if (code < 0x80 && this.key.length < KEY_BYTES) this.key += String.fromCharCode(code);
      else this.keyUsable = false;
    } else if (this.options.onString && this.withheld === undefined) {
      const pair = this.highSurrogate !== 0 && (code & 0xfc00) === 0xdc00;
      if (pair) code = 0x10000 + ((this.highSurrogate - 0xd800) << 10) + (code - 0xdc00);
      else this.endSurrogate();
      this.highSurrogate = (code & 0xfffffc00) === 0xd800 ? code : 0;
      if (this.highSurrogate === 0) this.keep(code);
    }
  }

  /** A half that stands alone is what it becomes when it is written: the replacement character. */
  private endSurrogate(): void {
    if (this.highSurrogate === 0) return;
    this.highSurrogate = 0;
    this.keep(0xfffd);
  }

  private keep(code: number): void {
    const text =
      code < 0x80
        ? String.fromCharCode(code)
        : Buffer.from(String.fromCodePoint(code)).toString("latin1");
    if (this.capture.length + text.length <= CAPTURE_BYTES) this.capture += text;
    else this.captureUsable = false;
  }

  private captured(): string | null {
    this.endSurrogate();
    return this.captureUsable ? Buffer.from(this.capture, "latin1").toString() : null;
  }

  private startString(inKey: boolean): void {
    this.inKey = inKey;
    if (inKey) {
      this.key = "";
      this.keyUsable = true;
    } else {
      this.capture = "";
      this.captureUsable = true;
      this.highSurrogate = 0;
    }
    this.state = S.string;
  }

  private advance(byte: number): void {
    switch (this.state) {
      case S.string:
        if (byte === 0x22) {
          if (this.inKey) {
            this.inKey = false;
            this.state = S.colon;
          } else {
            if (this.options.onString && this.withheld === undefined)
              this.options.onString(
                this.stack[this.depth] !== 1
                  ? (this.itemKeys[this.depth] ?? "")
                  : this.keyUsable
                    ? this.key
                    : "",
                this.depth,
                this.captured(),
              );
            this.endValue();
          }
        } else if (byte === 0x5c) this.state = S.escape;
        else if (byte < 0x20) this.state = S.broken;
        else this.character(byte);
        return;
      case S.escape: {
        const code = ESCAPES[byte];
        if (byte === 0x75) {
          this.hex = 0;
          this.hexDigits = 0;
          this.state = S.unicode;
        } else if (code === undefined) this.state = S.broken;
        else {
          this.character(code);
          this.state = S.string;
        }
        return;
      }
      case S.unicode: {
        const digit = hexDigit(byte);
        if (digit < 0) {
          this.state = S.broken;
          return;
        }
        this.hex = this.hex * 16 + digit;
        if (++this.hexDigits === 4) {
          this.character(this.hex);
          this.state = S.string;
        }
        return;
      }
      case S.literal:
        if (byte !== this.literal.charCodeAt(this.literalAt)) this.state = S.broken;
        else if (++this.literalAt === this.literal.length) {
          if (this.literal === "true" && this.withheld === undefined && this.keyUsable)
            this.options.onTrue?.(this.key, this.depth);
          this.endValue();
        }
        return;
    }
    if (isSpace(byte)) {
      if (this.state >= S.minus && this.state <= S.exponentDigits) this.state = S.broken;
      return;
    }
    switch (this.state) {
      case S.firstItem:
        if (byte === 0x5d) {
          this.close(2);
          return;
        }
      // falls through
      case S.value:
        if (byte === 0x22) this.startString(false);
        else if (byte === 0x7b) this.open(1);
        else if (byte === 0x5b) this.open(2);
        else if (byte === 0x2d) this.state = S.minus;
        else if (byte === 0x30) this.state = S.zero;
        else if (byte > 0x30 && byte <= 0x39) this.state = S.digits;
        else if (LITERALS[byte]) {
          this.literal = LITERALS[byte]!;
          this.literalAt = 1;
          this.state = S.literal;
        } else this.state = S.broken;
        return;
      case S.firstKey:
        if (byte === 0x7d) {
          this.close(1);
          return;
        }
      // falls through
      case S.key:
        if (byte === 0x22) this.startString(true);
        else this.state = S.broken;
        return;
      case S.colon:
        this.state = byte === 0x3a ? S.value : S.broken;
        return;
      case S.after:
        if (byte === 0x2c && this.depth > 0)
          this.state = this.stack[this.depth] === 1 ? S.key : S.value;
        else if (byte === 0x7d && this.depth > 0) this.close(1);
        else if (byte === 0x5d && this.depth > 0) this.close(2);
        else this.state = S.broken;
        return;
      case S.minus:
        this.state = byte === 0x30 ? S.zero : isDigit(byte) ? S.digits : S.broken;
        return;
      case S.zero:
      case S.digits:
        if (isDigit(byte) && this.state === S.digits) return;
        this.state = byte === 0x2e ? S.dot : byte === 0x65 || byte === 0x45 ? S.exponent : S.broken;
        return;
      case S.dot:
        this.state = isDigit(byte) ? S.fraction : S.broken;
        return;
      case S.fraction:
        if (!isDigit(byte)) this.state = byte === 0x65 || byte === 0x45 ? S.exponent : S.broken;
        return;
      case S.exponent:
        this.state =
          byte === 0x2b || byte === 0x2d
            ? S.exponentSign
            : isDigit(byte)
              ? S.exponentDigits
              : S.broken;
        return;
      case S.exponentSign:
        this.state = isDigit(byte) ? S.exponentDigits : S.broken;
        return;
      case S.exponentDigits:
        if (!isDigit(byte)) this.state = S.broken;
    }
  }
}

const ESCAPES: Record<number, number> = {
  0x22: 0x22,
  0x5c: 0x5c,
  0x2f: 0x2f,
  0x62: 8,
  0x66: 12,
  0x6e: 10,
  0x72: 13,
  0x74: 9,
};
/** The character an escape's letter stands for, undefined for `u` and anything invalid. */
export const escapedCharacter = (byte: number): number | undefined => ESCAPES[byte];

const isSpace = (byte: number) => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
const isDigit = (byte: number) => byte >= 0x30 && byte <= 0x39;
const isNumberByte = (byte: number) =>
  isDigit(byte) ||
  byte === 0x2e ||
  byte === 0x65 ||
  byte === 0x45 ||
  byte === 0x2b ||
  byte === 0x2d;
export function hexDigit(byte: number): number {
  if (isDigit(byte)) return byte - 0x30;
  const lower = byte | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}
function latin1(bytes: Uint8Array, from: number, to: number): string {
  let text = "";
  for (let at = from; at < to; at++) text += String.fromCharCode(bytes[at]!);
  return text;
}

/** The end of the run of plain string bytes that starts at `from`. */
export function plainRun(bytes: Uint8Array, from: number, to: number): number {
  let at = from;
  while (at < to) {
    const byte = bytes[at]!;
    if (byte === 0x22 || byte === 0x5c || byte < 0x20) break;
    at++;
  }
  return at;
}
