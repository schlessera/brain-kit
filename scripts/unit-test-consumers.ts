/** Additive unit proof inputs; unresolved imports select their runnable owners. */
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import type { CheckPlan, Workspace } from "./ci-plan";
import { git } from "./lib/git";
import { parseSource, resolveRuntime, resolveTypeOnly } from "./lib/plan-sources";
import { hasAsciiStringEscape, hasAsciiUnicodeEscape, leadingImportsEnd } from "./lib/source";
import { discoverTests, TEST_ROOTS, TOOLING_ROOT } from "./test-shards";

export interface UnitIndirectInput {
  /** Exact call/template expression: a source edit invalidates its declaration. */
  expression: string;
  /** Nonempty verified repository targets (files or directories). */
  targets: string[];
  /** Exact lexical function path disambiguates identical expressions. */
  scope?: string;
}

export interface UnitInputDeclaration {
  owner: string;
  inputs: UnitIndirectInput[];
}

export interface UnitImportGraph {
  tests: string[];
  /** Dependency -> immediate consumers, including statically named fixture scripts. */
  reverse: Map<string, Set<string>>;
  /** Declared directory -> immediate owners (so new/changed descendants select their owners). */
  directoryReverse: Map<string, Set<string>>;
  unresolved: Map<string, string[]>;
  /** Manifest-level declaration errors (malformed JSON, invalid/unused owner): fail closed to all tests. */
  declarationErrors: string[];
}

export const UNIT_PROOF_INPUTS_PATH = "scripts/unit-proof-inputs.json";

const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const sourceExtension = /\.[cm]?[jt]sx?$/i;
const computedSourceTail = /^[^\s"'`]*\.[cm]?[jt]sx?$/i;
const testOrScriptFile = /^(?:tests\/|scripts\/|packages\/[^/]+\/(?:tests|scripts)\/)/;
const inside = (root: string, path: string) => {
  const value = relative(root, path).replaceAll("\\", "/");
  return value && !value.startsWith("../") && !isAbsolute(value) ? value : undefined;
};
const stem = (path: string) => basename(path).replace(/\.[cm]?[jt]sx?$/i, "");

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
  js: new Bun.Transpiler({ loader: "js" }),
  jsx: new Bun.Transpiler({ loader: "jsx" }),
};
const jsxReactTranspilers = {
  tsx: new Bun.Transpiler({
    loader: "tsx",
    tsconfig: { compilerOptions: { jsx: "react" } },
  }),
  jsx: new Bun.Transpiler({
    loader: "jsx",
    tsconfig: { compilerOptions: { jsx: "react" } },
  }),
};
const transpilerFor = (file: string) =>
  /\.tsx$/i.test(file)
    ? transpilers.tsx
    : /\.jsx$/i.test(file)
      ? transpilers.jsx
      : /\.[cm]?js$/i.test(file)
        ? transpilers.js
        : transpilers.ts;

// Bun.Transpiler injects synthetic JSX runtime imports as `require-call` for TSX/JSX files.
// We only skip them when the source text contains no `require`/`createRequire` identifier.
const JSX_SYNTHETIC_IMPORTS = new Set(["react", "react/jsx-runtime", "react/jsx-dev-runtime"]);

// Single combined guard for fast non-test files (Tier 1A): if none of these patterns appear,
// `Bun.Transpiler.scanImports()` (plus leading type-only imports if `type` is present) is exact.
const RAW_UNSAFE_SRC =
  /\b(?:require|createRequire|declare\s+module)\b|["'](?:node:)?module["']|\bimport(?:\s*(?:\(|=|\.\s*meta\b))|\bBun\b|\bmodule\b|\bexport\s+type(?:\s*\*|\s*\{)|\bexport\s*\{[^}]*\btype\b[^}]*\}\s*from\b/;
const RAW_TYPE_IMPORT_HEAD =
  /\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)+type\b|\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:\*(?:\s|\/\*[\s\S]*?\*\/)*as(?:\s|\/\*[\s\S]*?\*\/)+[A-Za-z_$][\w$]*(?:\s|\/\*[\s\S]*?\*\/)*,|[A-Za-z_$][\w$]*(?:\s|\/\*[\s\S]*?\*\/)*,)?(?:\s|\/\*[\s\S]*?\*\/)*\{[^}]*\btype\b/;
const RAW_IMPORT_HEAD = /\bimport(?:\s|\/\*|\/\/|["'{*])/;
const RAW_EXPORT_TYPE_FROM =
  /\bexport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)+type(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:\*(?:(?:\s|\/\*[\s\S]*?\*\/)+as(?:\s|\/\*[\s\S]*?\*\/)+[A-Za-z_$][\w$]*)?|\{[^}]*\})(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*from\b|\bexport(?:\s|\/\*[\s\S]*?\*\/)*\{[^}]*\btype\b[^}]*\}(?:\s|\/\*[\s\S]*?\*\/)*from\b/;
const RAW_DYNAMIC_IMPORT = /\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\(/;
const RAW_IMPORT_EQ = /\bimport(?:\s+type)?\s+[A-Za-z_$][\w$]*\s*=/;
const RAW_LEADING_ATTR = /\b(?:with|assert)\s*\{/;
const RAW_LEADING_DIRECTIVE = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*["']/;
const RAW_DECLARE_MODULE = /\bdeclare\s+module\b/;
const RAW_QUOTED_SIMPLE = /["']([./\w-]+)["']/g;
const SIMPLE_FIXTURE_TOKEN = /^[./\w-]+$/;
const EMBEDDED_FIXTURE_PATH = /(?:^|[\s"'`])([./\w-]+\.[cm]?[jt]sx?)(?=$|[\s"'`?])/g;
const PLAIN_WORD = /^[A-Za-z0-9_-]+$/;

const isIdentStart = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36;
const isIdentPart = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;

const REGEX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function decodeJsString(rawWithQuotes: string): string | null {
  const sc = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    rawWithQuotes,
  );
  const k = sc.scan();
  if (
    k === ts.SyntaxKind.StringLiteral ||
    k === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
    k === ts.SyntaxKind.TemplateHead ||
    k === ts.SyntaxKind.TemplateMiddle ||
    k === ts.SyntaxKind.TemplateTail
  ) {
    return sc.getTokenValue();
  }
  return null;
}

const enum Tok {
  None = 0,
  RegexPre = 1,
  DivPre = 2,
  Dot = 3,
  QDot = 4,
  Colon = 5,
  LParen = 6,
  RParen = 7,
  LBracket = 8,
  LBrace = 9,
  RBrace = 10,
  Comma = 11,
  Eq = 12,
  Arrow = 13,
  Plus = 14,
  Typeof = 15,
  Ident = 16,
  Str = 17,
}

interface FastFileImports {
  imports: Array<{ specifier: string; typeOnly: boolean; allowNodeModule?: boolean }>;
  fixtureStrings: string[];
  unresolved?: string[];
}

/** Extracts static `import` declarations from a leading import prefix already bounded by `leadingImportsEnd`. */
function scanLeadingImports(
  prefix: string,
): Array<{ specifier: string; typeOnly: boolean }> | null {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    prefix,
  );
  const imports: Array<{ specifier: string; typeOnly: boolean }> = [];
  let tok = scanner.scan();
  while (tok === ts.SyntaxKind.StringLiteral) {
    tok = scanner.scan();
    if (tok === ts.SyntaxKind.SemicolonToken) tok = scanner.scan();
  }
  while (tok === ts.SyntaxKind.ImportKeyword) {
    let isTypeOnly = false;
    tok = scanner.scan();
    if (tok === ts.SyntaxKind.StringLiteral) {
      const spec = scanner.getTokenValue();
      if (spec === "module" || spec === "node:module") return null;
      imports.push({ specifier: spec, typeOnly: false });
      tok = scanner.scan();
    } else {
      if (tok === ts.SyntaxKind.TypeKeyword) {
        const after = scanner.scan();
        if (
          after !== ts.SyntaxKind.FromKeyword &&
          after !== ts.SyntaxKind.CommaToken &&
          after !== ts.SyntaxKind.EqualsToken
        ) {
          isTypeOnly = true;
          tok = after;
        } else {
          tok = after;
        }
      }
      let braceDepth = 0;
      let found = false;
      while (tok !== ts.SyntaxKind.EndOfFileToken) {
        if (braceDepth === 0 && tok === ts.SyntaxKind.EqualsToken) return null;
        if (tok === ts.SyntaxKind.OpenBraceToken) braceDepth++;
        else if (tok === ts.SyntaxKind.CloseBraceToken) braceDepth--;
        else if (braceDepth === 0 && tok === ts.SyntaxKind.FromKeyword) {
          tok = scanner.scan();
          if (tok !== ts.SyntaxKind.StringLiteral) return null;
          const spec = scanner.getTokenValue();
          if (!isTypeOnly && (spec === "module" || spec === "node:module")) return null;
          imports.push({ specifier: spec, typeOnly: isTypeOnly });
          found = true;
          tok = scanner.scan();
          break;
        }
        tok = scanner.scan();
      }
      if (!found) return null;
    }
    if (
      tok === ts.SyntaxKind.WithKeyword ||
      tok === ts.SyntaxKind.AssertKeyword ||
      (tok === ts.SyntaxKind.Identifier && scanner.getTokenValue() === "assert")
    ) {
      tok = scanner.scan();
      if (tok !== ts.SyntaxKind.OpenBraceToken) return null;
      let depth = 1;
      tok = scanner.scan();
      while (depth > 0 && tok !== ts.SyntaxKind.EndOfFileToken) {
        if (tok === ts.SyntaxKind.OpenBraceToken) depth++;
        else if (tok === ts.SyntaxKind.CloseBraceToken) depth--;
        tok = scanner.scan();
      }
      if (depth !== 0) return null;
    }
    if (tok === ts.SyntaxKind.SemicolonToken) tok = scanner.scan();
  }
  return tok === ts.SyntaxKind.EndOfFileToken ? imports : null;
}

function mightMatchFixture(text: string, fixtures: Map<string, string[]>): boolean {
  if (!text) return false;
  if (PLAIN_WORD.test(text)) return fixtures.has(text);
  if (SIMPLE_FIXTURE_TOKEN.test(text)) return fixtures.has(stem(text));
  if (!text.includes(".")) return false;
  for (const match of text.matchAll(EMBEDDED_FIXTURE_PATH)) {
    if (fixtures.has(stem(match[1]!))) return true;
  }
  return false;
}

function skipWsComments(s: string, i: number, n: number): number {
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c <= 32 || c === 0xfeff) {
      i++;
      continue;
    }
    if (c === 47) {
      const next = s.charCodeAt(i + 1);
      if (next === 47) {
        const nl = s.indexOf("\n", i + 2);
        i = nl === -1 ? n : nl + 1;
        continue;
      }
      if (next === 42) {
        const close = s.indexOf("*/", i + 2);
        i = close === -1 ? n : close + 2;
        continue;
      }
    }
    break;
  }
  return i;
}

function readStringLiteral(
  s: string,
  start: number,
  n: number,
): { val: string; next: number } | null {
  const quote = s.charCodeAt(start);
  let i = start + 1;
  let hasEscape = false;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 92) {
      hasEscape = true;
      i += 2;
      continue;
    }
    if (c === quote) {
      i++;
      const val = hasEscape ? decodeJsString(s.slice(start, i)) : s.slice(start + 1, i - 1);
      return val === null ? null : { val, next: i };
    }
    if (c === 10 || c === 13) return null;
    i++;
  }
  return null;
}

interface ScanImportResult {
  next: number;
  lastTok: Tok;
  importEntry?: { specifier: string; typeOnly: boolean; allowNodeModule?: boolean };
  dynImport?: boolean;
  fixture?: string;
}

function handleImportKeyword(
  s: string,
  afterKw: number,
  n: number,
  lastTok: Tok,
  isTestOrScript: boolean,
  fixtures: Map<string, string[]>,
  scannedDynSet: Set<string> | undefined,
): ScanImportResult | null {
  if (lastTok === Tok.Dot || lastTok === Tok.QDot) {
    return { next: afterKw, lastTok: Tok.Ident };
  }
  let i = skipWsComments(s, afterKw, n);
  const pc = s.charCodeAt(i);
  if (pc === 58 /* ':' */) {
    return { next: afterKw, lastTok: Tok.Ident };
  }
  if (pc === 40 /* '(' */) {
    i = skipWsComments(s, i + 1, n);
    const argC = s.charCodeAt(i);
    let argVal: string | null = null;
    if (argC === 96) {
      const sStart = i;
      i++;
      let hasEsc = false;
      let ok = false;
      while (i < n) {
        const tc = s.charCodeAt(i);
        if (tc === 92) {
          hasEsc = true;
          i += 2;
          continue;
        }
        if (tc === 36 && s.charCodeAt(i + 1) === 123) break;
        if (tc === 96) {
          i++;
          argVal = hasEsc ? decodeJsString(s.slice(sStart, i)) : s.slice(sStart + 1, i - 1);
          ok = true;
          break;
        }
        i++;
      }
      if (!ok || argVal === null) return null;
    } else if (argC === 34 || argC === 39) {
      const r = readStringLiteral(s, i, n);
      if (!r) return null;
      argVal = r.val;
      i = r.next;
    } else {
      return null;
    }
    i = skipWsComments(s, i, n);
    if (s.charCodeAt(i) !== 41 /* ')' */) return null;
    i++;
    const isTypeImportNode = lastTok === Tok.Typeof || !scannedDynSet?.has(argVal);
    if (!isTypeImportNode && (argVal === "module" || argVal === "node:module")) return null;
    return {
      next: i,
      lastTok: Tok.RParen,
      importEntry: { specifier: argVal, typeOnly: isTypeImportNode },
      dynImport: !isTypeImportNode,
      fixture: isTestOrScript && mightMatchFixture(argVal, fixtures) ? argVal : undefined,
    };
  }
  if (pc === 46 /* '.' */) {
    i = skipWsComments(s, i + 1, n);
    const ms = i;
    while (i < n && isIdentPart(s.charCodeAt(i))) i++;
    if (i - ms !== 4 || s.slice(ms, i) !== "meta") return null;
    i = skipWsComments(s, i, n);
    if (s.charCodeAt(i) !== 46) return null;
    i = skipWsComments(s, i + 1, n);
    const ps = i;
    while (i < n && isIdentPart(s.charCodeAt(i))) i++;
    if (i === ps) return null;
    const prop = s.slice(ps, i);
    if (prop === "resolve" || prop === "resolveSync" || prop === "require" || prop === "glob")
      return null;
    return { next: i, lastTok: Tok.Ident };
  }
  if (pc === 34 || pc === 39) {
    const r = readStringLiteral(s, i, n);
    if (!r) return null;
    if (r.val === "module" || r.val === "node:module") return null;
    return { next: r.next, lastTok: Tok.Str, importEntry: { specifier: r.val, typeOnly: false } };
  }
  let isTypeOnly = false;
  if (isIdentStart(pc)) {
    let tsEnd = i + 1;
    while (tsEnd < n && isIdentPart(s.charCodeAt(tsEnd))) tsEnd++;
    if (tsEnd - i === 4 && s.slice(i, tsEnd) === "type") {
      const afterType = skipWsComments(s, tsEnd, n);
      const nc = s.charCodeAt(afterType);
      let isFrom = false;
      if (nc === 102 /* 'f' */) {
        let fe = afterType + 1;
        while (fe < n && isIdentPart(s.charCodeAt(fe))) fe++;
        if (fe - afterType === 4 && s.slice(afterType, fe) === "from") isFrom = true;
      }
      if (!isFrom && nc !== 44 /* ',' */ && nc !== 61 /* '=' */) {
        isTypeOnly = true;
        i = afterType;
      }
    }
  }
  let braceDepth = 0;
  let clauseSafeForNodeModule = s.charCodeAt(i) === 123;
  let namedCount = 0;
  let sawAsInClause = false;
  while (i < n) {
    i = skipWsComments(s, i, n);
    if (i >= n) return null;
    const ch = s.charCodeAt(i);
    if (braceDepth === 0 && ch === 61 /* '=' */) return null;
    if (isTestOrScript && (ch === 34 || ch === 39)) return null;
    if (ch === 123) {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === 125) {
      braceDepth--;
      i++;
      continue;
    }
    if (ch === 44 || ch === 42) {
      if (ch === 42) clauseSafeForNodeModule = false;
      i++;
      continue;
    }
    if (isIdentStart(ch)) {
      const ws = i;
      i++;
      while (i < n && isIdentPart(s.charCodeAt(i))) i++;
      const wl = i - ws;
      if (braceDepth === 0 && wl === 4 && ch === 102 && s.slice(ws, i) === "from") {
        i = skipWsComments(s, i, n);
        const qc = s.charCodeAt(i);
        if (qc !== 34 && qc !== 39) return null;
        const r = readStringLiteral(s, i, n);
        if (!r) return null;
        const spec = r.val;
        const isNodeMod = spec === "module" || spec === "node:module";
        const allowNodeModule =
          !isTypeOnly && isNodeMod && clauseSafeForNodeModule && namedCount > 0 && !sawAsInClause;
        if (!isTypeOnly && isNodeMod && !allowNodeModule) return null;
        return {
          next: r.next,
          lastTok: Tok.Str,
          importEntry: { specifier: spec, typeOnly: isTypeOnly, allowNodeModule },
        };
      }
      if (braceDepth === 1 && clauseSafeForNodeModule) {
        const w = s.slice(ws, i);
        if (w === "as") {
          sawAsInClause = true;
          clauseSafeForNodeModule = false;
        } else if (w === "builtinModules" || w === "createRequire") {
          namedCount++;
        } else {
          clauseSafeForNodeModule = false;
        }
      }
      continue;
    }
    if (ch === 34 || ch === 39) {
      const r = readStringLiteral(s, i, n);
      if (!r) return null;
      i = r.next;
      clauseSafeForNodeModule = false;
      continue;
    }
    return null;
  }
  return null;
}

function handleExportKeyword(
  s: string,
  afterKw: number,
  n: number,
  lastTok: Tok,
  isTestOrScript: boolean,
): ScanImportResult | null {
  if (lastTok === Tok.Dot || lastTok === Tok.QDot) {
    return { next: afterKw, lastTok: Tok.Ident };
  }
  let i = skipWsComments(s, afterKw, n);
  let ch = s.charCodeAt(i);
  let isTypeOnly = false;
  if (ch === 116 /* 't' */) {
    let te = i + 1;
    while (te < n && isIdentPart(s.charCodeAt(te))) te++;
    if (te - i === 4 && s.slice(i, te) === "type") {
      const afterType = skipWsComments(s, te, n);
      const nc = s.charCodeAt(afterType);
      if (nc === 42 || nc === 123) {
        isTypeOnly = true;
        i = afterType;
        ch = nc;
      } else {
        return { next: afterKw, lastTok: Tok.RegexPre };
      }
    }
  }
  if (ch === 42 /* '*' */) {
    i = skipWsComments(s, i + 1, n);
    if (!isIdentStart(s.charCodeAt(i))) return null;
    const ws = i;
    i++;
    while (i < n && isIdentPart(s.charCodeAt(i))) i++;
    const w = s.slice(ws, i);
    if (w === "as") {
      i = skipWsComments(s, i, n);
      const nc = s.charCodeAt(i);
      if (nc === 34 || nc === 39) {
        if (isTestOrScript) return null;
        const r = readStringLiteral(s, i, n);
        if (!r) return null;
        i = r.next;
      } else if (isIdentStart(nc)) {
        while (i < n && isIdentPart(s.charCodeAt(i))) i++;
      } else {
        return null;
      }
      i = skipWsComments(s, i, n);
      const fs = i;
      while (i < n && isIdentPart(s.charCodeAt(i))) i++;
      if (s.slice(fs, i) !== "from") return null;
    } else if (w !== "from") {
      return null;
    }
    i = skipWsComments(s, i, n);
    const qc = s.charCodeAt(i);
    if (qc !== 34 && qc !== 39) return null;
    const r = readStringLiteral(s, i, n);
    if (!r) return null;
    if (!isTypeOnly && (r.val === "module" || r.val === "node:module")) return null;
    return {
      next: r.next,
      lastTok: Tok.Str,
      importEntry: { specifier: r.val, typeOnly: isTypeOnly },
    };
  }
  if (ch === 123 /* '{' */) {
    i++;
    let depth = 1;
    while (depth > 0 && i < n) {
      i = skipWsComments(s, i, n);
      const bc = s.charCodeAt(i);
      if (bc === 123) {
        depth++;
        i++;
      } else if (bc === 125) {
        depth--;
        i++;
      } else if (bc === 34 || bc === 39) {
        if (isTestOrScript) return null;
        const r = readStringLiteral(s, i, n);
        if (!r) return null;
        i = r.next;
      } else {
        i++;
      }
    }
    if (depth !== 0) return null;
    const afterBrace = i;
    const fPos = skipWsComments(s, afterBrace, n);
    if (s.charCodeAt(fPos) === 102 /* 'f' */) {
      let fe = fPos + 1;
      while (fe < n && isIdentPart(s.charCodeAt(fe))) fe++;
      if (fe - fPos === 4 && s.slice(fPos, fe) === "from") {
        const qPos = skipWsComments(s, fe, n);
        const qc = s.charCodeAt(qPos);
        if (qc !== 34 && qc !== 39) return null;
        const r = readStringLiteral(s, qPos, n);
        if (!r) return null;
        if (!isTypeOnly && (r.val === "module" || r.val === "node:module")) return null;
        return {
          next: r.next,
          lastTok: Tok.Str,
          importEntry: { specifier: r.val, typeOnly: isTypeOnly },
        };
      }
    }
    return { next: afterBrace, lastTok: Tok.RBrace };
  }
  return { next: afterKw, lastTok: Tok.RegexPre };
}

/**
 * Tight register-local single-pass scanner for non-JSX files without unicode escapes.
 * Zero nested closures capturing the loop index `i`, so JavaScriptCore compiles it in FTL.
 */
function fastScanBody(
  s: string,
  isTestOrScript: boolean,
  fixtures: Map<string, string[]>,
  expectedDynImports: number,
  scannedDynSet: Set<string> | undefined,
  trackJsx: boolean,
  initialImports?: Array<{ specifier: string; typeOnly: boolean; allowNodeModule?: boolean }>,
): FastFileImports | null {
  const imports: Array<{ specifier: string; typeOnly: boolean; allowNodeModule?: boolean }> =
    initialImports ? [...initialImports] : [];
  const fixtureStrings: string[] = [];
  const unresolvedReasons: string[] = [];
  const tplBraceStack: number[] = [];
  const createElStack: Array<{
    parenDepth: number;
    braceDepth: number;
    bracketDepth: number;
    argIndex: number;
  }> = [];
  let parenDepth = 0;
  let braceDepthAll = 0;
  let bracketDepth = 0;
  const n = s.length;
  let i = 0;
  let lastTok = Tok.RegexPre;
  let lastIdentStart = 0;
  let lastIdentEnd = 0;
  let prevIdentWasSpyOn = false;
  let dynImportCallsSeen = 0;

  while (i < n) {
    const c = s.charCodeAt(i);
    if (c <= 32 || c === 0xfeff) {
      i++;
      continue;
    }

    // String literals: " or '
    if (c === 34 || c === 39) {
      const fullStart = i;
      const contentStart = i + 1;
      i++;
      let hasEscape = false;
      let isPlainWord = true;
      let isSimpleToken = true;
      let hasDot = false;
      let closed = false;
      while (i < n) {
        const ch = s.charCodeAt(i);
        if (ch === 92) {
          hasEscape = true;
          i += 2;
          continue;
        }
        if (ch === c) {
          closed = true;
          i++;
          break;
        }
        if (ch === 10 || ch === 13) return null;
        if (isTestOrScript && !hasEscape) {
          if (ch === 46) {
            hasDot = true;
            isPlainWord = false;
          } else if (ch === 47) {
            isPlainWord = false;
          } else if (!(
            (ch >= 97 && ch <= 122) ||
            (ch >= 65 && ch <= 90) ||
            (ch >= 48 && ch <= 57) ||
            ch === 95 ||
            ch === 45
          )) {
            isPlainWord = false;
            isSimpleToken = false;
          }
        }
        i++;
      }
      if (!closed) return null;
      if (isTestOrScript) {
        const contentEnd = i - 1;
        let candidate: string | undefined;
        if (lastTok === Tok.Plus) {
          const val = hasEscape
            ? decodeJsString(s.slice(fullStart, i))
            : s.slice(contentStart, contentEnd);
          if (val === null) return null;
          if (computedSourceTail.test(val)) return null;
          if (mightMatchFixture(val, fixtures)) candidate = val;
        } else if (!hasEscape) {
          if (contentEnd > contentStart) {
            if (isPlainWord) {
              const sub = s.slice(contentStart, contentEnd);
              if (fixtures.has(sub)) candidate = sub;
            } else if (isSimpleToken || hasDot) {
              const sub = s.slice(contentStart, contentEnd);
              if (mightMatchFixture(sub, fixtures)) candidate = sub;
            }
          }
        } else {
          const val = decodeJsString(s.slice(fullStart, i));
          if (val === null) return null;
          if (mightMatchFixture(val, fixtures)) candidate = val;
        }
        if (candidate !== undefined) {
          if (trackJsx && createElStack.length) {
            const top = createElStack[createElStack.length - 1]!;
            if (
              top.parenDepth === parenDepth &&
              top.braceDepth === braceDepthAll &&
              top.bracketDepth === bracketDepth
            ) {
              if (top.argIndex === 0) candidate = undefined;
              else if (top.argIndex >= 2) return null;
            }
          }
          if (candidate !== undefined) fixtureStrings.push(candidate);
        }
      }
      lastTok = Tok.Str;
      prevIdentWasSpyOn = false;
      continue;
    }

    // Template literal start ` or template continuation after }
    if (
      c === 96 ||
      (c === 125 && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === 0)
    ) {
      const isTail = c === 125;
      if (isTail) tplBraceStack.pop();
      const contentStart = i + 1;
      i++;
      let hasEscape = false;
      let isPlainWord = true;
      let isSimpleToken = true;
      let hasDot = false;
      let done = false;
      while (i < n) {
        const ch = s.charCodeAt(i);
        if (ch === 92) {
          hasEscape = true;
          i += 2;
          continue;
        }
        if (ch === 96) {
          const contentEnd = i;
          i++;
          if (isTestOrScript) {
            if (isTail) {
              const val = hasEscape
                ? decodeJsString("`" + s.slice(contentStart, contentEnd) + "`")
                : s.slice(contentStart, contentEnd);
              if (val === null) return null;
              if (computedSourceTail.test(val)) return null;
              if (mightMatchFixture(val, fixtures)) fixtureStrings.push(val);
            } else if (lastTok === Tok.Plus) {
              const val = hasEscape
                ? decodeJsString("`" + s.slice(contentStart, contentEnd) + "`")
                : s.slice(contentStart, contentEnd);
              if (val === null) return null;
              if (computedSourceTail.test(val)) return null;
              if (mightMatchFixture(val, fixtures)) fixtureStrings.push(val);
            } else if (!hasEscape) {
              if (contentEnd > contentStart) {
                if (isPlainWord) {
                  const sub = s.slice(contentStart, contentEnd);
                  if (fixtures.has(sub)) fixtureStrings.push(sub);
                } else if (isSimpleToken || hasDot) {
                  const sub = s.slice(contentStart, contentEnd);
                  if (mightMatchFixture(sub, fixtures)) fixtureStrings.push(sub);
                }
              }
            } else {
              const val = decodeJsString("`" + s.slice(contentStart, contentEnd) + "`");
              if (val === null) return null;
              if (mightMatchFixture(val, fixtures)) fixtureStrings.push(val);
            }
          }
          lastTok = Tok.Str;
          prevIdentWasSpyOn = false;
          done = true;
          break;
        }
        if (ch === 36 && s.charCodeAt(i + 1) === 123) {
          const contentEnd = i;
          i += 2;
          tplBraceStack.push(0);
          if (isTestOrScript) {
            if (!hasEscape) {
              if (contentEnd > contentStart) {
                if (isPlainWord) {
                  const sub = s.slice(contentStart, contentEnd);
                  if (fixtures.has(sub)) fixtureStrings.push(sub);
                } else if (isSimpleToken || hasDot) {
                  const sub = s.slice(contentStart, contentEnd);
                  if (mightMatchFixture(sub, fixtures)) fixtureStrings.push(sub);
                }
              }
            } else {
              const val = decodeJsString("`" + s.slice(contentStart, contentEnd) + "`");
              if (val === null) return null;
              if (mightMatchFixture(val, fixtures)) fixtureStrings.push(val);
            }
          }
          lastTok = Tok.RegexPre;
          prevIdentWasSpyOn = false;
          done = true;
          break;
        }
        if (isTestOrScript && !hasEscape) {
          if (ch === 46) {
            hasDot = true;
            isPlainWord = false;
          } else if (ch === 47) {
            isPlainWord = false;
          } else if (!(
            (ch >= 97 && ch <= 122) ||
            (ch >= 65 && ch <= 90) ||
            (ch >= 48 && ch <= 57) ||
            ch === 95 ||
            ch === 45
          )) {
            isPlainWord = false;
            isSimpleToken = false;
          }
        }
        i++;
      }
      if (!done) return null;
      continue;
    }

    // Slash: comment, regex, or division
    if (c === 47) {
      const next = s.charCodeAt(i + 1);
      if (next === 47) {
        const nl = s.indexOf("\n", i + 2);
        i = nl === -1 ? n : nl + 1;
        continue;
      }
      if (next === 42) {
        const close = s.indexOf("*/", i + 2);
        if (close === -1) return null;
        i = close + 2;
        continue;
      }
      if (
        lastTok === Tok.RegexPre ||
        lastTok === Tok.LParen ||
        lastTok === Tok.LBracket ||
        lastTok === Tok.LBrace ||
        lastTok === Tok.Comma ||
        lastTok === Tok.Colon ||
        lastTok === Tok.Eq ||
        lastTok === Tok.Arrow ||
        lastTok === Tok.Plus ||
        lastTok === Tok.Typeof ||
        (lastTok === Tok.Ident &&
          lastIdentEnd > lastIdentStart &&
          lastIdentEnd - lastIdentStart <= 10 &&
          REGEX_KEYWORDS.has(s.slice(lastIdentStart, lastIdentEnd)))
      ) {
        i++;
        let inClass = false;
        let closed = false;
        while (i < n) {
          const ch = s.charCodeAt(i);
          if (ch === 92) {
            i += 2;
            continue;
          }
          if (ch === 91) inClass = true;
          else if (ch === 93) inClass = false;
          else if (ch === 47 && !inClass) {
            i++;
            while (i < n && isIdentPart(s.charCodeAt(i))) i++;
            closed = true;
            break;
          } else if (ch === 10 || ch === 13) {
            return null;
          }
          i++;
        }
        if (!closed) return null;
        lastTok = Tok.DivPre;
        prevIdentWasSpyOn = false;
        continue;
      }
      if (lastTok === Tok.RParen) {
        const nextSlash = s.indexOf("/", i + 1);
        const nextLine = s.indexOf("\n", i + 1);
        if (nextSlash !== -1 && (nextLine === -1 || nextSlash < nextLine)) return null;
        i += next === 61 ? 2 : 1;
        lastTok = Tok.RegexPre;
        prevIdentWasSpyOn = false;
        continue;
      }
      if (lastTok === Tok.DivPre || lastTok === Tok.Ident || lastTok === Tok.Str) {
        i += next === 61 ? 2 : 1;
        lastTok = Tok.RegexPre;
        prevIdentWasSpyOn = false;
        continue;
      }
      return null;
    }

    // Identifiers and keywords
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(s.charCodeAt(i))) i++;
      if (i < n && s.charCodeAt(i) >= 128) return null;
      const len = i - start;

      if (len === 6 && c === 105 /* 'i' */ && s.slice(start, i) === "import") {
        const res = handleImportKeyword(s, i, n, lastTok, isTestOrScript, fixtures, scannedDynSet);
        if (!res) return null;
        i = res.next;
        lastTok = res.lastTok;
        lastIdentStart = 0;
        lastIdentEnd = 0;
        if (res.importEntry) imports.push(res.importEntry);
        if (res.dynImport) dynImportCallsSeen++;
        if (res.fixture) fixtureStrings.push(res.fixture);
        prevIdentWasSpyOn = false;
        continue;
      }
      if (len === 6 && c === 101 /* 'e' */ && s.slice(start, i) === "export") {
        const res = handleExportKeyword(s, i, n, lastTok, isTestOrScript);
        if (!res) return null;
        i = res.next;
        lastTok = res.lastTok;
        lastIdentStart = 0;
        lastIdentEnd = 0;
        if (res.importEntry) imports.push(res.importEntry);
        prevIdentWasSpyOn = false;
        continue;
      }
      if (len === 7 && c === 114 /* 'r' */ && s.slice(start, i) === "require") {
        return null;
      }
      if (len === 13 && c === 99 /* 'c' */ && s.slice(start, i) === "createRequire") {
        return null;
      }
      if (len === 3 && c === 66 /* 'B' */ && s.slice(start, i) === "Bun") {
        if (lastTok !== Tok.Dot && lastTok !== Tok.QDot && lastTok !== Tok.Typeof) {
          const pPos = skipWsComments(s, i, n);
          const pc = s.charCodeAt(pPos);
          if (pc === 46 || (pc === 63 && s.charCodeAt(pPos + 1) === 46)) {
            let p = skipWsComments(s, pPos + (pc === 63 ? 2 : 1), n);
            const ps = p;
            if (!isIdentStart(s.charCodeAt(p))) return null;
            p++;
            while (p < n && isIdentPart(s.charCodeAt(p))) p++;
            const prop = s.slice(ps, p);
            if (prop === "resolve" || prop === "resolveSync" || prop === "require") return null;
            i = p;
            lastTok = Tok.Ident;
            lastIdentStart = 0;
            lastIdentEnd = 0;
            prevIdentWasSpyOn = false;
            continue;
          }
          if (pc === 58) {
            lastTok = Tok.Ident;
            lastIdentStart = 0;
            lastIdentEnd = 0;
            prevIdentWasSpyOn = false;
            continue;
          }
          if (prevIdentWasSpyOn && lastTok === Tok.LParen && pc === 44) {
            const afterComma = skipWsComments(s, pPos + 1, n);
            const qc = s.charCodeAt(afterComma);
            if (qc === 34 || qc === 39) {
              unresolvedReasons.push("Unsupported loader object or resolver alias");
              lastTok = Tok.Ident;
              lastIdentStart = 0;
              lastIdentEnd = 0;
              prevIdentWasSpyOn = false;
              continue;
            }
          }
          return null;
        }
        lastTok = Tok.Ident;
        lastIdentStart = 0;
        lastIdentEnd = 0;
        prevIdentWasSpyOn = false;
        continue;
      }
      if (len === 6 && c === 109 /* 'm' */ && s.slice(start, i) === "module") {
        if (lastTok !== Tok.Dot && lastTok !== Tok.QDot) {
          const pPos = skipWsComments(s, i, n);
          const pc = s.charCodeAt(pPos);
          if (pc === 46 || (pc === 63 && s.charCodeAt(pPos + 1) === 46)) {
            let p = skipWsComments(s, pPos + (pc === 63 ? 2 : 1), n);
            const ps = p;
            if (!isIdentStart(s.charCodeAt(p))) return null;
            p++;
            while (p < n && isIdentPart(s.charCodeAt(p))) p++;
            const prop = s.slice(ps, p);
            if (
              prop === "require" ||
              prop === "createRequire" ||
              prop === "_load" ||
              prop === "constructor"
            )
              return null;
            i = p;
            lastTok = Tok.Ident;
            lastIdentStart = 0;
            lastIdentEnd = 0;
            prevIdentWasSpyOn = false;
            continue;
          }
          if (pc === 91 || lastTok === Tok.Eq || lastTok === Tok.LParen || lastTok === Tok.Comma) {
            const isArrow = pc === 61 && s.charCodeAt(pPos + 1) === 62;
            if (pc !== 58 && !isArrow) return null;
          }
        }
        lastTok = Tok.Ident;
        lastIdentStart = 0;
        lastIdentEnd = 0;
        prevIdentWasSpyOn = false;
        continue;
      }
      if (trackJsx && len === 5 && c === 82 /* 'R' */ && s.slice(start, i) === "React") {
        const dPos = skipWsComments(s, i, n);
        if (s.charCodeAt(dPos) === 46) {
          let p = skipWsComments(s, dPos + 1, n);
          const ps = p;
          while (p < n && isIdentPart(s.charCodeAt(p))) p++;
          if (p - ps === 13 && s.slice(ps, p) === "createElement") {
            const lp = skipWsComments(s, p, n);
            if (s.charCodeAt(lp) === 40) {
              i = lp + 1;
              parenDepth++;
              createElStack.push({
                parenDepth,
                braceDepth: braceDepthAll,
                bracketDepth,
                argIndex: 0,
              });
              lastTok = Tok.LParen;
              prevIdentWasSpyOn = false;
              continue;
            }
          }
        }
      }
      if (len === 6 && c === 116 /* 't' */ && s.slice(start, i) === "typeof") {
        lastTok = Tok.Typeof;
        lastIdentStart = 0;
        lastIdentEnd = 0;
        prevIdentWasSpyOn = false;
        continue;
      }
      if (len === 5 && c === 115 /* 's' */ && s.slice(start, i) === "spyOn") {
        lastTok = Tok.Ident;
        lastIdentStart = start;
        lastIdentEnd = i;
        prevIdentWasSpyOn = true;
        continue;
      }
      lastTok = Tok.Ident;
      lastIdentStart = start;
      lastIdentEnd = i;
      prevIdentWasSpyOn = false;
      continue;
    }

    // Numbers
    if (c >= 48 && c <= 57) {
      i++;
      while (i < n) {
        const ch = s.charCodeAt(i);
        if (
          (ch >= 48 && ch <= 57) ||
          (ch >= 65 && ch <= 90) ||
          (ch >= 97 && ch <= 122) ||
          ch === 95 ||
          ch === 46
        ) {
          i++;
        } else {
          break;
        }
      }
      lastTok = Tok.DivPre;
      prevIdentWasSpyOn = false;
      continue;
    }

    // Punctuation & delimiters
    switch (c) {
      case 40: // (
        if (trackJsx) parenDepth++;
        lastTok = Tok.LParen;
        i++;
        continue;
      case 41: // )
        if (trackJsx) {
          const top = createElStack[createElStack.length - 1];
          if (top && top.parenDepth === parenDepth) createElStack.pop();
          parenDepth--;
        }
        lastTok = Tok.RParen;
        prevIdentWasSpyOn = false;
        i++;
        continue;
      case 123: // {
        if (tplBraceStack.length) tplBraceStack[tplBraceStack.length - 1]!++;
        if (trackJsx) braceDepthAll++;
        lastTok = Tok.LBrace;
        prevIdentWasSpyOn = false;
        i++;
        continue;
      case 125: // }
        if (tplBraceStack.length) tplBraceStack[tplBraceStack.length - 1]!--;
        if (trackJsx) braceDepthAll--;
        lastTok = Tok.RBrace;
        prevIdentWasSpyOn = false;
        i++;
        continue;
      case 91: // [
        if (trackJsx) bracketDepth++;
        lastTok = Tok.LBracket;
        prevIdentWasSpyOn = false;
        i++;
        continue;
      case 93: // ]
        if (trackJsx) bracketDepth--;
        lastTok = Tok.DivPre;
        prevIdentWasSpyOn = false;
        i++;
        continue;
      case 44: // ,
        if (trackJsx && createElStack.length) {
          const top = createElStack[createElStack.length - 1]!;
          if (
            top.parenDepth === parenDepth &&
            top.braceDepth === braceDepthAll &&
            top.bracketDepth === bracketDepth
          ) {
            top.argIndex++;
          }
        }
        lastTok = Tok.Comma;
        prevIdentWasSpyOn = false;
        i++;
        continue;
      case 46: // .
        if (s.charCodeAt(i + 1) === 46 && s.charCodeAt(i + 2) === 46) {
          i += 3;
          lastTok = Tok.RegexPre;
        } else {
          i++;
          lastTok = Tok.Dot;
        }
        prevIdentWasSpyOn = false;
        continue;
      case 63: // ?
        if (s.charCodeAt(i + 1) === 46) {
          const afterDot = s.charCodeAt(i + 2);
          if (!(afterDot >= 48 && afterDot <= 57)) {
            i += 2;
            lastTok = Tok.QDot;
            prevIdentWasSpyOn = false;
            continue;
          }
        }
        i++;
        lastTok = Tok.RegexPre;
        prevIdentWasSpyOn = false;
        continue;
      case 58: // :
        i++;
        lastTok = Tok.Colon;
        prevIdentWasSpyOn = false;
        continue;
      case 61: // =
        if (s.charCodeAt(i + 1) === 62) {
          i += 2;
          lastTok = Tok.Arrow;
        } else if (s.charCodeAt(i + 1) === 61) {
          i += s.charCodeAt(i + 2) === 61 ? 3 : 2;
          lastTok = Tok.RegexPre;
        } else {
          i++;
          lastTok = Tok.Eq;
        }
        prevIdentWasSpyOn = false;
        continue;
      case 43: // +
        if (s.charCodeAt(i + 1) === 43) {
          i += 2;
          lastTok = Tok.DivPre;
        } else if (s.charCodeAt(i + 1) === 61) {
          i += 2;
          lastTok = Tok.RegexPre;
        } else {
          i++;
          lastTok = Tok.Plus;
        }
        prevIdentWasSpyOn = false;
        continue;
      case 45: // -
        if (s.charCodeAt(i + 1) === 45) {
          i += 2;
          lastTok = Tok.DivPre;
        } else {
          i++;
          lastTok = Tok.RegexPre;
        }
        prevIdentWasSpyOn = false;
        continue;
      case 33: // !
        if (
          s.charCodeAt(i + 1) !== 61 &&
          (lastTok === Tok.Ident || lastTok === Tok.RParen || lastTok === Tok.DivPre)
        ) {
          i++;
          lastTok = Tok.DivPre;
        } else {
          i++;
          lastTok = Tok.RegexPre;
        }
        prevIdentWasSpyOn = false;
        continue;
      case 59: // ;
      case 126: // ~
      case 42: // *
      case 37: // %
      case 60: // <
      case 62: // >
      case 38: // &
      case 124: // |
      case 94: // ^
        i++;
        lastTok = Tok.RegexPre;
        prevIdentWasSpyOn = false;
        continue;
      default:
        i++;
        lastTok = Tok.None;
        prevIdentWasSpyOn = false;
        continue;
    }
  }

  if (dynImportCallsSeen !== expectedDynImports) return null;
  return {
    imports,
    fixtureStrings,
    unresolved: unresolvedReasons.length ? unresolvedReasons : undefined,
  };
}

/**
 * Fast-path import and fixture-string extractor backed by `Bun.Transpiler.scanImports()` and,
 * when test/script files or comments/type-only imports require lexical inspection, a
 * register-local single-pass scanner (plus `jsx: "react"` transpilation with exact TS-type
 * fixture preservation verification for TSX/JSX). Returns `null` to fall back to
 * `ts.createSourceFile` on any dynamic/indirect loader, syntax error, declaration owner, or
 * ambiguous edge.
 */
function tryFastDiscoverFile(
  file: string,
  source: string,
  isTestOrScript: boolean,
  fixtures: Map<string, string[]>,
): FastFileImports | null {
  const jsx = /\.[jt]sx$/i.test(file);

  let scanned: Bun.Import[];
  try {
    scanned = transpilerFor(file).scanImports(source);
  } catch {
    return null;
  }

  // Tier 1A: fast path for non-test/script `src/` files without loader/module/export-type markers.
  if (
    !isTestOrScript &&
    !hasAsciiUnicodeEscape(source) &&
    !RAW_UNSAFE_SRC.test(source) &&
    scanned.every(
      (entry) =>
        entry.path !== "module" &&
        entry.path !== "node:module" &&
        (entry.kind === "import-statement" ||
          (jsx && entry.kind === "require-call" && JSX_SYNTHETIC_IMPORTS.has(entry.path))),
    )
  ) {
    const hasTypeImport = source.includes("type") && RAW_TYPE_IMPORT_HEAD.test(source);
    if (!hasTypeImport) {
      const imports: Array<{ specifier: string; typeOnly: boolean }> = [];
      for (const entry of scanned) {
        if (entry.kind === "import-statement")
          imports.push({ specifier: entry.path, typeOnly: false });
      }
      return { imports, fixtureStrings: [] };
    }
    const end = leadingImportsEnd(source);
    if (end >= 0 && !RAW_IMPORT_HEAD.test(source.slice(end))) {
      const leading = end > 0 ? scanLeadingImports(source.slice(0, end)) : [];
      if (leading !== null) {
        const imports: Array<{ specifier: string; typeOnly: boolean }> = [...leading];
        const seenRuntime = new Set<string>();
        for (const item of leading) {
          if (!item.typeOnly) seenRuntime.add(item.specifier);
        }
        for (const entry of scanned) {
          if (entry.kind === "import-statement" && !seenRuntime.has(entry.path)) {
            seenRuntime.add(entry.path);
            imports.push({ specifier: entry.path, typeOnly: false });
          }
        }
        return { imports, fixtureStrings: [] };
      }
    }
  }

  if (hasAsciiUnicodeEscape(source)) return null;

  let scanSource = source;
  let initialImports:
    | Array<{ specifier: string; typeOnly: boolean; allowNodeModule?: boolean }>
    | undefined;
  let jsxLeadEnd = 0;

  if (jsx) {
    if (
      (source.includes("declare") && RAW_DECLARE_MODULE.test(source)) ||
      (source.includes("import") &&
        (RAW_DYNAMIC_IMPORT.test(source) || RAW_IMPORT_EQ.test(source))) ||
      (source.includes("export") && source.includes("type") && RAW_EXPORT_TYPE_FROM.test(source))
    ) {
      return null;
    }
    const end = leadingImportsEnd(source);
    if (
      end < 0 ||
      (source.slice(end).includes("type") && RAW_TYPE_IMPORT_HEAD.test(source.slice(end))) ||
      (isTestOrScript &&
        (RAW_LEADING_ATTR.test(source.slice(0, end)) ||
          RAW_LEADING_DIRECTIVE.test(source.slice(0, end))))
    ) {
      return null;
    }
    const leading = end > 0 ? scanLeadingImports(source.slice(0, end)) : [];
    if (leading === null) return null;
    initialImports = leading;
    jsxLeadEnd = end;
    try {
      const tx = /\.tsx$/i.test(file) ? jsxReactTranspilers.tsx : jsxReactTranspilers.jsx;
      scanSource = tx.transformSync(source);
    } catch {
      return null;
    }
  }

  let expectedDynImports = 0;
  let scannedDynSet: Set<string> | undefined;
  for (const entry of scanned) {
    if (entry.kind === "dynamic-import") {
      expectedDynImports++;
      (scannedDynSet ??= new Set()).add(entry.path);
    } else if (
      entry.kind !== "import-statement" &&
      !(jsx && entry.kind === "require-call" && JSX_SYNTHETIC_IMPORTS.has(entry.path))
    ) {
      return null;
    }
  }

  const result = fastScanBody(
    scanSource,
    isTestOrScript,
    fixtures,
    expectedDynImports,
    scannedDynSet,
    jsx && isTestOrScript,
    initialImports,
  );
  if (!result) return null;

  // For TSX/JSX test/script files, `transformSync` erases TypeScript type annotations (e.g.
  // `geometry?: "fixture"`), which the AST walker still visits as string literals. Verify that
  // every quoted fixture-stem string in the original body is already accounted for; otherwise
  // fall back to `parseSource` to preserve exact parity.
  if (jsx && isTestOrScript) {
    const body = source.slice(jsxLeadEnd);
    if (hasAsciiStringEscape(body)) return null;
    const foundSet = new Set(result.fixtureStrings);
    const importSpecs = new Set(result.imports.map((entry) => entry.specifier));
    for (const match of body.matchAll(RAW_QUOTED_SIMPLE)) {
      const val = match[1]!;
      if (!foundSet.has(val) && !importSpecs.has(val) && fixtures.has(stem(val))) {
        return null;
      }
    }
  }
  return result;
}

const LOADER_IDENTIFIERS = new Set(["require", "createRequire", "globalThis", "global"]);

function initializerUsesLoader(expr: ts.Expression, exprParent: ts.Node): boolean {
  let unsafe = false;
  const visit = (node: ts.Node, parent: ts.Node) => {
    if (unsafe) return;
    if (node.kind === ts.SyntaxKind.ImportKeyword) {
      unsafe = true;
      return;
    }
    if (ts.isMetaProperty(node)) {
      const isStaticPathMeta =
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        /^(?:dir|url|file|path)$/.test(parent.name.text);
      if (!isStaticPathMeta) {
        unsafe = true;
        return;
      }
    }
    if (ts.isIdentifier(node)) {
      const isPropertyKey =
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node);
      if (!isPropertyKey && (node.text === "module" || LOADER_IDENTIFIERS.has(node.text))) {
        unsafe = true;
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, node));
  };
  visit(expr, exprParent);
  return unsafe;
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) out.add(name.text);
  else
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) collectBindingNames(element.name, out);
    }
}

function bindingNamesFromDeclaration(node: ts.Node): Array<{ name: string; safe: boolean }> {
  const names = new Set<string>();
  let safe = true;
  if (ts.isVariableDeclaration(node)) {
    collectBindingNames(node.name, names);
    if (node.initializer && initializerUsesLoader(node.initializer, node)) safe = false;
  } else if (ts.isParameter(node)) {
    collectBindingNames(node.name, names);
    if (node.initializer && initializerUsesLoader(node.initializer, node)) safe = false;
  } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    if (node.name) names.add(node.name.text);
  } else if (ts.isCatchClause(node) && node.variableDeclaration) {
    collectBindingNames(node.variableDeclaration.name, names);
  }
  return [...names].map((name) => ({ name, safe }));
}

function collectImmediateBindings(container: ts.Node): Map<string, boolean> {
  const bindings = new Map<string, boolean>();
  const record = (name: string, safe: boolean) => {
    const prev = bindings.get(name);
    // Shadowing or ambiguous duplicate bindings in the same scope stay unresolved (#5174).
    bindings.set(name, prev === undefined ? safe : false);
  };
  const visitDecl = (node: ts.Node) => {
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        for (const entry of bindingNamesFromDeclaration(decl)) record(entry.name, entry.safe);
      }
      return;
    }
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
      for (const entry of bindingNamesFromDeclaration(node)) record(entry.name, entry.safe);
      return;
    }
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      // Only `var` hoists to the enclosing block/function; `let`/`const` stay scoped to the loop itself.
      if (
        node.initializer &&
        ts.isVariableDeclarationList(node.initializer) &&
        !(node.initializer.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))
      ) {
        for (const decl of node.initializer.declarations) {
          for (const entry of bindingNamesFromDeclaration(decl)) record(entry.name, entry.safe);
        }
      }
      return;
    }
  };
  if (ts.isFunctionLike(container)) {
    for (const param of container.parameters) {
      for (const entry of bindingNamesFromDeclaration(param)) record(entry.name, entry.safe);
    }
    if (ts.isFunctionExpression(container) && container.name) record(container.name.text, true);
  }
  if (ts.isCatchClause(container)) {
    for (const entry of bindingNamesFromDeclaration(container)) record(entry.name, entry.safe);
  }
  if (
    ts.isForStatement(container) ||
    ts.isForInStatement(container) ||
    ts.isForOfStatement(container)
  ) {
    if (container.initializer && ts.isVariableDeclarationList(container.initializer)) {
      for (const decl of container.initializer.declarations) {
        for (const entry of bindingNamesFromDeclaration(decl)) record(entry.name, entry.safe);
      }
    }
  }
  if (
    ts.isBlock(container) ||
    ts.isSourceFile(container) ||
    ts.isModuleBlock(container) ||
    ts.isCaseClause(container) ||
    ts.isDefaultClause(container)
  ) {
    for (const stmt of container.statements) visitDecl(stmt);
  }
  return bindings;
}

/** Resolve whether a bare `module` identifier is a safe local lexical binding (#5174). */
function isSafeLocalModuleBinding(
  node: ts.Identifier,
  ast: ts.SourceFile,
  ancestors: readonly ts.Node[],
): boolean {
  if (node.text !== "module") return false;
  // Walk enclosing lexical scopes from innermost to outermost; fail closed on eval/with/shadowing.
  let foundSafe: boolean | undefined;
  for (let idx = ancestors.length - 1; idx >= 0; idx--) {
    const current = ancestors[idx]!;
    if (ts.isWithStatement(current)) return false;
    if (
      ts.isBlock(current) ||
      ts.isFunctionLike(current) ||
      ts.isForStatement(current) ||
      ts.isForInStatement(current) ||
      ts.isForOfStatement(current) ||
      ts.isCatchClause(current) ||
      ts.isCaseClause(current) ||
      ts.isDefaultClause(current) ||
      ts.isSourceFile(current)
    ) {
      const bindings = collectImmediateBindings(current);
      if (bindings.has("module")) {
        const safe = bindings.get("module")!;
        if (!safe) return false;
        // Shadowed across nested lexical scopes stays unresolved per ci-utility.md:29-30.
        if (foundSafe !== undefined) return false;
        foundSafe = true;
      }
    }
  }
  if (!foundSafe) return false;
  // Fail closed if the file contains direct eval() or reassigns `module = ...` from a loader expression.
  let unsafe = false;
  const check = (child: ts.Node) => {
    if (unsafe) return;
    if (
      ts.isCallExpression(child) &&
      ts.isIdentifier(child.expression) &&
      child.expression.text === "eval"
    ) {
      unsafe = true;
      return;
    }
    if (
      ts.isBinaryExpression(child) &&
      child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(child.left) &&
      child.left.text === "module"
    ) {
      unsafe = true;
      return;
    }
    ts.forEachChild(child, check);
  };
  check(ast);
  return !unsafe;
}

function lexicalScope(ancestors: readonly ts.Node[]): string {
  const names: string[] = [];
  for (let idx = ancestors.length - 1; idx >= 0; idx--) {
    const parent = ancestors[idx]!;
    if (ts.isSourceFile(parent)) break;
    if (ts.isFunctionDeclaration(parent) && parent.name) names.unshift(parent.name.text);
    else if (ts.isMethodDeclaration(parent) && ts.isIdentifier(parent.name))
      names.unshift(parent.name.text);
    else if (
      (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) &&
      idx > 0 &&
      ts.isVariableDeclaration(ancestors[idx - 1]!) &&
      ts.isIdentifier((ancestors[idx - 1] as ts.VariableDeclaration).name)
    )
      names.unshift(((ancestors[idx - 1] as ts.VariableDeclaration).name as ts.Identifier).text);
  }
  return names.join("/");
}

function staticResolveBase(
  expr: ts.Expression,
  ast: ts.SourceFile,
  root: string,
  absolute: string,
): string | undefined {
  let candidate: string | undefined;
  if (expr.getText(ast) === "import.meta.dir") {
    candidate = dirname(absolute);
  } else if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    const fn = expr.expression.text;
    if (
      (fn === "join" || fn === "resolve") &&
      expr.arguments.length === 2 &&
      expr.arguments[0]!.getText(ast) === "import.meta.dir" &&
      ts.isStringLiteralLike(expr.arguments[1]!)
    ) {
      candidate = resolve(dirname(absolute), expr.arguments[1]!.text);
    } else if (
      fn === "resolve" &&
      expr.arguments.length === 1 &&
      ts.isStringLiteralLike(expr.arguments[0]!)
    ) {
      candidate = resolve(root, expr.arguments[0]!.text);
    }
  }
  if (!candidate) return undefined;
  const norm = inside(root, candidate);
  if (!norm || norm.startsWith("node_modules/") || norm === "node_modules") return undefined;
  try {
    const stat = lstatSync(candidate);
    if (!stat.isDirectory() || realpathSync(candidate) !== candidate) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

function isSafeNodeModuleImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings))
    return false;
  if (!clause.namedBindings.elements.length) return false;
  return clause.namedBindings.elements.every(
    (el) =>
      !el.propertyName && (el.name.text === "builtinModules" || el.name.text === "createRequire"),
  );
}

function readContentText(
  root: string,
  relPath: string,
  view?: Pick<TreeViewLike, "content">,
): string {
  if (!view) return readFileSync(resolve(root, relPath), "utf8");
  const raw = view.content(relPath);
  return typeof raw === "string" ? raw : raw.toString("utf8");
}

function loadUnitDeclarations(
  root: string,
  view?: Pick<TreeViewLike, "content">,
): { declarations: UnitInputDeclaration[]; errors: string[] } {
  const manifestPath = resolve(root, UNIT_PROOF_INPUTS_PATH);
  if (!existsSync(manifestPath)) return { declarations: [], errors: [] };
  try {
    if (
      inside(root, manifestPath) !== UNIT_PROOF_INPUTS_PATH ||
      realpathSync(manifestPath) !== manifestPath ||
      !(lstatSync(manifestPath).mode & 0o444) ||
      !lstatSync(manifestPath).isFile()
    ) {
      return {
        declarations: [],
        errors: [`Invalid unit declarations manifest: ${UNIT_PROOF_INPUTS_PATH}`],
      };
    }
    const parsed = JSON.parse(readContentText(root, UNIT_PROOF_INPUTS_PATH, view));
    if (!Array.isArray(parsed)) {
      return {
        declarations: [],
        errors: [`Unit declarations manifest must be a JSON array: ${UNIT_PROOF_INPUTS_PATH}`],
      };
    }
    return { declarations: parsed as UnitInputDeclaration[], errors: [] };
  } catch (error) {
    return {
      declarations: [],
      errors: [
        `Failed to read unit declarations manifest: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

/** A new graph per planning invocation: no stale working-tree or dependency cache. */
export function discoverUnitImports(
  root: string,
  explicitDeclarations?: readonly UnitInputDeclaration[],
  view?: Pick<TreeViewLike, "content">,
  options?: { fastPath?: boolean },
): UnitImportGraph {
  const useFastPath = options?.fastPath !== false;
  root = realpathSync(root);
  const roots = TEST_ROOTS.filter((path) => existsSync(join(root, path)));
  const tests = discoverTests(root, roots),
    leaves = new Set(tests);
  const reverse = new Map<string, Set<string>>(),
    directoryReverse = new Map<string, Set<string>>();
  const unresolved = new Map<string, string[]>();
  const loaded =
    explicitDeclarations === undefined
      ? loadUnitDeclarations(root, view)
      : { declarations: [...explicitDeclarations], errors: [] };
  const declarationErrors = [...loaded.errors];
  const declared = new Map<string, Map<string, UnitIndirectInput>>();
  const inputKey = (input: UnitIndirectInput) =>
    input.scope ? `${input.scope}\0${input.expression}` : input.expression;
  const unknown = (file: string, reason: string) => {
    const reasons = unresolved.get(file) ?? [];
    if (!reasons.includes(reason)) reasons.push(reason);
    unresolved.set(file, reasons);
  };
  for (const declaration of loaded.declarations) {
    if (
      !declaration ||
      typeof declaration.owner !== "string" ||
      !sourceExtension.test(declaration.owner) ||
      !Array.isArray(declaration.inputs) ||
      declared.has(declaration.owner)
    ) {
      declarationErrors.push(`Invalid declaration owner: ${declaration?.owner}`);
      continue;
    }
    const ownerAbs = resolve(root, declaration.owner);
    let validOwner = false;
    try {
      validOwner =
        inside(root, ownerAbs) === declaration.owner &&
        realpathSync(ownerAbs) === ownerAbs &&
        (lstatSync(ownerAbs).mode & 0o444) !== 0 &&
        lstatSync(ownerAbs).isFile();
    } catch {
      validOwner = false;
    }
    if (!validOwner) {
      declarationErrors.push(`Invalid declaration owner: ${declaration.owner}`);
      continue;
    }
    const inputs = new Map<string, UnitIndirectInput>();
    for (const input of declaration.inputs) {
      if (
        !input ||
        typeof input.expression !== "string" ||
        !input.expression.trim() ||
        !Array.isArray(input.targets) ||
        !input.targets.length ||
        (input.scope !== undefined &&
          (typeof input.scope !== "string" ||
            !/^[A-Za-z_$][\w$]*(?:\/[A-Za-z_$][\w$]*)*$/.test(input.scope))) ||
        input.targets.some(
          (target) =>
            typeof target !== "string" || !target.trim() || resolve(root, target) === ownerAbs,
        ) ||
        new Set(input.targets).size !== input.targets.length ||
        inputs.has(inputKey(input))
      ) {
        unknown(
          declaration.owner,
          `Invalid declaration input: ${input?.expression ?? "<unknown>"}`,
        );
        continue;
      }
      inputs.set(inputKey(input), input);
    }
    declared.set(declaration.owner, inputs);
  }
  const fixtures = new Map<string, string[]>();
  // Named spawned/file-read helpers are inputs too. Basename collisions add all
  // candidates; this is conservative ownership, not arbitrary expression evaluation.
  const inventory = (path: string) => {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name.toLowerCase() === "node_modules") continue;
      const file = `${path}/${entry.name}`;
      if (entry.isDirectory()) inventory(file);
      else if (
        sourceExtension.test(file) &&
        !leaves.has(file) &&
        /^(?:tests\/|packages\/[^/]+\/tests\/)/.test(file)
      ) {
        const key = stem(file),
          values = fixtures.get(key) ?? [];
        values.push(file);
        fixtures.set(key, values);
      }
    }
  };
  for (const path of roots) inventory(path);
  const visited = new Set<string>();
  const queued = new Set<string>();
  const queue: string[] = [];
  const enqueue = (file: string) => {
    if (!queued.has(file)) {
      queued.add(file);
      queue.push(file);
    }
  };
  const input = (owner: string, target: string) => {
    const consumers = reverse.get(target) ?? new Set<string>();
    consumers.add(owner);
    reverse.set(target, consumers);
  };
  const directoryInput = (owner: string, dir: string) => {
    const consumers = directoryReverse.get(dir) ?? new Set<string>();
    consumers.add(owner);
    directoryReverse.set(dir, consumers);
  };
  // Resolution reads package scopes as well as source bytes. Include absent
  // scopes too: adding/deleting package.json can redirect the same import.
  // These are metadata inputs, not missing executable source dependencies.
  const scopePathsCache = new Map<string, string[]>();
  const scopePaths = (target: string): string[] => {
    const dir = dirname(target);
    let list = scopePathsCache.get(dir);
    if (!list) {
      list = [];
      for (let d = dir; d !== "."; d = dirname(d)) list.push(`${d}/package.json`);
      list.push("package.json");
      scopePathsCache.set(dir, list);
    }
    return list;
  };
  const scopes = (owner: string, target: string) => {
    for (const pkgJson of scopePaths(target)) input(owner, pkgJson);
  };
  const edge = (owner: string, target: string) => {
    input(owner, target);
    scopes(owner, target);
    enqueue(target);
  };
  const applyTarget = (owner: string, target: string) => {
    const absolute = resolve(root, target);
    const normalized = inside(root, absolute);
    if (!normalized || normalized === "node_modules" || normalized.startsWith("node_modules/")) {
      unknown(owner, `Declared input escapes repository: ${target}`);
      return;
    }
    let stat;
    try {
      stat = lstatSync(absolute);
      if (realpathSync(absolute) !== absolute || !(stat.mode & 0o444)) {
        unknown(owner, `Declared input is unreadable or symbolic: ${target}`);
        return;
      }
    } catch {
      unknown(owner, `Missing declared input: ${target}`);
      return;
    }
    if (stat.isDirectory()) {
      directoryInput(owner, normalized);
      const walkDir = (dirRel: string) => {
        for (const entry of readdirSync(join(root, dirRel), { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (entry.name === ".git" || entry.name.toLowerCase() === "node_modules") continue;
          const childRel = `${dirRel}/${entry.name}`;
          const childAbs = resolve(root, childRel);
          try {
            const childStat = lstatSync(childAbs);
            if (realpathSync(childAbs) !== childAbs || !(childStat.mode & 0o444)) {
              unknown(
                owner,
                `Declared directory contains unreadable or symbolic input: ${childRel}`,
              );
              continue;
            }
            if (childStat.isDirectory()) walkDir(childRel);
            else if (childStat.isFile()) edge(owner, childRel);
            else unknown(owner, `Declared directory contains unsupported input: ${childRel}`);
          } catch {
            unknown(owner, `Unreadable declared directory entry: ${childRel}`);
          }
        }
      };
      walkDir(normalized);
      return;
    }
    if (stat.isFile()) {
      edge(owner, normalized);
      return;
    }
    unknown(owner, `Unsupported declared input: ${target}`);
  };
  const visit = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    const absolute = resolve(root, file);
    let source: string;
    try {
      const stat = lstatSync(absolute);
      if (
        inside(root, absolute) !== file ||
        realpathSync(absolute) !== absolute ||
        !(stat.mode & 0o444) ||
        !stat.isFile()
      ) {
        unknown(file, "Unsupported, unreadable or symbolic input");
        return;
      }
      if (!sourceExtension.test(file)) return;
      source = readContentText(root, file, view);
    } catch {
      unknown(file, "Missing or unreadable input");
      return;
    }
    const ownerDeclarations = declared.get(file);
    const isTestOrScript = testOrScriptFile.test(file);
    let ownScoped = false;
    const seenImports = new Set<string>();
    const imported = (
      specifier: string,
      typeOnly = false,
      fromFile = absolute,
      allowNodeModule = false,
    ) => {
      // Module namespaces/defaults, destructuring, re-exports and dynamic
      // access can all expose createRequire/Module._load. Without evaluating
      // that dataflow, retain this source's runnable owners conservatively.
      if (!typeOnly && !allowNodeModule && (specifier === "module" || specifier === "node:module"))
        unknown(file, "Unsupported module loader access");
      if (builtins.has(specifier) || specifier.startsWith("bun:")) return;
      const dedupeKey =
        fromFile === absolute
          ? `${typeOnly ? "t" : "r"}\0${specifier}`
          : `${typeOnly ? "t" : "r"}\0${fromFile}\0${specifier}`;
      if (seenImports.has(dedupeKey)) return;
      seenImports.add(dedupeKey);
      if (fromFile === absolute) {
        if (!ownScoped) {
          ownScoped = true;
          scopes(file, file);
        }
      } else {
        scopes(file, inside(root, fromFile) ?? file);
      }
      const result = typeOnly
        ? resolveTypeOnly(view, specifier, fromFile)
        : resolveRuntime(view, specifier, fromFile);
      if (!result) {
        const asset = specifier.startsWith(".")
          ? resolve(dirname(fromFile), specifier.split("?")[0]!)
          : "";
        const target = asset && inside(root, asset);
        if (target && existsSync(asset)) edge(file, target);
        else unknown(file, `Unresolved import: ${specifier}`);
        return;
      }
      const target = inside(root, result.resolvedFileName);
      if (
        target?.split("/").includes("node_modules") ||
        (!target &&
          result.isExternalLibraryImport &&
          !specifier.startsWith("@schlessera/") &&
          !specifier.startsWith("."))
      )
        return;
      if (!target) {
        unknown(file, `External source import: ${specifier}`);
        return;
      }
      edge(file, target);
    };
    const matchFixtureText = (text: string) => {
      if (!text) return;
      if (PLAIN_WORD.test(text)) {
        const targets = fixtures.get(text);
        if (targets?.length) {
          for (const target of targets) edge(file, target);
        }
        return;
      }
      // Fixed names also occur in shell payloads or extension-appending helpers.
      // This never evaluates interpolations; ambiguous names retain all matches.
      const values = SIMPLE_FIXTURE_TOKEN.test(text)
        ? [text]
        : text.includes(".")
          ? [...text.matchAll(EMBEDDED_FIXTURE_PATH)].map((match) => match[1]!)
          : [];
      for (const value of values) {
        const targets = fixtures.get(stem(value));
        if (!targets?.length) continue;
        const resolved = value.startsWith(".")
          ? resolveRuntime(view, value, absolute)?.resolvedFileName
          : undefined;
        for (const target of targets)
          if (!resolved || resolve(root, target) === resolved) edge(file, target);
      }
    };
    // A test helper can consume source bytes without importing the module.
    // The import scanner cannot identify the base of a file URL.
    const mayReadSource =
      isTestOrScript && source.includes("URL") && source.includes("import.meta");
    if (useFastPath && !ownerDeclarations && !mayReadSource) {
      const fast = tryFastDiscoverFile(file, source, isTestOrScript, fixtures);
      if (fast) {
        for (const entry of fast.imports)
          imported(entry.specifier, entry.typeOnly, absolute, entry.allowNodeModule === true);
        if (fast.unresolved) {
          for (const reason of fast.unresolved) unknown(file, reason);
        }
        for (const text of fast.fixtureStrings) matchFixtureText(text);
        return;
      }
    }
    const ast = parseSource(file, source, false);
    if (
      (ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics
        .length
    )
      unknown(file, "Invalid source");
    const uses = new Set<string>(),
      sites = new Set<string>();
    const covered = new Set<ts.Node>();
    const markSubtreeCovered = (node: ts.Node) => {
      covered.add(node);
      ts.forEachChild(node, markSubtreeCovered);
    };
    const ancestors: ts.Node[] = [];
    const declarationAt = (node: ts.Node): UnitIndirectInput | undefined => {
      if (!ownerDeclarations) return undefined;
      const expression = node.getText(ast);
      const general = ownerDeclarations.get(expression);
      const scoped = ownerDeclarations.get(`${lexicalScope(ancestors)}\0${expression}`);
      if (general && scoped) {
        unknown(file, `Ambiguous declaration scope: ${expression}`);
        return undefined;
      }
      return scoped ?? general;
    };
    const matchDeclaration = (node: ts.Node): boolean => {
      const declaration = declarationAt(node);
      if (!declaration) return false;
      const key = inputKey(declaration);
      if (sites.has(key)) {
        unknown(file, `Ambiguous declaration site: ${declaration.expression}`);
        return false;
      }
      sites.add(key);
      uses.add(key);
      for (const target of declaration.targets) applyTarget(file, target);
      return true;
    };
    const walk = (node: ts.Node) => {
      if (covered.has(node)) return;
      const depth = ancestors.length;
      const parent = depth > 0 ? ancestors[depth - 1] : undefined;
      const grandparent = depth > 1 ? ancestors[depth - 2] : undefined;
      if (
        isTestOrScript &&
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "URL" &&
        node.arguments?.length === 2 &&
        ts.isStringLiteralLike(node.arguments[0]!) &&
        node.arguments[1]!.getText(ast) === "import.meta.url"
      ) {
        const path = node.arguments[0]!.text;
        if (path.startsWith(".") && sourceExtension.test(path)) {
          const target = inside(root, resolve(dirname(absolute), path));
          // A text read depends on this file, without executing its imports.
          if (target) input(file, target);
        }
      }
      if (ts.isImportTypeNode(node)) {
        if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
          imported(node.argument.literal.text, true);
        else unknown(file, "Unsupported import type");
      }
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const isTypeOnly = ts.isImportDeclaration(node)
          ? node.importClause?.isTypeOnly === true
          : node.isTypeOnly;
        const safeNodeModule =
          ts.isImportDeclaration(node) &&
          !isTypeOnly &&
          (node.moduleSpecifier.text === "module" || node.moduleSpecifier.text === "node:module") &&
          isSafeNodeModuleImport(node);
        imported(node.moduleSpecifier.text, isTypeOnly, absolute, safeNodeModule);
      }
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        const value = node.moduleReference.expression;
        if (value && ts.isStringLiteralLike(value)) imported(value.text, node.isTypeOnly);
        else unknown(file, "Unsupported import assignment");
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require") ||
          (ts.isPropertyAccessExpression(node.expression) &&
            /^(?:require\.resolve|import\.meta\.resolve|Bun\.resolveSync)$/.test(
              node.expression.getText(ast),
            )))
      ) {
        const callee = node.expression.getText(ast);
        const value = node.arguments[0];
        if (
          callee === "Bun.resolveSync" &&
          node.arguments.length === 2 &&
          value &&
          ts.isStringLiteralLike(value)
        ) {
          const baseDir = staticResolveBase(node.arguments[1]!, ast, root, absolute);
          if (baseDir) {
            imported(value.text, false, join(baseDir, "package.json"));
            ancestors.push(node);
            ts.forEachChild(node, walk);
            ancestors.pop();
            return;
          }
        }
        if (matchDeclaration(node)) {
          markSubtreeCovered(node);
          return;
        }
        if (
          node.arguments.length > 1 &&
          /^(?:require\.resolve|import\.meta\.resolve|Bun\.resolveSync)$/.test(callee)
        )
          unknown(file, "Unsupported custom resolution base");
        if (value && ts.isStringLiteralLike(value)) imported(value.text);
        else unknown(file, `Computed import: ${node.getText(ast)}`);
      }
      if (
        parent &&
        ts.isIdentifier(node) &&
        node.text === "require" &&
        !(ts.isVariableDeclaration(parent) && parent.name === node) &&
        !(ts.isCallExpression(parent) && parent.expression === node) &&
        !(
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.name.text === "resolve"
        )
      )
        unknown(file, "Unsupported require alias");
      if (
        ts.isImportSpecifier(node) &&
        (node.propertyName ?? node.name).text === "createRequire" &&
        node.name.text !== "createRequire"
      )
        unknown(file, "Unsupported require factory alias");
      if (
        parent &&
        ts.isIdentifier(node) &&
        node.text === "createRequire" &&
        !ts.isImportSpecifier(parent) &&
        !(ts.isPropertyAccessExpression(parent) && parent.name === node) &&
        !(ts.isPropertyAssignment(parent) && parent.name === node) &&
        !(ts.isCallExpression(parent) && parent.expression === node)
      )
        unknown(file, "Unsupported require factory alias");
      if (
        ts.isCallExpression(node) &&
        ((ts.isIdentifier(node.expression) && node.expression.text === "createRequire") ||
          (ts.isPropertyAccessExpression(node.expression) &&
            node.expression.getText(ast) === "import.meta.glob"))
      ) {
        const callee = node.expression.getText(ast);
        const outerDirectCall =
          callee === "createRequire" &&
          parent &&
          ts.isCallExpression(parent) &&
          parent.expression === node
            ? parent
            : undefined;
        const outerResolveCall =
          callee === "createRequire" &&
          parent &&
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.name.text === "resolve" &&
          grandparent &&
          ts.isCallExpression(grandparent) &&
          grandparent.expression === parent
            ? grandparent
            : undefined;
        const outer = outerDirectCall ?? outerResolveCall;
        if (
          callee === "createRequire" &&
          outer &&
          node.arguments.length === 1 &&
          node.arguments[0]!.getText(ast) === "import.meta.url" &&
          outer.arguments.length === 1 &&
          ts.isStringLiteralLike(outer.arguments[0]!)
        ) {
          imported(outer.arguments[0]!.text);
          markSubtreeCovered(outer);
          return;
        }
        if ((outer && matchDeclaration(outer)) || matchDeclaration(node)) {
          markSubtreeCovered(outer && declarationAt(outer) ? outer : node);
          return;
        }
        unknown(file, "Runtime-selected loader");
      }
      if (
        parent &&
        ((ts.isIdentifier(node) && (node.text === "Bun" || node.text === "module")) ||
          (ts.isMetaProperty(node) && node.getText(ast) === "import.meta"))
      ) {
        const object = node.getText(ast);
        const property =
          ts.isPropertyAccessExpression(parent) && parent.expression === node
            ? parent.name.text
            : undefined;
        const directCall =
          grandparent !== undefined &&
          ts.isCallExpression(grandparent) &&
          grandparent.expression === parent;
        const indirectObject =
          (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
          (ts.isElementAccessExpression(parent) && parent.expression === node) ||
          (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node)) ||
          ts.isParenthesizedExpression(parent);
        const resolver = property && /^(?:resolve|resolveSync|require)$/.test(property);
        const supportedCall =
          directCall && (object === "Bun" ? property === "resolveSync" : property === "resolve");
        if (
          object === "module"
            ? (property && /^(?:require|createRequire|_load|constructor)$/.test(property)) ||
              (indirectObject && !isSafeLocalModuleBinding(node as ts.Identifier, ast, ancestors))
            : indirectObject || (resolver && !supportedCall)
        )
          unknown(file, "Unsupported loader object or resolver alias");
      }
      if (
        isTestOrScript &&
        ((ts.isTemplateExpression(node) &&
          computedSourceTail.test(node.templateSpans.at(-1)!.literal.text)) ||
          (ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
            ts.isStringLiteralLike(node.right) &&
            computedSourceTail.test(node.right.text)))
      ) {
        if (matchDeclaration(node)) {
          markSubtreeCovered(node);
          return;
        }
        unknown(file, "Computed source/fixture reference");
      }
      if (
        isTestOrScript &&
        parent &&
        (ts.isStringLiteralLike(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        !ts.isImportDeclaration(parent) &&
        !ts.isExportDeclaration(parent) &&
        !ts.isExternalModuleReference(parent)
      ) {
        matchFixtureText(node.text);
      }
      ancestors.push(node);
      ts.forEachChild(node, walk);
      ancestors.pop();
    };
    walk(ast);
    for (const [key, declaration] of ownerDeclarations ?? []) {
      if (!uses.has(key)) unknown(file, `Stale declaration: ${declaration.expression}`);
    }
  };
  for (const test of tests) enqueue(test);
  for (let i = 0; i < queue.length; i++) visit(queue[i]!);
  for (const owner of declared.keys()) {
    if (!visited.has(owner)) declarationErrors.push(`Unused declaration owner: ${owner}`);
  }
  return { tests, reverse, directoryReverse, unresolved, declarationErrors };
}

/** Cycles are finite; helpers need not themselves be runnable test files. */
export function unitImportOwners(graph: UnitImportGraph, inputs: readonly string[]): string[] {
  const seen = new Set(inputs),
    pending = [...inputs];
  for (const input of inputs) {
    for (const [dir, owners] of graph.directoryReverse ?? []) {
      if (dir === "." || input === dir || input.startsWith(dir + "/")) {
        for (const owner of owners)
          if (!seen.has(owner)) {
            seen.add(owner);
            pending.push(owner);
          }
      }
    }
  }
  for (let i = 0; i < pending.length; i++)
    for (const owner of graph.reverse.get(pending[i]!) ?? []) {
      if (!seen.has(owner)) {
        seen.add(owner);
        pending.push(owner);
      }
    }
  return graph.tests.filter((file) => seen.has(file));
}

const fallbackTestsCache = new WeakMap<
  UnitImportGraph,
  { unresolvedSize: number; declErrorLen: number; tests: string[] }
>();

export function selectUnitImportConsumers(
  graph: UnitImportGraph,
  changed: readonly string[],
): {
  tests: string[];
  fallbackTests: string[];
} {
  const unresolvedSize = graph.unresolved.size;
  const declErrorLen = graph.declarationErrors?.length ?? 0;
  let cached = fallbackTestsCache.get(graph);
  if (!cached || cached.unresolvedSize !== unresolvedSize || cached.declErrorLen !== declErrorLen) {
    const tests = declErrorLen
      ? [...graph.tests]
      : unitImportOwners(graph, [...graph.unresolved.keys()]);
    cached = { unresolvedSize, declErrorLen, tests };
    fallbackTestsCache.set(graph, cached);
  }
  const fallbackTests = [...cached.tests];
  return {
    tests: [...new Set([...unitImportOwners(graph, changed), ...fallbackTests])].sort(),
    fallbackTests,
  };
}

interface TreeViewLike {
  listed(): readonly string[];
  content(path: string): string | Buffer;
}

function defaultTreeView(root: string): TreeViewLike {
  let cached: string[] | undefined;
  const contents = new Map<string, string | Buffer>();
  return {
    listed() {
      if (cached) return cached;
      const tracked = git(root, ["ls-files", "-z"], { error: "Cannot list repository files: " })
        .split("\0")
        .filter(Boolean);
      const others = git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
        .split("\0")
        .filter(Boolean);
      return (cached = [...new Set([...tracked, ...others])]);
    },
    content(path: string) {
      let value = contents.get(path);
      if (value === undefined) {
        const full = join(root, path);
        if (lstatSync(full).isSymbolicLink()) value = readlinkSync(full);
        else {
          const bytes = readFileSync(full);
          value = bytes.indexOf(0) === -1 ? bytes.toString("utf8") : bytes;
        }
        contents.set(path, value);
      }
      return value;
    },
  };
}

function readPackageNames(
  root: string,
  packages?: readonly Workspace[],
  view?: Pick<TreeViewLike, "content">,
): Map<string, string> {
  const names = new Map<string, string>();
  if (packages) {
    for (const pkg of packages) names.set(pkg.dir, pkg.name);
    return names;
  }
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return names;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const relPath = `packages/${entry.name}/package.json`;
    const manifestPath = join(root, relPath);
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readContentText(root, relPath, view)) as { name?: string };
    if (typeof manifest.name === "string") names.set(entry.name, manifest.name);
  }
  return names;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface RootTestIndex {
  listed: Set<string>;
  testAreaPaths: string[];
  references: Map<string, Set<string>>;
  imports: Map<string, Set<string>>;
  affectedSeeds: Map<string, string[]>;
}

const rootTestIndexCache = new WeakMap<TreeViewLike, RootTestIndex>();

function buildRootTestIndex(resolvedRoot: string, tree: TreeViewLike): RootTestIndex {
  const cached = rootTestIndexCache.get(tree);
  if (cached) return cached;
  const paths = tree.listed();
  const listed = new Set(paths);
  for (const path of paths) {
    const full = join(resolvedRoot, path),
      stat = lstatSync(full);
    if (!stat.isFile() && !stat.isSymbolicLink())
      throw new Error(`Unknown consumer input: ${path}`);
    const target = realpathSync(full);
    const rel = relative(resolvedRoot, target);
    if (rel.startsWith("..") || !rel || isAbsolute(rel))
      throw new Error(`Escaping consumer input: ${path}`);
    if (!(lstatSync(target).mode & 0o444)) throw new Error(`Unreadable consumer input: ${path}`);
    if (!stat.isSymbolicLink()) closeSync(openSync(full, "r"));
  }
  const testAreaPaths = paths.filter((path) => path.startsWith("tests/"));
  const names = new Set(testAreaPaths.map((path) => basename(path)));
  const stems = new Set([...names].map((name) => name.replace(/\.[^. /]+$/, "")));
  const references = new Map<string, Set<string>>();
  const imports = new Map<string, Set<string>>();
  for (const path of testAreaPaths) {
    const raw = tree.content(path);
    const content = typeof raw === "string" ? raw : "";
    for (const literal of content.matchAll(/["'`]([^"'`\r\n]+)["'`]/g)) {
      const name = basename(literal[1]!);
      if (!stems.has(name)) continue;
      const owners = imports.get(name) ?? new Set<string>();
      owners.add(path);
      imports.set(name, owners);
    }
    for (const token of content.matchAll(/[A-Za-z0-9_@.-]+/g)) {
      const key = token[0].replace(/^[.]+|[.]+$/g, "");
      if (!key || !names.has(key)) continue;
      const owners = references.get(key) ?? new Set<string>();
      owners.add(path);
      references.set(key, owners);
    }
  }
  const index: RootTestIndex = {
    listed,
    testAreaPaths,
    references,
    imports,
    affectedSeeds: new Map(),
  };
  rootTestIndexCache.set(tree, index);
  return index;
}

/** Conservative reverse reference closure for root `tests/` on package PRs (#5179 Option 2A).
 * Fails closed to all root tests on non-git fixtures, deleted/missing changed paths,
 * escaping symlinks, or any unreadable listed file. */
export function rootPackageTestConsumers(
  root: string,
  changed: readonly string[],
  affected: readonly string[],
  rootTests: readonly string[],
  packages?: readonly Workspace[],
  view?: TreeViewLike,
): string[] {
  if (!rootTests.length) return [];
  if (!existsSync(join(root, ".git"))) return [...rootTests];
  try {
    const resolvedRoot = realpathSync(root);
    const tree = view ?? defaultTreeView(resolvedRoot);
    const { listed, testAreaPaths, references, imports, affectedSeeds } = buildRootTestIndex(
      resolvedRoot,
      tree,
    );
    for (const path of changed) {
      if (!listed.has(path)) throw new Error(`Missing changed package input: ${path}`);
    }
    const pkgNames = readPackageNames(resolvedRoot, packages, tree);
    const text = (path: string) => {
      const content = tree.content(path);
      return typeof content === "string" ? content : "";
    };
    const seedSet = new Set<string>();
    let hasAnyPattern = false;
    for (const dir of affected) {
      hasAnyPattern = true;
      const pkgName = pkgNames.get(dir);
      const cacheKey = `${dir}\0${pkgName ?? ""}`;
      let dirSeeds = affectedSeeds.get(cacheKey);
      if (!dirSeeds) {
        const dirNeedle = `packages/${dir}`;
        const dirPattern = new RegExp(`packages/${escapeRegex(dir)}(?![A-Za-z0-9_-])`);
        const pkgPattern = pkgName
          ? new RegExp(`${escapeRegex(pkgName)}(?![A-Za-z0-9_-])`)
          : undefined;
        dirSeeds = [];
        for (const path of testAreaPaths) {
          const content = text(path);
          if (
            (content.includes(dirNeedle) && dirPattern.test(content)) ||
            (pkgName && pkgPattern && content.includes(pkgName) && pkgPattern.test(content))
          ) {
            dirSeeds.push(path);
          }
        }
        affectedSeeds.set(cacheKey, dirSeeds);
      }
      for (const path of dirSeeds) seedSet.add(path);
    }
    const fileChecks: Array<{ needle: string; pattern?: RegExp }> = [];
    for (const file of changed) {
      if (!file.startsWith("packages/")) continue;
      hasAnyPattern = true;
      fileChecks.push({ needle: file });
      const withoutExt = file.replace(/\.[^. /]+$/, "");
      if (withoutExt !== file) {
        fileChecks.push({
          needle: withoutExt,
          pattern: new RegExp(`${escapeRegex(withoutExt)}(?![A-Za-z0-9_/-])`),
        });
      }
    }
    if (!hasAnyPattern) return [];
    if (fileChecks.length) {
      for (const path of testAreaPaths) {
        if (seedSet.has(path)) continue;
        const content = text(path);
        for (const check of fileChecks) {
          if (content.includes(check.needle) && (!check.pattern || check.pattern.test(content))) {
            seedSet.add(path);
            break;
          }
        }
      }
    }
    if (!seedSet.size) return [];
    const rootTestSet = new Set(rootTests);
    const closure = new Set(seedSet);
    const pending = [...seedSet];
    for (let i = 0; i < pending.length; i++) {
      const dependency = pending[i]!;
      if (
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(dependency) &&
        !/(?:\bmodule\.exports\b|\bexports\.|\bexport\s+(?:\{|\*|(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)|default))/m.test(
          text(dependency),
        )
      ) {
        continue;
      }
      const name = basename(dependency);
      const owners = new Set([
        ...(references.get(name) ?? []),
        ...(imports.get(name.replace(/\.[^. /]+$/, "")) ?? []),
      ]);
      for (const owner of owners) {
        if (closure.has(owner)) continue;
        closure.add(owner);
        pending.push(owner);
      }
    }
    return [...closure].filter((path) => rootTestSet.has(path)).sort();
  } catch {
    return [...rootTests];
  }
}

const discoveredTestsCache = new WeakMap<TreeViewLike, Map<string, string[]>>();

function discoverTestsCached(
  root: string,
  roots: readonly string[],
  view?: TreeViewLike,
): string[] {
  if (!view) return discoverTests(root, roots);
  let byRoots = discoveredTestsCache.get(view);
  if (!byRoots) {
    byRoots = new Map();
    discoveredTestsCache.set(view, byRoots);
  }
  const key = `${root}\0${roots.join("\0")}`;
  let cached = byRoots.get(key);
  if (!cached) {
    cached = discoverTests(root, roots);
    byRoots.set(key, cached);
  }
  return cached;
}

/** Preserve the affected package floor and all categories; scope root tests via imports,
 * reverse reference closure and always-on fast invariants (#5179 Option 2A). */
export function addUnitImportConsumers(
  plan: CheckPlan,
  root: string,
  graph?: UnitImportGraph,
  packages?: readonly Workspace[],
  view?: TreeViewLike,
): CheckPlan {
  if (plan.global || !plan.local.fullTests) return plan;
  const packageRoots = plan.affected
    .map((dir) => `packages/${dir}`)
    .filter((path) => existsSync(join(root, path)));
  const defaultRoots = ["tests", ...packageRoots].filter((path) => existsSync(join(root, path)));
  const defaultInventory = discoverTestsCached(root, defaultRoots, view);
  const discovered = new Set(graph?.tests ?? discoverTestsCached(root, TEST_ROOTS, view));
  let floor: string[];
  if (plan.unitTests) {
    floor = plan.unitTests;
    if (
      !floor.length ||
      new Set(floor).size !== floor.length ||
      floor.some((file) => !discovered.has(file))
    )
      throw new Error("Invalid explicit unit inventory before consumer expansion");
  } else {
    const packageFloor = discoverTestsCached(root, packageRoots, view);
    const allRootTests = existsSync(join(root, "tests"))
      ? discoverTestsCached(root, ["tests"], view)
      : [];
    const rootFloor = rootPackageTestConsumers(
      root,
      plan.changed,
      plan.affected,
      allRootTests,
      packages,
      view,
    );
    floor = [...packageFloor, ...rootFloor];
  }
  let consumers: string[];
  // A package change never selects the tooling root's tests through the graph (#5258); they run in global plans.
  try {
    consumers = selectUnitImportConsumers(
      graph ?? discoverUnitImports(root, undefined, view),
      plan.changed,
    ).tests.filter((file) => !file.startsWith(`${TOOLING_ROOT}/`));
  } catch {
    // No trustworthy graph means complete UNIT discovery, never an empty skip
    // or changes to unrelated browser/runtime/packaging category ownership.
    consumers = [...discovered];
  }
  // Synthetic fixtures may not contain the curated fast groups. They are not
  // executed here; only actual discovered inputs can enter an explicit inventory.
  // The plan's own fast tooling tests are among them: verify leaves them to unit proof when it is selected.
  const selected = [
    ...new Set([...floor, ...consumers, ...plan.tests.filter((file) => discovered.has(file))]),
  ].sort();
  if (!selected.length) return plan;
  if (
    !plan.unitTests &&
    selected.length === defaultInventory.length &&
    selected.every((file, i) => file === defaultInventory[i])
  )
    return plan;
  if (
    plan.unitTests &&
    selected.length === floor.length &&
    selected.every((file) => floor.includes(file))
  )
    return plan;
  return { ...plan, unitTests: selected };
}
