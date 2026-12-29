/**
 * The hosted brain bridge's inventory check (#4325). It runs only inside the
 * turn's sandbox, with its working directory at the brain root, so the host
 * never reads a brain file to decide the roster.
 *
 * The bridge replaces the project's `brain` stdio entry, so it may stand in
 * only for an entry it reproduces exactly, which the runtime would start:
 * - `bun node_modules/.bin/brain mcp` with no environment, working directory
 *   or other option (an `env` could select another `BRAIN_ROOT`, F22);
 * - not disabled by the project's Claude settings (F13);
 * - served by the same `@schlessera/brain` version as the host's static read
 *   definitions, passed as the first argument, so the bridge never advertises
 *   a tool or argument the brain's own server lacks (F14; versions move in
 *   lockstep);
 * - with an index the read-only forwarder can open: the bridge runs `brain
 *   mcp` with a read-only index, which cannot create a missing one, nor a
 *   WAL database's `-wal`/`-shm` sidecars, while the project's own stdio
 *   entry can (#4894 round 7 F4, round 8 F2).
 * Anything else, including a missing or unreadable file, exits with
 * {@link NOT_CANONICAL}, and the host keeps the original stdio entry. A
 * qualifying brain runs `brain module list --json` and passes its output and
 * exit status through. When an active module declares MCP tools, the output
 * gains `definitions`: the rows the brain's own server would list for them
 * (#4381), or nothing when they cannot all be built.
 * When the project can also start another MCP server, the output gains
 * `otherServers: true` and the listing runs with tool search off, the setting
 * the session then keeps (#4415).
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";

/** Exit status for a project entry the bridge cannot reproduce. */
export const NOT_CANONICAL = 3;

/** Second argument of the run that already has tool search off. */
const SEARCH_OFF = "search-off";

/** The one project entry the bridge reproduces, byte for byte. */
export function canonicalBrainEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const { command, args, type, ...rest } = entry as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    (type === undefined || type === "stdio") &&
    command === "bun" &&
    Array.isArray(args) &&
    args.length === 2 &&
    args[0] === "node_modules/.bin/brain" &&
    args[1] === "mcp"
  );
}

/** Whether project Claude settings turn one project server off (F13). */
export function projectDisables(server: string, settings: readonly unknown[]): boolean {
  return settings.some((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const { disabledMcpjsonServers, enabledMcpjsonServers, enableAllProjectMcpServers } =
      value as Record<string, unknown>;
    if (Array.isArray(disabledMcpjsonServers) && disabledMcpjsonServers.includes(server))
      return true;
    if (enableAllProjectMcpServers === false) return true;
    return (
      enableAllProjectMcpServers !== true &&
      Array.isArray(enabledMcpjsonServers) &&
      !enabledMcpjsonServers.includes(server)
    );
  });
}

/**
 * Whether the runtime can start an MCP server besides `brain`: another project
 * entry its settings leave on, or a plugin they enable, which may bring one.
 */
export function startsOtherServers(servers: object, settings: readonly unknown[]): boolean {
  return (
    Object.keys(servers).some((name) => name !== "brain" && !projectDisables(name, settings)) ||
    settings.some((value) => {
      const plugins = (value as { enabledPlugins?: unknown } | null | undefined)?.enabledPlugins;
      return (
        Boolean(plugins) &&
        typeof plugins === "object" &&
        Object.values(plugins as object).some((enabled) => enabled !== false)
      );
    })
  );
}

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** The version of `@schlessera/brain` the brain itself resolves, or undefined. */
function brainCoreVersion(): string | undefined {
  try {
    const manifest = readJson(Bun.resolveSync("@schlessera/brain/package.json", process.cwd())) as
      | { name?: unknown; version?: unknown }
      | undefined;
    return manifest?.name === "@schlessera/brain" && typeof manifest.version === "string"
      ? manifest.version
      : undefined;
  } catch {
    return undefined;
  }
}

const SQLITE_HEADER = "SQLite format 3\u0000";
const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Whether the brain at `root` has an index a read-only open can use: a SQLite
 * file, and for a WAL database (header bytes 18-19 are 2) both sidecars
 * present, since a read-only connection cannot create them.
 */
export function brainIndexReadable(root: string): boolean {
  const path = indexDbPath(root);
  if (!isFile(path)) return false;
  const header = Buffer.alloc(100);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    if (readSync(fd, header, 0, 100, 0) < 100) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (header.toString("latin1", 0, 16) !== SQLITE_HEADER) return false;
  const wal = header[18] === 2 || header[19] === 2;
  return !wal || (isFile(`${path}-wal`) && isFile(`${path}-shm`));
}

/** The tool names a module list's active modules serve, in registration order. */
export function activeModuleTools(list: unknown): string[] {
  const enabled = (list as { enabled?: unknown } | null)?.enabled;
  if (!Array.isArray(enabled)) return [];
  return enabled.flatMap((module: { state?: unknown; tools?: unknown } | null) =>
    module?.state !== "dormant" && Array.isArray(module?.tools) ? (module.tools as string[]) : [],
  );
}

const MODULE_INVENTORY = "@schlessera/brain/internal/module-tool-inventory";

/** Adds the active modules' tool definitions, built by the brain's own core. */
async function withModuleToolDefinitions(text: string): Promise<string> {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return text;
  }
  if (activeModuleTools(list).length === 0) return text;
  try {
    const entry = Bun.resolveSync(MODULE_INVENTORY, process.cwd());
    const core = (await import(entry)) as { moduleToolInventory(): Promise<unknown[]> };
    return JSON.stringify({ ...(list as object), definitions: await core.moduleToolInventory() });
  } catch (error) {
    console.error(`brain bridge: module tools have no static inventory: ${String(error)}`);
    return text;
  }
}

if (import.meta.main) {
  const expectedVersion = process.argv[2];
  const servers =
    (readJson(".mcp.json") as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers ??
    {};
  const settings = [readJson(".claude/settings.json"), readJson(".claude/settings.local.json")];
  if (
    !canonicalBrainEntry(servers.brain) ||
    projectDisables("brain", settings) ||
    !expectedVersion ||
    brainCoreVersion() !== expectedVersion ||
    !brainIndexReadable(process.cwd())
  )
    process.exit(NOT_CANONICAL);
  const otherServers = startsOtherServers(servers, settings);
  // The listing, and the module code this process loads for it, must see the
  // setting this session's brain runs under. Run the check once more with it.
  if (otherServers && process.argv[3] !== SEARCH_OFF) {
    const again = Bun.spawnSync(
      [
        "/usr/bin/env",
        "ENABLE_TOOL_SEARCH=false",
        process.execPath,
        import.meta.path,
        expectedVersion,
        SEARCH_OFF,
      ],
      { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
    );
    process.exit(again.exitCode ?? 1);
  }
  const child = Bun.spawnSync(
    [process.execPath, "node_modules/.bin/brain", "module", "list", "--json"],
    { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  let listed = child.stdout.toString();
  if (otherServers && child.exitCode === 0)
    try {
      listed = JSON.stringify({ ...JSON.parse(listed), otherServers });
    } catch {
      // The host refuses a listing it cannot parse.
    }
  await Bun.write(
    Bun.stdout,
    child.exitCode === 0 ? await withModuleToolDefinitions(listed) : listed,
  );
  process.exit(child.exitCode ?? 1);
}
