import { describe, expect, test } from "bun:test";
import { JsonCopier, type JsonCopierOptions } from "../src/session-evidence/json-copier.js";
import { isCredentialKey, MAX_DEPTH } from "../src/session-evidence/json-machine.js";
import { Base64Encoder, EvidenceWriter, TextEscaper } from "../src/session-evidence/writer.js";
import { MemorySink } from "./helpers/evidence-fixture.js";

const encoder = new TextEncoder();

/** Copies `source` in chunks of `size` bytes, or whole. */
function copy(source: string | Uint8Array, options: JsonCopierOptions = {}, size = Infinity) {
  const bytes = typeof source === "string" ? encoder.encode(source) : source;
  const sink = new MemorySink(),
    out = new EvidenceWriter(sink, 1 << 20),
    withheld: [string, number][] = [];
  const copier = new JsonCopier(out, {
    onWithheld: (reason, count) => withheld.push([reason, count]),
    ...options,
  });
  let ok = true;
  for (let at = 0; ok && at < bytes.length; at += size)
    ok = copier.push(bytes.subarray(at, Math.min(bytes.length, at + size)));
  out.flush();
  return {
    valid: ok && copier.complete,
    text: Buffer.from(sink.bytes()).toString(),
    withheld,
  };
}
const parses = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

describe("the JSON recogniser", () => {
  const VALUES = [
    `{}`,
    `[]`,
    `""`,
    `0`,
    `-0`,
    `-0.5e+10`,
    `1E-2`,
    `12.0`,
    `true`,
    `false`,
    `null`,
    ` [ 1 , 2 ] `,
    `{"ships":12,"at":[{"port":"Ithaca"},null]}`,
    `"\\u0041\\n\\"\\\\\\/"`,
    `"Ἰθάκη 🏛"`,
    `[[],{},[{}]]`,
    `{"":1}`,
    `{"a":1,"a":2}`,
  ];
  const BROKEN = [
    ``,
    ` `,
    `{`,
    `}`,
    `[1,]`,
    `{"a":1,}`,
    `{"a"}`,
    `{"a":}`,
    `{a:1}`,
    `{1:2}`,
    `[1 2]`,
    `[}`,
    `{]`,
    `01`,
    `1.`,
    `.5`,
    `+1`,
    `1e`,
    `1e+`,
    `-`,
    `1 2`,
    `tru`,
    `truex`,
    `nulll`,
    `"a`,
    `"\\x"`,
    `"\\u12g4"`,
    `"\\u12"`,
    `"tab\tinside"`,
    `[1],`,
    `{"a":1}}`,
    `NaN`,
    `'a'`,
    `1-2`,
    `[,1]`,
    `{,}`,
  ];
  test("accepts exactly what JSON.parse accepts, however the bytes are split", () => {
    for (const [values, valid] of [
      [VALUES, true],
      [BROKEN, false],
    ] as const)
      for (const value of values) {
        expect(parses(value)).toBe(valid);
        for (const size of [1, 2, 3, 7, Infinity]) {
          const result = copy(value, {}, size);
          expect({ value, size, valid: result.valid }).toEqual({ value, size, valid });
          if (valid) expect(result.text).toBe(value);
        }
      }
  });

  test("a value nested to the depth limit is read and one level more is refused", () => {
    const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
    expect(copy(nested(MAX_DEPTH)).valid).toBe(true);
    expect(copy(nested(MAX_DEPTH + 1)).valid).toBe(false);
  });

  test("line breaks between tokens are dropped, so one value stays one line", () => {
    expect(copy('{\n  "ships": 12\r\n}').text).toBe('{  "ships": 12}');
  });
});

describe("credential fields", () => {
  test("the value is replaced in place, at any depth and any chunk size", () => {
    const source =
      `{"port":"Ithaca","apiKey":"olive","nested":[{"Refresh_Token":{"a":[1,"b"]},"n":1}],` +
      `"password":12.5,"secret":null,"tokens":3,"author":"Mentor","\\u0074oken":"split"}`;
    for (const size of [1, 2, 5, 11, Infinity]) {
      const result = copy(source, { credentials: true }, size);
      expect(result.text).toBe(
        `{"port":"Ithaca","apiKey":{"excluded":"credential-field"},"nested":[{"Refresh_Token":{"excluded":"credential-field"},"n":1}],` +
          `"password":{"excluded":"credential-field"},"secret":{"excluded":"credential-field"},"tokens":3,"author":"Mentor","\\u0074oken":{"excluded":"credential-field"}}`,
      );
      expect(result.valid).toBe(true);
      expect(result.withheld).toEqual([
        ["credential-field", 7],
        ["credential-field", 13],
        ["credential-field", 4],
        ["credential-field", 4],
        ["credential-field", 7],
      ]);
    }
  });

  test("names are matched whole and without regard to case", () => {
    const excluded =
      "api_key api-key APIKEY token access-token accessToken refresh_token secret password passphrase authorization Cookie private_key clientSecret";
    for (const key of excluded.split(" ")) expect([key, isCredentialKey(key)]).toEqual([key, true]);
    for (const key of "tokens input_tokens max_token secretary passwords keyboard api".split(" "))
      expect([key, isCredentialKey(key)]).toEqual([key, false]);
  });
});

describe("JSON stored inside a string", () => {
  const options: JsonCopierOptions = { credentials: true, nestedKey: "v" };
  const wrap = (v: string, truncated = false) =>
    JSON.stringify({ v, ...(truncated ? { truncated } : {}) });
  const nested = (text: string) => (JSON.parse(text) as { v: string }).v;

  test("the credential rule applies inside it", () => {
    const inner = JSON.stringify({
      port: 'the "old" harbour\n',
      token: "olive",
      ships: [1, { cookie: ["x"] }],
    });
    for (const size of [1, 3, 8, Infinity]) {
      const result = copy(wrap(inner), options, size);
      expect(JSON.parse(nested(result.text))).toEqual({
        port: 'the "old" harbour\n',
        token: { excluded: "credential-field" },
        ships: [1, { cookie: { excluded: "credential-field" } }],
      });
      expect(result.withheld.map(([reason]) => reason)).toEqual([
        "credential-field",
        "credential-field",
      ]);
    }
  });

  test("a document cut off at any byte never shows any of the value", () => {
    const inner = JSON.stringify({
      port: "Ithaca",
      authorization: "Bearer olive-branch",
      ships: 12,
    });
    for (let end = 0; end <= inner.length; end++) {
      const result = copy(wrap(inner.slice(0, end), true), options, 4);
      expect(result.valid).toBe(true);
      expect(result.text).not.toContain("Bearer");
      expect(result.text).not.toContain("olive");
      expect(nested(result.text).startsWith(inner.slice(0, Math.min(end, 33)))).toBe(true);
    }
  });

  test("what follows a break in its grammar is withheld", () => {
    const result = copy(wrap('{"ships":12 oops "token":"olive"}'), options);
    expect(nested(result.text)).toBe('{"ships":12 {"excluded":"unsupported"}');
    expect(result.withheld.map(([reason]) => reason)).toEqual(["unsupported"]);
  });

  test("text that is not JSON is copied as it is", () => {
    expect(nested(copy(wrap('ls "the harbour"\n{'), options).text)).toBe('ls "the harbour"\n{');
  });
});

describe("the writer", () => {
  function written(limit: number, write: (out: EvidenceWriter) => void) {
    const sink = new MemorySink(),
      out = new EvidenceWriter(sink, limit);
    write(out);
    out.flush();
    return { sink, out };
  }

  test("escapes text split inside a character, and refuses bytes that are not UTF-8", () => {
    const text = 'Ἰθάκη 🏛 "quoted" back\\slash\n\u0001\u2028';
    const bytes = encoder.encode(text);
    for (let split = 0; split <= bytes.length; split++) {
      let good = false;
      const { sink } = written(1 << 20, (out) => {
        const escaper = new TextEscaper(out);
        good =
          escaper.push(bytes.subarray(0, split)) &&
          escaper.push(bytes.subarray(split)) &&
          escaper.finish();
      });
      expect(good).toBe(true);
      expect(JSON.parse(`"${Buffer.from(sink.bytes()).toString()}"`)).toBe(text);
    }
    const bad = [
      "80",
      "c080",
      "c1bf",
      "e08080",
      "eda080",
      "f0808080",
      "f4908080",
      "f5808080",
      "e282",
      "c3",
      "c328",
    ];
    for (const hex of bad)
      written(1 << 20, (out) => {
        const escaper = new TextEscaper(out);
        expect([hex, escaper.push(Buffer.from(hex, "hex")) && escaper.finish()]).toEqual([
          hex,
          false,
        ]);
      });
  });

  test("base64 does not depend on how the bytes are split", () => {
    const bytes = Uint8Array.from({ length: 200_003 }, (_, at) => (at * 31) & 255);
    for (const size of [1, 2, 4, 1000, 49_153, bytes.length]) {
      const { sink } = written(1 << 20, (out) => {
        const encoder = new Base64Encoder(out);
        for (let at = 0; at < bytes.length; at += size) encoder.push(bytes.subarray(at, at + size));
        encoder.finish();
      });
      expect(Buffer.from(sink.bytes()).toString() === Buffer.from(bytes).toString("base64")).toBe(
        true,
      );
    }
  });

  test("rewinds across what the sink already holds", () => {
    const { sink, out } = written(1 << 20, (writer) => {
      writer.text("kept");
      writer.bytes(new Uint8Array(200_000).fill(0x61));
      writer.rewind(4);
      writer.text(" and more");
    });
    expect(Buffer.from(sink.bytes()).toString()).toBe("kept and more");
    expect(out.length).toBe(13);
  });
});
