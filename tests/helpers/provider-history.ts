import { expect } from "bun:test";
import { DEADLINE_FACTOR_ENV, watchdogMs } from "../../scripts/test-deadlines.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { directory as maintenanceLedger } from "../../packages/host-runtime/src/server/maintenance-temp-ledger.ts";
import { TEST_MANAGED_SETTINGS } from "../../scripts/claude-launch.ts";
import { WSL_SYSTEM32, wslPolicyMasks } from "../../scripts/measure/claude-runtime-isolation.ts";

export interface Exchange {
  turn: number;
  path: string;
  raw: string;
  main: boolean;
  answer: Record<string, unknown>;
}
export interface HistoryCapture {
  sessions: string[];
  exchanges: Exchange[];
  appends: unknown[];
  budgets?: unknown[];
  /** #6762: each turn's repository choice and access, from the history a reloaded page reads. */
  access?: unknown[];
  /** Private qualification evidence, never a product frame. */
  qualification?: Record<string, unknown>;
  voiceRefusal?: { message: string; before: number; after: number };
  /** Host calls a backend's reference tools made, as the host received them (#2432). */
  calls?: unknown[];
  /** #5703: what the host's secret handler stored, by name, as the owner entered it. */
  stored?: Record<string, string>;
  /** Digests of the tool roster a backend assembled for each turn, where the client may replay an earlier one. */
  rosters?: (string | null)[];
  /** #5715: the once-per-chat facts still queued in the session's prompt context after its last turn. */
  oncePending?: Record<string, string>;
  /** #5550: the origin of the capture server the turns' inference relay forwards to, exactly as it listens. */
  receiver?: string;
  /** #5268: what each Google card named, what the Google host reported and the MCP tools it called, in order. */
  gmail?: {
    cards: { item: unknown; sourceToolUseId: string | null }[];
    reports: string[];
    calls: string[];
    /** #5127: each training warning's recipient and account, every Google card in order, and the confirmations recorded. */
    warnings: { recipient: unknown; account: unknown }[];
    order: ("training" | "read")[];
    confirmations: { id: string; recipient: unknown; account: string; confirmedAt: number }[];
    /** #5612 item 18: the tool each training warning was raised for, `google_retained_history` before inference. */
    warningTools?: string[];
  };
  /** #5612 item 18: how a turn the host refused before inference ended, as its client saw it. */
  refused?: unknown;
  /** #5612 item 32: the training confirmations recorded when that refused turn ended, before the turn after it. */
  refusedConfirmations?: unknown[];
}
export type Captures = Record<string, HistoryCapture>;

/** Preserve every content byte, including schema/input properties named cache_control. */
export function bytes(value: unknown): string {
  return JSON.stringify(value);
}

/** Only API cache-breakpoint positions may move; never walk arbitrary payloads. */
function cacheBlock(block: any): any {
  if (!block || typeof block !== "object" || Array.isArray(block)) return block;
  const { cache_control: _breakpoint, ...rest } = block;
  // Tool-result content is a list of API content blocks too. Tool-use input,
  // schema properties, document data and other nested JSON remain untouched.
  if (rest.type === "tool_result" && Array.isArray(rest.content))
    rest.content = rest.content.map(cacheBlock);
  return rest;
}
export function withoutMessageCacheControls(items: any[]): any[] {
  return items.map((item) =>
    item && Array.isArray(item.content) ? { ...item, content: item.content.map(cacheBlock) } : item,
  );
}

/**
 * The provider-history rule's one encoding equivalence (2026-11-26, #4324):
 * the API documents string content as shorthand for one text block, and the
 * pinned client wraps exactly the message that carries the moving cache
 * breakpoint in that block. Only a non-empty string message content becomes
 * `[{ type: "text", text }]`; every other byte, the top-level system
 * included, stays exactly as sent.
 */
export function canonicalMessageContent(items: any[]): any[] {
  return items.map((item) =>
    item && typeof item.content === "string" && item.content !== ""
      ? { ...item, content: [{ type: "text", text: item.content }] }
      : item,
  );
}

export function identical(expected: unknown, actual: unknown, label: string): void {
  compareBytes(bytes(expected), bytes(actual), label);
}
/** Names in successful new tool results for this response's actual ToolSearch calls. */
export function discoveredToolNames(previous: Exchange, next: Exchange): string[] {
  const calls = new Set(
    ((previous.answer.content as any[]) ?? [])
      .filter((part) => part.type === "tool_use" && part.name === "ToolSearch")
      .map((part) => part.id),
  );
  const found = new Set<string>();
  for (const message of messages(next).slice(messages(previous).length)) {
    if (!Array.isArray(message.content)) continue;
    for (const result of message.content) {
      if (
        result.type !== "tool_result" ||
        !calls.has(result.tool_use_id) ||
        result.is_error === true ||
        !Array.isArray(result.content)
      )
        continue;
      for (const ref of result.content)
        if (ref.type === "tool_reference" && typeof ref.tool_name === "string")
          found.add(ref.tool_name);
    }
  }
  return [...found];
}

/** Discovery may insert referenced definitions; all prior bytes and relative order stay fixed. */
export function providerTools(previous: Exchange, next: Exchange, label: string): void {
  const before = body(previous).tools,
    after = body(next).tools;
  const refs = new Set(discoveredToolNames(previous, next));
  if (!refs.size) {
    identical(before, after, label);
    return;
  }
  const names = new Set(before.map((tool: any) => tool.name));
  expect(new Set(after.map((tool: any) => tool.name)).size, `${label}: unique definitions`).toBe(
    after.length,
  );
  identical(
    before,
    after.filter((tool: any) => names.has(tool.name)),
    `${label}: earlier definitions and relative order`,
  );
  for (const tool of after.filter((tool: any) => !names.has(tool.name))) {
    expect(tool.defer_loading, `${label}: discovered definition is deferred`).toBe(true);
    expect(
      refs.has(tool.name),
      `${label}: definition was actually referenced by this ToolSearch`,
    ).toBe(true);
  }
}

/** The local Claude CLI may replay old system bytes; also hold the actual
 * SDK systemPrompt option (or its production fingerprint for hosted turns). */
export function identicalSystemPromptOptions(appends: readonly unknown[], label: string): void {
  expect(appends, `${label}: capture every turn`).toHaveLength(3);
  const [first, ...rest] = appends;
  expect(first, `${label}: present capture`).not.toBeNull();
  expect(first, `${label}: defined capture`).not.toBeUndefined();
  for (const next of rest) identical(first, next, label);
}

function compareBytes(expected: string, actual: string, label: string): void {
  const left = Buffer.from(expected),
    right = Buffer.from(actual);
  let offset = 0;
  while (offset < Math.min(left.length, right.length) && left[offset] === right[offset]) offset++;
  if (offset === left.length && offset === right.length) return;
  const context = (buffer: Buffer) =>
    JSON.stringify(buffer.subarray(Math.max(0, offset - 120), offset + 120).toString());
  throw new Error(
    `${label}: first differing byte ${offset}\nexpected: ${context(left)}\nreceived: ${context(right)}`,
  );
}

export function main(capture: HistoryCapture): Exchange[] {
  return capture.exchanges.filter((e) => e.main);
}
export function pairs(capture: HistoryCapture): Array<[Exchange, Exchange]> {
  const requests = main(capture);
  return requests.slice(1).map((next, i) => [requests[i]!, next]);
}
export function body(exchange: Exchange): any {
  const request = JSON.parse(exchange.raw);
  if (Array.isArray(request.tools)) request.tools = request.tools.map(cacheBlock);
  if (Array.isArray(request.system)) request.system = request.system.map(cacheBlock);
  if (Array.isArray(request.messages))
    request.messages = withoutMessageCacheControls(canonicalMessageContent(request.messages));
  return request;
}
function instructionCount(input: any[]): number {
  const index = input.findIndex((item) => item.role !== "system" && item.role !== "developer");
  return index === -1 ? input.length : index;
}
export function system(exchange: Exchange): unknown {
  const request = body(exchange);
  return request.system ?? request.input.slice(0, instructionCount(request.input));
}
export function messages(exchange: Exchange): any[] {
  const request = body(exchange);
  return request.messages ?? request.input.slice(instructionCount(request.input));
}
/** A request's newest turn message: the production model may end it with a runtime system message. */
export function newest(exchange: Exchange): any {
  return messages(exchange).findLast((message) => message.role !== "system");
}
/** Raw sent messages, before any comparison normalization. */
export function sentMessages(exchange: Exchange): any[] {
  return JSON.parse(exchange.raw).messages ?? [];
}
export function history(previous: Exchange, next: Exchange): void {
  const prefix = [...messages(previous), previous.answer];
  identical(
    prefix,
    messages(next).slice(0, prefix.length),
    `messages turn ${previous.turn} -> ${next.turn}`,
  );
  expect(
    messages(next).length,
    "new user/tool result follows the complete old prefix",
  ).toBeGreaterThan(prefix.length);
}
/**
 * #5268: two captures of the same turns sent the provider the same tools,
 * system and messages, request for request: whatever differed between their
 * hosts never reached the model.
 */
export function sameProviderRequests(
  expected: HistoryCapture,
  actual: HistoryCapture,
  label: string,
): void {
  const before = main(expected),
    after = main(actual);
  expect(after.length, `${label}: the same number of requests`).toBe(before.length);
  before.forEach((exchange, index) => {
    identical(body(exchange).tools, body(after[index]!).tools, `${label} tools ${index}`);
    identical(system(exchange), system(after[index]!), `${label} system ${index}`);
    identical(messages(exchange), messages(after[index]!), `${label} messages ${index}`);
  });
}
/**
 * Rule 4: budgets stay internal. Both brain-kit's own retired notes (#2051) and
 * what the Claude runtime injects on its own (#5696): the `budget_usd` reminder
 * `maxBudgetUsd` turns on, and the `total_tokens` countdown, in the system
 * prompt or as a reminder attachment. Every exchange is checked, auxiliary and
 * subagent requests included.
 */
const INTERNAL_NOTES: ReadonlyArray<[RegExp, string]> = [
  [
    /Host inference capabilities|list-price usage limits|unpriced token stop/,
    "internal budget note in provider request (#2051)",
  ],
  [/USD budget:/, "runtime budget reminder in provider request (#5696)"],
  [/<total_tokens>/, "runtime token countdown in provider request (#5696)"],
];
/** `runtimeCountdown` exempts only the countdown of a Claude session created before its pin. */
export function noInternalNotes(
  capture: HistoryCapture,
  { runtimeCountdown = false }: { runtimeCountdown?: boolean } = {},
): void {
  for (const exchange of capture.exchanges) {
    const raw = bytes(body(exchange));
    for (const [pattern, label] of INTERNAL_NOTES) {
      if (runtimeCountdown && pattern.source === "<total_tokens>") continue;
      const match = pattern.exec(raw);
      if (match) compareBytes(raw.slice(0, match.index), raw, label);
    }
  }
}

/** TEST-NET-1 (RFC 5737): reserved for documentation, never routed. */
export const UNREACHABLE_MODEL = "http://192.0.2.1:9";

/**
 * Managed Claude Code settings of the shape that once sent a test's turn to a
 * real model (#6119): a base URL and a key helper, which beat the test's own
 * loopback `ANTHROPIC_BASE_URL` and key. Here the URL is unreachable, with no
 * retries, so a CLI that read them fails at once.
 */
export const UNREACHABLE_MANAGED_SETTINGS = {
  apiKeyHelper: "echo odysseus-managed-helper-key",
  env: { ANTHROPIC_BASE_URL: UNREACHABLE_MODEL, CLAUDE_CODE_MAX_RETRIES: "0" },
};

/** Basic OS/account resolution files a private /etc keeps; never the host's managed CLI policy. */
const SYSTEM_FILES = [
  "passwd",
  "group",
  "nsswitch.conf",
  "os-release",
  "localtime",
  "hosts",
  "resolv.conf",
];

/**
 * A private /etc at `dir`, holding only empty bind targets for the kept system
 * files and, when given, `settings` as its managed Claude Code settings, and
 * the bwrap options that lay it over /etc with the outer view's system files.
 * It works even when the runner has no /etc/claude-code.
 */
export function privateEtc(dir: string, settings?: object): string[] {
  mkdirSync(join(dir, "claude-code"), { recursive: true });
  for (const name of SYSTEM_FILES) writeFileSync(join(dir, name), "");
  if (settings)
    writeFileSync(join(dir, "claude-code/managed-settings.json"), JSON.stringify(settings));
  return [
    "--ro-bind",
    dir,
    "/etc",
    ...SYSTEM_FILES.flatMap((name) => ["--ro-bind-try", `/etc/${name}`, `/etc/${name}`]),
  ];
}

/** What `captureOffline` lays around its probe. */
export interface OfflineOptions {
  isolateManagedSettings?: boolean;
  managedSettings?: object;
  hostManagedSettings?: object;
  windowsSystem32?: string;
}

/**
 * The argv that runs a probe file with `bun` in `captureOffline`'s isolation,
 * staging whatever it binds in `scratch`: `offlineIsolation`, then the probe.
 */
export function offlineArgv(
  probe: string,
  scratch: string,
  options: OfflineOptions = {},
  exists: (path: string) => boolean = existsSync,
): string[] {
  const root = resolve(import.meta.dir, "../..");
  return [
    ...offlineIsolation(scratch, options, exists),
    process.execPath,
    "--preload",
    join(root, "scripts/test-network-child-preload.ts"),
    probe,
    scratch,
  ];
}

/**
 * The bwrap prefix of `captureOffline`'s isolation, staging whatever it binds
 * in `scratch`: a command appended to it runs with only loopback. With
 * `isolateManagedSettings` it also hides the Windows-side managed policy a
 * WSL host exposes: an empty
 * tmpfs over each of `/mnt/c/Program Files` and `/mnt/c/Windows/System32`
 * that `exists`, the masks the measurement isolation lays (#6117). With
 * `windowsSystem32` the probe sees that directory at `/mnt/c/Windows/System32`
 * on an otherwise empty `/mnt` in their place, whatever the host has.
 * The probe gets a maintenance ledger of its own: the default one belongs to
 * every process of this user on the host, and a worker that cannot reserve in
 * time tells its model that scratch is read-only (#6387).
 * Like `OUTER_SANDBOX`, it lays no `--proc` over the inherited /proc (#1710).
 */
export function offlineIsolation(
  scratch: string,
  options: OfflineOptions = {},
  exists: (path: string) => boolean = existsSync,
): string[] {
  const host = options.hostManagedSettings
    ? [
        "bwrap",
        "--bind",
        "/",
        "/",
        ...privateEtc(join(scratch, "host-etc"), options.hostManagedSettings),
        "--dev",
        "/dev",
        "--",
      ]
    : [];
  const windows = options.windowsSystem32
    ? ["--tmpfs", "/mnt", "--bind", options.windowsSystem32, WSL_SYSTEM32]
    : options.isolateManagedSettings
      ? wslPolicyMasks(exists).flatMap((path) => ["--tmpfs", path])
      : [];
  const ledger = join(scratch, "maintenance-ledger");
  for (const path of [ledger, maintenanceLedger()])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const inner = join(scratch, "managed-settings");
  const etc = options.isolateManagedSettings ? privateEtc(inner, options.managedSettings) : [];
  if (options.isolateManagedSettings && options.managedSettings)
    writeFileSync(join(inner, "claude-code", TEST_MANAGED_SETTINGS), "");
  return [
    ...host,
    "bwrap",
    "--unshare-net",
    "--bind",
    "/",
    "/",
    "--bind",
    ledger,
    maintenanceLedger(),
    ...etc,
    ...windows,
    "--dev",
    "/dev",
  ];
}

/**
 * The bwrap prefix for a test that builds its own sandbox around a probe that
 * starts the Claude Code CLI: loopback only, and none of a host's managed
 * settings. It runs on a stand-in host whose managed settings point at an
 * unreachable model, so the test itself proves that they are hidden (#6479).
 * Further bwrap options, then the command, follow it; `scratch` holds the files
 * it binds.
 */
export function offlineClaudeSandbox(scratch: string): string[] {
  return offlineIsolation(scratch, {
    isolateManagedSettings: true,
    hostManagedSettings: UNREACHABLE_MANAGED_SETTINGS,
  });
}

/**
 * Further bwrap options for that sandbox: a /tmp of its own. It keeps host-wide
 * /tmp state, such as the per-UID maintenance ledger that other test processes
 * hold, out of the probe (#3019). The checkout and `scratch` stay where they
 * are, because either may itself be below the /tmp this covers (#1931).
 */
export function privateTmp(scratch: string): string[] {
  const checkout = resolve(import.meta.dir, "../..");
  return ["--tmpfs", "/tmp", "--bind", checkout, checkout, "--bind", scratch, scratch];
}

/**
 * Runs a probe file with `bun`, passing it a scratch directory, inside a network
 * namespace with only loopback, and returns the JSON it wrote to
 * `<scratch>/requests.json`.
 *
 * - `isolateManagedSettings`: the probe also sees a private /etc, without the
 *   host's managed Claude Code settings, and, on a WSL host, neither the
 *   Windows-side policy directory nor the `reg.exe` the CLI reads registry
 *   policy through. A probe that starts the installed Claude CLI needs it:
 *   those settings beat a loopback base URL (#6105, #6117).
 * - `managedSettings`: managed settings inside that private /etc, as the probe
 *   sees them.
 * - `hostManagedSettings`: the isolation runs on a stand-in host, an outer
 *   namespace whose own /etc carries these managed settings, so a test proves
 *   the isolation hides a host's settings even where its host has none (#6119).
 * - `windowsSystem32`: a directory the probe sees at `/mnt/c/Windows/System32`,
 *   on an otherwise empty `/mnt`, so a test can stand in a recording `reg.exe`
 *   on any host.
 */
export async function captureOffline(
  probe: string,
  options: OfflineOptions = {},
): Promise<Captures> {
  const root = resolve(import.meta.dir, "../..");
  const scratch = mkdtempSync(join(tmpdir(), "odysseus-provider-history-"));
  const child = Bun.spawn(offlineArgv(probe, scratch, options), {
    cwd: root,
    env: {
      PATH: process.env.PATH!,
      LANG: "C.UTF-8",
      TMPDIR: tmpdir(),
      HOME: join(scratch, "home"),
      PI_CODING_AGENT_DIR: join(scratch, "pi-agent"),
      ...(process.env[DEADLINE_FACTOR_ENV]
        ? { [DEADLINE_FACTOR_ENV]: process.env[DEADLINE_FACTOR_ENV] }
        : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill(), watchdogMs(170_000));
  try {
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, err || out).toBe(0);
    return JSON.parse(readFileSync(join(scratch, "requests.json"), "utf8"));
  } finally {
    clearTimeout(deadline);
    child.kill();
    rmSync(scratch, { recursive: true, force: true });
  }
}
