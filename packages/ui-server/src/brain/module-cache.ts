import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import type { ConfiguredModule } from "@schlessera/brain-ui-sdk";
import type { BrainClient } from "./client.js";

/** Maximum size of any single config/settings/local-manifest file hashed into a fingerprint. */
const MAX_FINGERPRINT_FILE_BYTES = 1024 * 1024;
/** Upper bound on cached entries even when tracked files look unchanged. */
const DEFAULT_TTL_MS = 5 * 60_000;

type ModuleListResult = { enabled: ConfiguredModule[]; available: unknown[] };

export interface ModuleMetadataCache {
  list(opts?: { signal?: AbortSignal }): Promise<ModuleListResult>;
  settings(name: string, opts?: { signal?: AbortSignal }): Promise<unknown>;
  invalidate(name?: string): void;
  invalidateAll(): void;
}

interface ModuleMetadataCacheOptions {
  /** Safety TTL in milliseconds (default 5 minutes). */
  ttlMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

type ReadOutcome =
  | { kind: "missing" }
  | { kind: "file"; content: Buffer }
  | { kind: "uncacheable" };

/**
 * Read a bounded regular file without following symlinks. Any symlink, special
 * file, oversized file or unreadable entry fails closed as `uncacheable` so
 * unknown state never becomes a cache hit.
 */
function readRegularFileBounded(path: string): ReadOutcome {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "uncacheable" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FINGERPRINT_FILE_BYTES) {
      return { kind: "uncacheable" };
    }
    return { kind: "file", content: readFileSync(fd) };
  } catch {
    return { kind: "uncacheable" };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore close errors */
    }
  }
}

function statToken(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return null;
  }
}

/**
 * Verify every directory segment strictly inside `root` down to `targetDir`
 * is a real directory and never a symlink. Failing any segment returns
 * `"uncacheable"` so symlinked parent directories cannot escape `O_NOFOLLOW`.
 */
function verifyDirectoryChainNoSymlinks(
  root: string,
  targetDir: string,
  options?: { allowMissing?: boolean },
): "dir" | "missing" | "uncacheable" {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(targetDir);
  if (!isWithin(resolvedRoot, resolvedTarget, { separator: sep })) return "uncacheable";
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel) return "dir";
  let cur = resolvedRoot;
  for (const segment of rel.split(sep).filter(Boolean)) {
    cur = join(cur, segment);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && options?.allowMissing) return "missing";
      return "uncacheable";
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) return "uncacheable";
  }
  return "dir";
}

/**
 * Fingerprint the CLI executable (`node_modules/.bin/brain` or legacy
 * `scripts/brain-cli.ts`). A packaged bin is normally a symlink into
 * `node_modules/@schlessera/brain`; a fixture often writes a regular file in
 * place and rewrites it within the same millisecond, so regular files hash
 * their bytes while symlinks record target + target stat.
 */
function cliFingerprint(brainPath: string): string | null {
  const packaged = join(brainPath, "node_modules", ".bin", "brain");
  let binToken = "missing";
  try {
    const lst = lstatSync(packaged);
    if (lst.isSymbolicLink()) {
      const target = readlinkSync(packaged);
      const targetStat = statToken(packaged);
      if (targetStat === null || targetStat === "missing") return null;
      binToken = `link:${target}:${targetStat}`;
    } else if (lst.isFile()) {
      const read = readRegularFileBounded(packaged);
      if (read.kind === "uncacheable") return null;
      if (read.kind === "file") {
        binToken = `file:${createHash("sha256").update(read.content).digest("hex")}`;
      }
    } else {
      return null;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return null;
  }

  const scriptsState = verifyDirectoryChainNoSymlinks(brainPath, join(brainPath, "scripts"), {
    allowMissing: true,
  });
  if (scriptsState === "uncacheable") return null;
  let fallbackToken = "missing";
  if (scriptsState === "dir") {
    const fallback = readRegularFileBounded(join(brainPath, "scripts", "brain-cli.ts"));
    if (fallback.kind === "uncacheable") return null;
    if (fallback.kind === "file") {
      fallbackToken = `file:${createHash("sha256").update(fallback.content).digest("hex")}`;
    }
  }

  return `${binToken}|${fallbackToken}`;
}

/**
 * True when TypeScript/JavaScript source contains a relative, absolute, URL,
 * template-literal, computed, or `createRequire`-based import/export/require.
 * Such files can pull in sibling source files we do not walk, so we fail closed
 * instead of serving stale metadata.
 */
function hasRelativeModuleImport(source: string): boolean {
  return (
    /\bimport\s*['"](?:\.\.?(?:\/|['"])|\/|file:|data:|https?:)/i.test(source) ||
    /\bfrom\s*['"](?:\.\.?(?:\/|['"])|\/|file:|data:|https?:)/i.test(source) ||
    /\b(?:import|require(?:\.resolve)?|import\.meta\.resolve)\s*\(\s*(?:['"](?:\.\.?(?:\/|['"])|\/|file:|data:|https?:)|`|[^'"\s)])/i.test(
      source,
    ) ||
    /\bcreateRequire\b/.test(source)
  );
}

/**
 * Extract static string-literal `skills` paths declared in a local module
 * source file. Returns `null` (fail closed) for shorthand (`{ skills }`),
 * computed keys (`{ ["skills"]: ... }`), getter/assignment forms, or any
 * non-literal `skills:` expression we cannot resolve safely.
 */
function extractDeclaredSkillDirs(source: string): string[] | null {
  if (
    /[{,]\s*\[[^\]\r\n]+\]\s*:/.test(source) ||
    /[{,]\s*skills\s*[,}]/.test(source) ||
    /\bget\s+(?:['"]skills['"]|skills)\s*\(/.test(source) ||
    /(?:\.skills|\[\s*['"`]skills['"`]\s*\])\s*=/.test(source)
  ) {
    return null;
  }
  const dirs: string[] = [];
  const pattern = /(?:(['"])skills\1|\bskills\b)\s*:\s*/g;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    const rest = source.slice(match.index + match[0].length);
    const literal = /^(['"])([^'"\r\n]+)\1/.exec(rest);
    if (literal?.[2]) {
      dirs.push(literal[2]);
      continue;
    }
    if (/^(?:undefined|null|false)\b/.test(rest)) {
      continue;
    }
    return null;
  }
  return dirs;
}

function isLocalModuleSpecifier(key: string): boolean {
  return key.startsWith("./") || key.startsWith("../");
}

function hashLocalModuleDir(
  hash: ReturnType<typeof createHash>,
  brainPath: string,
  key: string,
): boolean {
  const root = resolve(brainPath);
  const dir = resolve(root, key);
  if (verifyDirectoryChainNoSymlinks(root, dir) !== "dir") return false;
  hash.update(`local:${key}\0`);
  const skillRelDirs = new Set<string>(["skills"]);
  for (const file of ["package.json", "module.ts", "module.js", "index.ts", "index.js"]) {
    const outcome = readRegularFileBounded(join(dir, file));
    if (outcome.kind === "uncacheable") return false;
    hash.update(`${file}:`);
    if (outcome.kind === "file") {
      if (file.endsWith(".ts") || file.endsWith(".js")) {
        const text = outcome.content.toString("utf8");
        if (hasRelativeModuleImport(text)) return false;
        const declaredSkills = extractDeclaredSkillDirs(text);
        if (declaredSkills === null) return false;
        for (const rel of declaredSkills) skillRelDirs.add(rel);
      }
      hash.update(outcome.content);
    } else {
      hash.update("missing");
    }
    hash.update("\0");
  }
  // Module skill descriptions affect `contextTokens` in `brain module list`.
  for (const relDir of [...skillRelDirs].sort()) {
    const skillsDir = resolve(dir, relDir);
    const skillsState = verifyDirectoryChainNoSymlinks(root, skillsDir, { allowMissing: true });
    if (skillsState === "uncacheable") return false;
    hash.update(`skills-dir:${relDir}:`);
    if (skillsState === "missing") {
      hash.update("missing\0");
      continue;
    }
    let entries;
    try {
      entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return false;
      const entryPath = join(skillsDir, entry.name);
      let lst;
      try {
        lst = lstatSync(entryPath);
      } catch {
        return false;
      }
      if (lst.isSymbolicLink()) return false;
      if (!lst.isDirectory()) continue;
      const skillFile = readRegularFileBounded(join(entryPath, "SKILL.md"));
      if (skillFile.kind === "uncacheable") return false;
      hash.update(`skill:${entry.name}:`);
      hash.update(skillFile.kind === "file" ? skillFile.content : "missing");
      hash.update("\0");
    }
  }
  return true;
}

interface ExtraLocalKeys {
  keys: readonly string[];
  onlyForConfigTsHash?: string | null;
}

interface BaseHashResult {
  hash: ReturnType<typeof createHash>;
  hashedLocalKeys: Set<string>;
  configTsHash: string;
}

interface FingerprintResult {
  fp: string;
  hashedLocalKeys: Set<string>;
  configTsHash: string;
}

/**
 * Shared base fingerprint covering config, package manifest, lockfiles, CLI
 * executable, installed module packages, and any local `./` modules.
 * Returns `null` (fail closed) whenever any input cannot be verified safely.
 */
function buildBaseHash(brainPath: string, extraLocal?: ExtraLocalKeys): BaseHashResult | null {
  const hash = createHash("sha256");

  const configTs = readRegularFileBounded(join(brainPath, "brain.config.ts"));
  if (configTs.kind === "uncacheable") return null;
  if (configTs.kind === "file" && hasRelativeModuleImport(configTs.content.toString("utf8"))) {
    return null;
  }
  const configTsHash =
    configTs.kind === "file"
      ? createHash("sha256").update(configTs.content).digest("hex")
      : "missing";
  hash.update("brain.config.ts:");
  hash.update(configTs.kind === "file" ? configTs.content : "missing");
  hash.update("\0");

  const configJson = readRegularFileBounded(join(brainPath, "brain.config.json"));
  if (configJson.kind === "uncacheable") return null;
  hash.update("brain.config.json:");
  hash.update(configJson.kind === "file" ? configJson.content : "missing");
  hash.update("\0");

  const pkg = readRegularFileBounded(join(brainPath, "package.json"));
  if (pkg.kind === "uncacheable") return null;
  hash.update("package.json:");
  hash.update(pkg.kind === "file" ? pkg.content : "missing");
  hash.update("\0");

  const cli = cliFingerprint(brainPath);
  if (cli === null) return null;
  hash.update(`cli:${cli}\0`);

  for (const lockfile of ["bun.lock", "bun.lockb", "package-lock.json"]) {
    const token = statToken(join(brainPath, lockfile));
    if (token === null) return null;
    hash.update(`${lockfile}:${token}\0`);
  }
  const scopeToken = statToken(join(brainPath, "node_modules", "@schlessera"));
  if (scopeToken === null) return null;
  hash.update(`scope:${scopeToken}\0`);

  const packageKeys = new Set<string>();
  const includeExtra =
    extraLocal &&
    (extraLocal.onlyForConfigTsHash === undefined ||
      extraLocal.onlyForConfigTsHash === configTsHash);
  const localKeys = new Set<string>(
    includeExtra ? extraLocal.keys.filter(isLocalModuleSpecifier) : [],
  );

  if (pkg.kind === "file") {
    try {
      const parsed = JSON.parse(pkg.content.toString("utf8")) as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      } | null;
      for (const bag of [parsed?.dependencies, parsed?.devDependencies]) {
        if (!bag || typeof bag !== "object") continue;
        for (const key of Object.keys(bag)) {
          if (key.startsWith("@schlessera/brain-module-")) packageKeys.add(key);
        }
      }
    } catch {
      return null;
    }
  }
  if (configJson.kind === "file") {
    try {
      const parsed = JSON.parse(configJson.content.toString("utf8")) as {
        modules?: Record<string, unknown>;
      } | null;
      if (parsed?.modules && typeof parsed.modules === "object") {
        for (const key of Object.keys(parsed.modules)) {
          if (isLocalModuleSpecifier(key)) localKeys.add(key);
          else packageKeys.add(key);
        }
      }
    } catch {
      return null;
    }
  }

  const nodeModulesRoot = resolve(brainPath, "node_modules");
  for (const key of [...packageKeys].sort()) {
    const pkgPath = resolve(nodeModulesRoot, key, "package.json");
    if (!isWithin(nodeModulesRoot, pkgPath, { separator: sep })) return null;
    const token = statToken(pkgPath);
    if (token === null) return null;
    hash.update(`modpkg:${key}:${token}\0`);
  }

  for (const key of [...localKeys].sort()) {
    if (!hashLocalModuleDir(hash, brainPath, key)) return null;
  }

  return { hash, hashedLocalKeys: localKeys, configTsHash };
}

function hashGitHead(hash: ReturnType<typeof createHash>, brainPath: string): boolean {
  const gitEntry = join(brainPath, ".git");
  let gitDir = gitEntry;
  try {
    const lst = lstatSync(gitEntry);
    if (lst.isFile()) {
      const pointer = readRegularFileBounded(gitEntry);
      if (pointer.kind !== "file") return false;
      const match = pointer.content.toString("utf8").match(/^gitdir:\s*(.+)\s*$/m);
      if (!match?.[1]) return false;
      gitDir = resolve(brainPath, match[1].trim());
    } else if (!lst.isDirectory()) {
      return false;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      hash.update("git:missing\0");
      return true;
    }
    return false;
  }

  let commonDir = gitDir;
  const commonFile = readRegularFileBounded(join(gitDir, "commondir"));
  if (commonFile.kind === "uncacheable") return false;
  if (commonFile.kind === "file") {
    const rel = commonFile.content.toString("utf8").trim();
    if (rel) commonDir = resolve(gitDir, rel);
  }

  const head = readRegularFileBounded(join(gitDir, "HEAD"));
  if (head.kind === "uncacheable") return false;
  hash.update("git-head:");
  hash.update(head.kind === "file" ? head.content : "missing");
  hash.update("\0");
  if (head.kind === "file") {
    const refMatch = head.content.toString("utf8").match(/^ref:\s*(.+)\s*$/m);
    if (refMatch?.[1]) {
      const refName = refMatch[1].trim();
      const refRoot = commonDir;
      const refPath = resolve(refRoot, refName);
      if (!isWithin(refRoot, refPath, { separator: sep })) return false;
      const refDirState = verifyDirectoryChainNoSymlinks(refRoot, dirname(refPath), {
        allowMissing: true,
      });
      if (refDirState === "uncacheable") return false;
      if (refDirState === "missing") {
        hash.update("git-ref:missing\0");
      } else {
        const refRead = readRegularFileBounded(refPath);
        if (refRead.kind === "uncacheable") return false;
        hash.update("git-ref:");
        hash.update(refRead.kind === "file" ? refRead.content : "missing");
        hash.update("\0");
      }
    }
  }
  const packedToken = statToken(join(commonDir, "packed-refs"));
  if (packedToken === null) return false;
  hash.update(`git-packed:${packedToken}\0`);
  return true;
}

function computeListFingerprint(
  brainPath: string,
  extraLocal?: ExtraLocalKeys,
): FingerprintResult | null {
  const base = buildBaseHash(brainPath, extraLocal);
  if (!base) return null;
  const { hash, hashedLocalKeys, configTsHash } = base;

  // Hash all settings/*.json files because invalid saved settings change
  // module availability in `brain module list`.
  const settingsDir = join(brainPath, "settings");
  try {
    const lst = lstatSync(settingsDir);
    if (!lst.isDirectory()) return null;
    const files = readdirSync(settingsDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
    for (const file of files) {
      const read = readRegularFileBounded(join(settingsDir, file));
      if (read.kind === "uncacheable") return null;
      hash.update(`settings/${file}:`);
      hash.update(read.kind === "file" ? read.content : "missing");
      hash.update("\0");
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    hash.update("settings:missing\0");
  }

  // Hash repo-local `.agents/skills/*/SKILL.md` because local skills shadow
  // module skills and change `contextTokens` in `brain module list`.
  // Package-materialized symlinks inside `.agents/skills/` are skipped by
  // skill discovery, so record their names without failing closed on them.
  const agentsSkillsDir = join(brainPath, ".agents", "skills");
  const agentsSkillsState = verifyDirectoryChainNoSymlinks(brainPath, agentsSkillsDir, {
    allowMissing: true,
  });
  if (agentsSkillsState === "uncacheable") return null;
  if (agentsSkillsState === "missing") {
    hash.update("agents-skills:missing\0");
  } else {
    let entries;
    try {
      entries = readdirSync(agentsSkillsDir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return null;
    }
    for (const entry of entries) {
      const entryPath = join(agentsSkillsDir, entry.name);
      let lst;
      try {
        lst = lstatSync(entryPath);
      } catch {
        return null;
      }
      if (lst.isSymbolicLink()) {
        hash.update(`agents-skill-link:${entry.name}\0`);
        continue;
      }
      if (!lst.isDirectory()) continue;
      const skillFile = readRegularFileBounded(join(entryPath, "SKILL.md"));
      if (skillFile.kind === "uncacheable") return null;
      hash.update(`agents-skill:${entry.name}:`);
      hash.update(skillFile.kind === "file" ? skillFile.content : "missing");
      hash.update("\0");
    }
  }

  return { fp: hash.digest("hex"), hashedLocalKeys, configTsHash };
}

function computeSettingsFingerprint(
  brainPath: string,
  name: string,
  extraLocal?: ExtraLocalKeys,
): FingerprintResult | null {
  const base = buildBaseHash(brainPath, extraLocal);
  if (!base) return null;
  const { hash, hashedLocalKeys, configTsHash } = base;

  const settingsDir = join(brainPath, "settings");
  try {
    const lst = lstatSync(settingsDir);
    if (!lst.isDirectory()) return null;
    const read = readRegularFileBounded(join(settingsDir, `${name}.json`));
    if (read.kind === "uncacheable") return null;
    hash.update(`settings/${name}.json:`);
    hash.update(read.kind === "file" ? read.content : "missing");
    hash.update("\0");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    hash.update(`settings/${name}.json:missing\0`);
  }

  // `getModuleSettings` checks git history for migration provenance.
  if (!hashGitHead(hash, brainPath)) return null;
  // Hash repo-local `.agents/skills/*/SKILL.md` because local skills shadow
  // module skills and change `contextTokens` in `brain module list`.
  // Package-materialized symlinks inside `.agents/skills/` are skipped by
  // skill discovery, so record their names without failing closed on them.
  const agentsSkillsDir = join(brainPath, ".agents", "skills");
  const agentsSkillsState = verifyDirectoryChainNoSymlinks(brainPath, agentsSkillsDir, {
    allowMissing: true,
  });
  if (agentsSkillsState === "uncacheable") return null;
  if (agentsSkillsState === "missing") {
    hash.update("agents-skills:missing\0");
  } else {
    let entries;
    try {
      entries = readdirSync(agentsSkillsDir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return null;
    }
    for (const entry of entries) {
      const entryPath = join(agentsSkillsDir, entry.name);
      let lst;
      try {
        lst = lstatSync(entryPath);
      } catch {
        return null;
      }
      if (lst.isSymbolicLink()) {
        hash.update(`agents-skill-link:${entry.name}\0`);
        continue;
      }
      if (!lst.isDirectory()) continue;
      const skillFile = readRegularFileBounded(join(entryPath, "SKILL.md"));
      if (skillFile.kind === "uncacheable") return null;
      hash.update(`agents-skill:${entry.name}:`);
      hash.update(skillFile.kind === "file" ? skillFile.content : "missing");
      hash.update("\0");
    }
  }

  return { fp: hash.digest("hex"), hashedLocalKeys, configTsHash };
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

interface CacheEntry<T> {
  fp: string;
  at: number;
  localKeys: string[];
  value: T;
}

interface InFlight<T> {
  fp: string;
  generation: number;
  controller: AbortController;
  waiters: Set<symbol>;
  promise: Promise<T>;
}

function waitWithSignal<T>(
  flight: InFlight<T>,
  signal: AbortSignal | undefined,
  onAllAborted: () => void,
): Promise<T> {
  const token = Symbol("waiter");
  flight.waiters.add(token);

  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = () => {
      flight.waiters.delete(token);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (flight.waiters.size === 0) {
        onAllAborted();
        flight.controller.abort(abortError(signal!));
      }
      rejectPromise(abortError(signal!));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    flight.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(structuredClone(value));
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(error);
      },
    );
  });
}

function isCacheableSettingsResult(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  // Error envelopes from `brain module settings` carry numeric HTTP `status` (404/409/422/500).
  return typeof (value as { status?: unknown }).status !== "number";
}

function localKeysFromList(result: ModuleListResult): string[] {
  return (result.enabled ?? [])
    .map((mod) => mod.key)
    .filter((key): key is string => typeof key === "string" && isLocalModuleSpecifier(key))
    .sort();
}

function localKeysFromSettings(result: unknown): string[] {
  const key = (result as { key?: unknown } | null)?.key;
  return typeof key === "string" && isLocalModuleSpecifier(key) ? [key] : [];
}

/**
 * Fingerprint-validated in-memory cache and single-flight coalescer for
 * `brain module list` and `brain module settings <name>` reads.
 *
 * Every read verifies a bounded, symlink-safe filesystem fingerprint before
 * serving cached metadata. Concurrent reads with the same fingerprint coalesce
 * into a single CLI run while preserving per-caller `AbortSignal` cancellation:
 * a pre-aborted caller rejects immediately without queueing, and the underlying
 * run cancels as soon as all active waiters have aborted.
 */
export function createModuleMetadataCache(
  brain: Pick<BrainClient, "modules" | "moduleSettings">,
  brainPath: string,
  options: ModuleMetadataCacheOptions = {},
): ModuleMetadataCache {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? (() => Date.now());

  let generation = 0;
  let cachedList: CacheEntry<ModuleListResult> | null = null;
  let inFlightList: InFlight<ModuleListResult> | null = null;
  let knownConfigTsHash: string | null = null;
  let knownListConfigTsHash: string | null = null;
  const knownSettingsConfigTsHash = new Map<string, string>();
  let knownLocalKeys = new Set<string>();

  const cachedSettings = new Map<string, CacheEntry<unknown>>();
  const inFlightSettings = new Map<string, InFlight<unknown>>();

  function knownExtraLocal(): ExtraLocalKeys | undefined {
    if (knownConfigTsHash === null || knownLocalKeys.size === 0) return undefined;
    return { keys: [...knownLocalKeys], onlyForConfigTsHash: knownConfigTsHash };
  }

  function rememberLocalKeys(configTsHash: string, keys: readonly string[]) {
    if (knownConfigTsHash !== configTsHash) {
      knownConfigTsHash = configTsHash;
      knownListConfigTsHash = null;
      knownSettingsConfigTsHash.clear();
      knownLocalKeys = new Set();
    }
    for (const key of keys) knownLocalKeys.add(key);
  }

  function invalidate(name?: string) {
    generation++;
    cachedList = null;
    inFlightList = null;
    if (name !== undefined) {
      cachedSettings.delete(name);
      inFlightSettings.delete(name);
    } else {
      cachedSettings.clear();
      inFlightSettings.clear();
      knownConfigTsHash = null;
      knownListConfigTsHash = null;
      knownSettingsConfigTsHash.clear();
      knownLocalKeys.clear();
    }
  }

  function list(opts?: { signal?: AbortSignal }): Promise<ModuleListResult> {
    if (opts?.signal?.aborted) return Promise.reject(abortError(opts.signal));
    if (!brain.modules) {
      return Promise.reject(new Error("Module settings are unavailable with this brain CLI"));
    }

    if (cachedList && now() - cachedList.at < ttlMs) {
      const check = computeListFingerprint(brainPath, { keys: cachedList.localKeys });
      if (check !== null && check.fp === cachedList.fp) {
        return Promise.resolve(structuredClone(cachedList.value));
      }
      cachedList = null;
    }

    const preExtra = knownExtraLocal();
    const base = computeListFingerprint(brainPath, preExtra);
    if (base === null) {
      return brain.modules({ signal: opts?.signal });
    }

    const canCoalesce =
      base.configTsHash === "missing" ||
      (knownConfigTsHash === base.configTsHash && knownListConfigTsHash === base.configTsHash);
    if (
      canCoalesce &&
      inFlightList &&
      inFlightList.generation === generation &&
      inFlightList.fp === base.fp &&
      !inFlightList.controller.signal.aborted
    ) {
      const activeFlight = inFlightList;
      return waitWithSignal(activeFlight, opts?.signal, () => {
        if (inFlightList === activeFlight) inFlightList = null;
      });
    }

    const startedGeneration = generation;
    const settleList = (value: ModuleListResult) => {
      if (startedGeneration === generation) {
        const post = computeListFingerprint(brainPath, preExtra);
        if (post !== null && post.fp === base.fp) {
          const localKeys = localKeysFromList(value);
          rememberLocalKeys(base.configTsHash, localKeys);
          knownListConfigTsHash = base.configTsHash;
          // Fail closed if any discovered local module was not already hashed
          // before the CLI started, since a mid-flight edit could not be detected.
          if (localKeys.every((key) => base.hashedLocalKeys.has(key))) {
            cachedList = {
              fp: post.fp,
              at: now(),
              localKeys: [...post.hashedLocalKeys].sort(),
              value: structuredClone(value),
            };
          }
        }
      }
      return value;
    };

    if (!canCoalesce) {
      // Until brain.config.ts local modules have been discovered for this config
      // hash, avoid coalescing concurrent callers so a mid-flight local module
      // edit cannot be served to a later caller.
      return brain.modules({ signal: opts?.signal }).then(settleList);
    }

    const controller = new AbortController();
    const flight: InFlight<ModuleListResult> = {
      fp: base.fp,
      generation: startedGeneration,
      controller,
      waiters: new Set(),
      promise: brain
        .modules({ signal: controller.signal })
        .then(settleList)
        .finally(() => {
          if (inFlightList === flight) inFlightList = null;
        }),
    };
    // Prevent unhandled rejection if all waiters detach before settlement.
    flight.promise.catch(() => {});
    inFlightList = flight;
    return waitWithSignal(flight, opts?.signal, () => {
      if (inFlightList === flight) inFlightList = null;
    });
  }

  function settings(name: string, opts?: { signal?: AbortSignal }): Promise<unknown> {
    if (opts?.signal?.aborted) return Promise.reject(abortError(opts.signal));
    if (!brain.moduleSettings) {
      return Promise.reject(new Error("Module settings are unavailable"));
    }

    const cached = cachedSettings.get(name);
    if (cached && now() - cached.at < ttlMs) {
      const check = computeSettingsFingerprint(brainPath, name, { keys: cached.localKeys });
      if (check !== null && check.fp === cached.fp) {
        return Promise.resolve(structuredClone(cached.value));
      }
      cachedSettings.delete(name);
    }

    const preExtra = knownExtraLocal();
    const base = computeSettingsFingerprint(brainPath, name, preExtra);
    if (base === null) {
      return brain.moduleSettings(name, "get");
    }

    const canCoalesce =
      base.configTsHash === "missing" ||
      (knownConfigTsHash === base.configTsHash &&
        (knownListConfigTsHash === base.configTsHash ||
          knownSettingsConfigTsHash.get(name) === base.configTsHash));
    const existing = inFlightSettings.get(name);
    if (
      canCoalesce &&
      existing &&
      existing.generation === generation &&
      existing.fp === base.fp &&
      !existing.controller.signal.aborted
    ) {
      return waitWithSignal(existing, opts?.signal, () => {
        if (inFlightSettings.get(name) === existing) inFlightSettings.delete(name);
      });
    }

    const startedGeneration = generation;
    const settleSettings = (value: unknown) => {
      if (startedGeneration === generation && isCacheableSettingsResult(value)) {
        const post = computeSettingsFingerprint(brainPath, name, preExtra);
        if (post !== null && post.fp === base.fp) {
          const localKeys = localKeysFromSettings(value);
          rememberLocalKeys(base.configTsHash, localKeys);
          knownSettingsConfigTsHash.set(name, base.configTsHash);
          // Fail closed if the module's local directory was not hashed pre-flight.
          if (localKeys.every((key) => base.hashedLocalKeys.has(key))) {
            cachedSettings.set(name, {
              fp: post.fp,
              at: now(),
              localKeys: [...post.hashedLocalKeys].sort(),
              value: structuredClone(value),
            });
          }
        }
      }
      return value;
    };

    if (!canCoalesce) {
      return brain.moduleSettings(name, "get").then(settleSettings);
    }

    const controller = new AbortController();
    const flight: InFlight<unknown> = {
      fp: base.fp,
      generation: startedGeneration,
      controller,
      waiters: new Set(),
      promise: brain
        .moduleSettings(name, "get")
        .then(settleSettings)
        .finally(() => {
          if (inFlightSettings.get(name) === flight) inFlightSettings.delete(name);
        }),
    };
    flight.promise.catch(() => {});
    inFlightSettings.set(name, flight);
    return waitWithSignal(flight, opts?.signal, () => {
      if (inFlightSettings.get(name) === flight) inFlightSettings.delete(name);
    });
  }

  return {
    list,
    settings,
    invalidate,
    invalidateAll: () => invalidate(),
  };
}
