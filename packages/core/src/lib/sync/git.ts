/**
 * The git plumbing `brain sync` runs on: one synchronous call per command.
 * Nothing here throws; a caller reads `code` and decides what a failure means.
 */

import { existsSync } from "fs";
import { createHash } from "crypto";
import { constants as osConstants } from "os";
import { join } from "path";
import { inheritedEnv } from "../../config/env.js";

/**
 * The fetched main, by its full name. Git resolves the short `origin/main`
 * to a tag or a local branch of that name before the remote-tracking ref.
 */
export const ORIGIN_MAIN = "refs/remotes/origin/main";

/** Default watchdog timeout (ms) for remote sync git operations (`fetch`, `push`). */
const SYNC_REMOTE_TIMEOUT_MS = 120_000;

interface GitOptions {
  /** Keep raw stdout (e.g. NUL-separated `-z` output) without trimming. */
  raw?: boolean;
  /** Fail instead of replacing invalid bytes in identity-bearing blobs. */
  strictUtf8?: boolean;
  /** Bytes for the command's standard input; without them it reads none. */
  stdin?: Uint8Array;
  /** Set for this command only. */
  env?: Record<string, string>;
  /** Watchdog timeout in milliseconds. Remote `fetch`/`push` default to `SYNC_REMOTE_TIMEOUT_MS`. */
  timeoutMs?: number;
}

interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
  /** Signal that terminated the git subprocess, when it did not exit normally. */
  signal?: string;
}

/** Bounds how much content one `blobHashes` read holds in memory. */
const BLOB_BATCH = 256;

const REMOTE_SUBCOMMANDS = new Set(["fetch", "push", "pull", "ls-remote", "clone"]);

function gitSubcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return undefined;
    if (
      arg === "-c" ||
      arg === "-C" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace" ||
      arg === "--config-env"
    ) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

/** Whether a `git` executable is on PATH. Spawning a missing one throws. */
export function gitInstalled(): boolean {
  return Bun.which("git") !== null;
}

/** Whether `root` has a git directory. Without git on PATH only a `.git` entry counts. */
export function isGitRepo(root: string): boolean {
  if (existsSync(join(root, ".git"))) return true;
  if (!gitInstalled()) return false;
  const proc = Bun.spawnSync(["git", "-C", root, "rev-parse", "--git-dir"], {
    env: inheritedEnv({ GIT_TERMINAL_PROMPT: "0" }),
  });
  return proc.exitCode === 0 && !proc.signalCode;
}

/** One git config value, trimmed; empty when it is unset or there is no git to ask. */
export function gitConfig(root: string, key: string): string {
  if (!gitInstalled()) return "";
  return git(root, ["config", "--get", key]).stdout;
}

/** Run `git -C root …`. stdout is trimmed unless `raw`, which keeps NUL-separated output intact. */
export function git(
  root: string,
  args: string[],
  rawOrOpts: boolean | GitOptions = false,
): GitResult {
  const opts = typeof rawOrOpts === "boolean" ? { raw: rawOrOpts } : rawOrOpts;
  const raw = opts.raw ?? false;
  const sub = gitSubcommand(args);
  const timeout =
    opts.timeoutMs ?? (sub && REMOTE_SUBCOMMANDS.has(sub) ? SYNC_REMOTE_TIMEOUT_MS : undefined);
  const proc = Bun.spawnSync(["git", "-C", root, ...args], {
    env: inheritedEnv({ GIT_TERMINAL_PROMPT: "0", ...opts.env }),
    ...(opts.stdin ? { stdin: opts.stdin } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  });
  const stdoutText = proc.stdout
    ? new TextDecoder("utf-8", { fatal: opts.strictUtf8, ignoreBOM: opts.strictUtf8 }).decode(
        proc.stdout,
      )
    : "";
  const stderrText = proc.stderr ? new TextDecoder().decode(proc.stderr).trim() : "";
  const signal = proc.signalCode ?? undefined;
  const signalNumber = signal ? (osConstants.signals as Record<string, number>)[signal] : undefined;
  const code =
    proc.exitCode !== null && !signal
      ? proc.exitCode
      : signalNumber !== undefined
        ? 128 + signalNumber
        : 128;
  let stderr = stderrText;
  if (code !== 0 && !stderr) {
    if (signal) stderr = `git ${sub ?? "command"} terminated by signal ${signal}`;
    else if (proc.exitCode === null) stderr = "git failed to execute";
  } else if (signal && !stderr.includes(signal)) {
    stderr = `${stderr} (terminated by signal ${signal})`;
  }
  return {
    stdout: raw ? stdoutText : stdoutText.trim(),
    stderr,
    code,
    ...(signal ? { signal } : {}),
  };
}

/** What `readGit` has read since the outermost `oneReading` began. */
let answers: Map<string, GitResult> | null = null;

/**
 * Run `read` against one state of the repository: in it, `readGit` asks Git
 * each question once. Deciding about one file takes the same few answers many
 * times over, and each costs a process. Nothing outlives `read`, which must
 * not be async and must not change a ref.
 */
export function oneReading<T>(read: () => T extends Promise<unknown> ? never : T): T {
  if (answers) return read();
  answers = new Map();
  try {
    return read();
  } finally {
    answers = null;
  }
}

/** `git` for a command that reads only commits and refs, never the index or
 * the working tree. */
export function readGit(root: string, args: string[], opts: GitOptions = {}): GitResult {
  const question = JSON.stringify([root, args, opts.raw, opts.strictUtf8]);
  const known = answers?.get(question);
  if (known) return known;
  const answer = git(root, args, opts);
  answers?.set(question, answer);
  return answer;
}

/** The SHA-256 of each blob's content, by blob ID, read by one git per batch. */
export function blobHashes(root: string, ids: Iterable<string>): Map<string, string> {
  const hashes = new Map<string, string>();
  const all = [...new Set(ids)];
  for (let at = 0; at < all.length; at += BLOB_BATCH) {
    const proc = Bun.spawnSync(["git", "-C", root, "cat-file", "--batch"], {
      env: inheritedEnv({ GIT_TERMINAL_PROMPT: "0" }),
      stdin: Buffer.from(all.slice(at, at + BLOB_BATCH).join("\n") + "\n"),
    });
    if (proc.exitCode !== 0) throw new Error(`Cannot read blobs: ${proc.stderr.toString().trim()}`);
    const out = proc.stdout;
    for (let start = 0; start < out.length;) {
      const end = out.indexOf(10, start);
      const header = /^([0-9a-f]+) blob (\d+)$/.exec(out.toString("latin1", start, end));
      start = end + 1;
      if (!header) continue; // Missing here, as in a partial clone.
      const size = Number(header[2]);
      const content = out.subarray(start, start + size);
      hashes.set(header[1]!, createHash("sha256").update(content).digest("hex"));
      start += size + 1;
    }
  }
  return hashes;
}

/** The bytes Git writes on checkout for the blob `id` at `path`: by the
 * attributes now in the working tree or, with `source`, by those of that
 * commit. Null when a filter fails, or Git is too old for `--attr-source`. */
export function checkoutForm(
  root: string,
  id: string,
  path: string,
  source?: string,
): Uint8Array | null {
  const attributes = source === undefined ? [] : [`--attr-source=${source}`];
  const proc = Bun.spawnSync(
    ["git", "-C", root, ...attributes, "cat-file", "--filters", `--path=${path}`, id],
    { env: inheritedEnv({ GIT_TERMINAL_PROMPT: "0" }) },
  );
  return proc.exitCode === 0 ? proc.stdout : null;
}

/**
 * The paths the index holds unmerged, once each. `-z` because without it git
 * quotes and escapes a non-ASCII or unusual path (`core.quotePath`), and the
 * quoted form names no file `git show` can find.
 */
export function unmergedPaths(root: string): string[] {
  return git(root, ["diff", "--name-only", "-z", "--diff-filter=U"], true)
    .stdout.split("\0")
    .filter(Boolean);
}

export function currentBranch(root: string): string {
  return git(root, ["branch", "--show-current"]).stdout || "(detached HEAD)";
}

/**
 * Absolute path of `name` under the git directory. `--git-path` follows a
 * linked worktree to its own `.git/worktrees/<name>/` directory, where a
 * plain `join(root, ".git", name)` would name a file that is not there.
 */
export function gitPath(root: string, name: string): string {
  return git(root, ["rev-parse", "--path-format=absolute", "--git-path", name]).stdout;
}

/** `gitPath` of every name, from one process. */
export function gitPaths(root: string, names: readonly string[]): string[] {
  const asked = names.flatMap((name) => ["--git-path", name]);
  const found = git(root, ["rev-parse", "--path-format=absolute", ...asked]).stdout;
  const paths = found.split("\n");
  // Git failed, or the git directory has a line break in its name.
  return paths.length === names.length ? paths : names.map((name) => gitPath(root, name));
}

/** True when `ref` resolves to an object. */
export function refExists(root: string, ref: string): boolean {
  return readGit(root, ["rev-parse", "-q", "--verify", ref]).code === 0;
}

/** True when `ancestor` is reachable from `descendant` (a commit is its own ancestor). */
export function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return git(root, ["merge-base", "--is-ancestor", ancestor, descendant]).code === 0;
}
