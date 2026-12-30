import { describe, expect, test } from "bun:test";

import { acceptMtimeCommand } from "../src/cli/commands/accept-mtime";
import { googleCommand } from "../src/cli/commands/google";
import {
  BOOLEAN_FLAGS,
  VALUE_FLAGS,
  UsageError,
  computeJson,
  parseArgs,
  scanCliArgs,
} from "../src/cli/io";

describe("parseArgs flag consumption", () => {
  // cli-flags checks the declarations. Exercise what the parser actually consumes.
  test("every boolean leaves the following positional alone", () => {
    expect(BOOLEAN_FLAGS.has("json")).toBe(true);
    // Ignored elsewhere, `--revoke` would let a command record the opposite.
    expect(acceptMtimeCommand.flags.boolean).toEqual(["revoke"]);
    for (const key of BOOLEAN_FLAGS) {
      const argv = [`--${key}`, "Ithaca"];
      const local = key === "revoke";
      if (local) expect(() => parseArgs(argv), key).toThrow(`Unknown flag: --${key}`);
      const parsed = local ? parseArgs(argv, true, [], ["revoke"]) : parseArgs(argv);
      expect(parsed, key).toEqual({
        flags: { [key]: true },
        args: ["Ithaca"],
      });
    }
  });

  test("every value flag consumes exactly one word", () => {
    expect(VALUE_FLAGS.has("type")).toBe(true);
    // Calendar values need the Google command's declaration. Accepting them
    // by default could swallow another command's verb (#4223).
    const calendarOnly = new Set(["calendar", "attendees", "duration-minutes", "start", "end"]);
    for (const key of VALUE_FLAGS) {
      const argv = [`--${key}`, "Return to Ithaca", "voyage"];
      const local = calendarOnly.has(key);
      if (local) expect(() => parseArgs(argv), key).toThrow(`Unknown flag: --${key}`);
      const parsed = local ? parseArgs(argv, true, googleCommand.flags.value) : parseArgs(argv);
      expect(parsed, key).toEqual({
        flags: { [key]: "Return to Ithaca" },
        args: ["voyage"],
      });
    }
  });

  test("empty values and negative numbers reach the command for validation", () => {
    expect(parseArgs(["--title", "", "--limit", "-1"])).toEqual({
      flags: { title: "", limit: "-1" },
      args: [],
    });
  });

  test("a missing value stays distinguishable from an absent flag and leaves the next flag intact", () => {
    expect(parseArgs(["--type", "--json", "--limit"])).toEqual({
      flags: { type: true, json: true, limit: true },
      args: [],
    });
  });

  test("interleaved flags preserve positional order and repeated words", () => {
    expect(parseArgs(["Ithaca", "--type", "note", "Troy", "--json", "Ithaca", "Ogygia"])).toEqual({
      flags: { type: "note", json: true },
      args: ["Ithaca", "Troy", "Ithaca", "Ogygia"],
    });
  });

  test("unknown core flags are usage errors naming the rejected flag", () => {
    const parse = () => parseArgs(["Ithaca", "--limti", "2"]);
    expect(parse).toThrow(UsageError);
    expect(parse).toThrow("Unknown flag: --limti");
  });

  test("a module can accept its own flag before the separator", () => {
    expect(parseArgs(["--voyage", "Ithaca", "--", "--voyage"], false)).toEqual({
      flags: { voyage: "Ithaca" },
      args: ["--voyage"],
    });
  });
});

describe("parseArgs end-of-options", () => {
  test("a missing value cannot swallow the separator or reinterpret later flags", () => {
    expect(parseArgs(["--type", "--", "--json", "--", "--type", "note", ""])).toEqual({
      flags: { type: true },
      args: ["--json", "--", "--type", "note", ""],
    });
  });

  test("preserves a --prefixed positional on the validated path", () => {
    expect(parseArgs(["--", "--weird query"])).toEqual({
      args: ["--weird query"],
      flags: {},
    });
  });

  test("preserves a --prefixed positional on the unvalidated path", () => {
    expect(parseArgs(["--", "--module-value"], false)).toEqual({
      args: ["--module-value"],
      flags: {},
    });
  });

  test("drops a trailing separator", () => {
    expect(parseArgs(["--"])).toEqual({ args: [], flags: {} });
  });

  test("treats a second separator as an ordinary positional", () => {
    expect(parseArgs(["--", "--"])).toEqual({ args: ["--"], flags: {} });
  });

  test("still parses flags before the separator", () => {
    expect(parseArgs(["--type", "note", "--include-archived", "--", "--query"])).toEqual({
      args: ["--query"],
      flags: { type: "note", "include-archived": true },
    });
  });
});

describe("global CLI scans", () => {
  test.serial("output defaults to human on a terminal and JSON on a pipe unless overridden", () => {
    const saved = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      expect(computeJson(["list"])).toBe(false);
      expect(computeJson(["list", "--json"])).toBe(true);
      expect(computeJson(["list", "--", "--json"])).toBe(false);

      Object.defineProperty(process.stdout, "isTTY", { value: undefined, configurable: true });
      expect(computeJson(["list"])).toBe(true);
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      expect(computeJson(["list"])).toBe(true);
      expect(computeJson(["list", "--human"])).toBe(false);
      expect(computeJson(["list", "--", "--human"])).toBe(true);
    } finally {
      if (saved) Object.defineProperty(process.stdout, "isTTY", saved);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  test("only the first word can select a command and help can follow other options", () => {
    expect(scanCliArgs(["--help", "search"])).toEqual({ command: undefined, wantsHelp: true });
    expect(scanCliArgs(["search", "--json", "-h"])).toEqual({ command: "search", wantsHelp: true });
    expect(scanCliArgs(["search", "--help", "--", "Ithaca"])).toEqual({
      command: "search",
      wantsHelp: true,
    });
    expect(scanCliArgs(["search", "-harbour", "--", "-h"])).toEqual({
      command: "search",
      wantsHelp: false,
    });
  });

  test("computeJson ignores output flags after the separator", () => {
    expect(computeJson(["--human", "--", "--json"])).toBe(false);
    expect(computeJson(["--json", "--", "--human"])).toBe(true);
  });

  test("help and command detection ignore arguments after the separator", () => {
    expect(scanCliArgs(["search", "--", "--help"])).toEqual({
      command: "search",
      wantsHelp: false,
    });
    expect(scanCliArgs(["--", "search"])).toEqual({
      command: undefined,
      wantsHelp: false,
    });
  });
});
