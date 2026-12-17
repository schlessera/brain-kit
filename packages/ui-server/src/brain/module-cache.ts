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
import { join, resolve, sep } from "node:path";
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

function statToken(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "error";
  }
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
      binToken = `link:${target}:${statToken(packaged)}`;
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

  const fallback = readRegularFileBounded(join(brainPath, "scripts", "brain-cli.ts"));
  if (fallback.kind === "uncacheable") return null;
  const fallbackToken =
    fallback.kind === "file"
      ? `file:${createHash("sha256").update(fallback.content).digest("hex")}`
      : "missing";

  return `${binToken}|${fallbackToken}`;
}

/**
 * True when TypeScript/JavaScript source contains a relative import/export or
 * dynamic import/require. Such files can pull in sibling source files we do
 * not walk, so we fail closed instead of serving stale metadata.
 */
function hasRelativeModuleImport(source: string): boolean {
  return (
    /\b(?:import|export)\b[^;\n]*?['"]\.\.?\//.test(source) ||
    /\b(?:import|require)\s*\(\s*['"]\.\.?\//.test(source)
  );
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
  if (!isWithin(root, dir, { separator: sep })) return false;
  hash.update(`local:${key}\0`);
  for (const file of ["package.json", "module.ts", "module.js", "index.ts", "index.js"]) {
    const outcome = readRegularFileBounded(join(dir, file));
    if (outcome.kind === "uncacheable") return false;
    hash.update(`${file}:`);
    if (outcome.kind === "file") {
      if (
        (file.endsWith(".ts") || file.endsWith(".js")) &&
        hasRelativeModuleImport(outcome.content.toString("utf8"))
      ) {
        return false;
      }
      hash.update(outcome.content);
    } else {
      hash.update("missing");
    }
    hash.update("\0");
  }
  // Module skill descriptions affect `contextTokens` in `brain module list`.
  const skillsDir = join(dir, "skills");
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true })
      .map((entry) => entry.name)
      .sort();
    for (const entry of entries) {
      const skillFile = readRegularFileBounded(join(skillsDir, entry, "SKILL.md"));
      if (skillFile.kind === "uncacheable") return false;
      hash.update(`skill:${entry}:`);
      hash.update(skillFile.kind === "file" ? skillFile.content : "missing");
      hash.update("\0");
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return false;
  }
  return true;
}

/**
 * Shared base fingerprint covering config, package manifest, lockfiles, CLI
 * executable, installed module packages, and any local `./` modules.
 * Returns `null` (fail closed) whenever any input cannot be verified safely.
 */
function buildBaseHash(
  brainPath: string,
  extraLocalKeys: readonly string[],
): ReturnType<typeof createHash> | null {
  const hash = createHash("sha256");

  const configTs = readRegularFileBounded(join(brainPath, "brain.config.ts"));
  if (configTs.kind === "uncacheable") return null;
  if (configTs.kind === "file" && hasRelativeModuleImport(configTs.content.toString("utf8"))) {
    return null;
  }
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
    hash.update(`${lockfile}:${statToken(join(brainPath, lockfile))}\0`);
  }
  hash.update(`scope:${statToken(join(brainPath, "node_modules", "@schlessera"))}\0`);

  const packageKeys = new Set<string>();
  const localKeys = new Set<string>(extraLocalKeys.filter(isLocalModuleSpecifier));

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
      /* invalid package.json is still covered by its content hash */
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
      /* covered by configJson content hash */
    }
  }

  const nodeModulesRoot = resolve(brainPath, "node_modules");
  for (const key of [...packageKeys].sort()) {
    const pkgPath = resolve(nodeModulesRoot, key, "package.json");
    if (!isWithin(nodeModulesRoot, pkgPath, { separator: sep })) return null;
    hash.update(`modpkg:${key}:${statToken(pkgPath)}\0`);
  }

  for (const key of [...localKeys].sort()) {
    if (!hashLocalModuleDir(hash, brainPath, key)) return null;
  }

  return hash;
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
      const refRead = readRegularFileBounded(refPath);
      if (refRead.kind === "uncacheable") return false;
      hash.update("git-ref:");
      hash.update(refRead.kind === "file" ? refRead.content : "missing");
      hash.update("\0");
    }
  }
  hash.update(`git-packed:${statToken(join(commonDir, "packed-refs"))}\0`);
  return true;
}

function computeListFingerprint(
  brainPath: string,
  extraLocalKeys: readonly string[] = [],
): string | null {
  const hash = buildBaseHash(brainPath, extraLocalKeys);
  if (!hash) return null;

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

  return hash.digest("hex");
}

function computeSettingsFingerprint(
  brainPath: string,
  name: string,
  extraLocalKeys: readonly string[] = [],
): string | null {
  const hash = buildBaseHash(brainPath, extraLocalKeys);
  if (!hash) return null;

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
  return hash.digest("hex");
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

  const cachedSettings = new Map<string, CacheEntry<unknown>>();
  const inFlightSettings = new Map<string, InFlight<unknown>>();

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
    }
  }

  function list(opts?: { signal?: AbortSignal }): Promise<ModuleListResult> {
    if (opts?.signal?.aborted) return Promise.reject(abortError(opts.signal));
    if (!brain.modules) {
      return Promise.reject(new Error("Module settings are unavailable with this brain CLI"));
    }

    if (cachedList && now() - cachedList.at < ttlMs) {
      const checkFp = computeListFingerprint(brainPath, cachedList.localKeys);
      if (checkFp !== null && checkFp === cachedList.fp) {
        return Promise.resolve(structuredClone(cachedList.value));
      }
      cachedList = null;
    }

    const baseFp = computeListFingerprint(brainPath);
    if (baseFp === null) {
      return brain.modules({ signal: opts?.signal });
    }

    if (
      inFlightList &&
      inFlightList.generation === generation &&
      inFlightList.fp === baseFp &&
      !inFlightList.controller.signal.aborted
    ) {
      const activeFlight = inFlightList;
      return waitWithSignal(activeFlight, opts?.signal, () => {
        if (inFlightList === activeFlight) inFlightList = null;
      });
    }

    const controller = new AbortController();
    const startedGeneration = generation;
    const flight: InFlight<ModuleListResult> = {
      fp: baseFp,
      generation: startedGeneration,
      controller,
      waiters: new Set(),
      promise: brain
        .modules({ signal: controller.signal })
        .then((value) => {
          if (startedGeneration === generation) {
            const postBaseFp = computeListFingerprint(brainPath);
            if (postBaseFp !== null && postBaseFp === baseFp) {
              const localKeys = localKeysFromList(value);
              const fullFp =
                localKeys.length === 0 ? postBaseFp : computeListFingerprint(brainPath, localKeys);
              if (fullFp !== null) {
                cachedList = { fp: fullFp, at: now(), localKeys, value: structuredClone(value) };
              }
            }
          }
          return value;
        })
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
      const checkFp = computeSettingsFingerprint(brainPath, name, cached.localKeys);
      if (checkFp !== null && checkFp === cached.fp) {
        return Promise.resolve(structuredClone(cached.value));
      }
      cachedSettings.delete(name);
    }

    const baseFp = computeSettingsFingerprint(brainPath, name);
    if (baseFp === null) {
      return brain.moduleSettings(name, "get");
    }

    const existing = inFlightSettings.get(name);
    if (
      existing &&
      existing.generation === generation &&
      existing.fp === baseFp &&
      !existing.controller.signal.aborted
    ) {
      return waitWithSignal(existing, opts?.signal, () => {
        if (inFlightSettings.get(name) === existing) inFlightSettings.delete(name);
      });
    }

    const controller = new AbortController();
    const startedGeneration = generation;
    const flight: InFlight<unknown> = {
      fp: baseFp,
      generation: startedGeneration,
      controller,
      waiters: new Set(),
      promise: brain
        .moduleSettings(name, "get")
        .then((value) => {
          if (startedGeneration === generation && isCacheableSettingsResult(value)) {
            const postBaseFp = computeSettingsFingerprint(brainPath, name);
            if (postBaseFp !== null && postBaseFp === baseFp) {
              const localKeys = localKeysFromSettings(value);
              const fullFp =
                localKeys.length === 0
                  ? postBaseFp
                  : computeSettingsFingerprint(brainPath, name, localKeys);
              if (fullFp !== null) {
                cachedSettings.set(name, {
                  fp: fullFp,
                  at: now(),
                  localKeys,
                  value: structuredClone(value),
                });
              }
            }
          }
          return value;
        })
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
