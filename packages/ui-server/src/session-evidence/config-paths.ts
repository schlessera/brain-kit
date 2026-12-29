import { posix } from "node:path";
import type { JsonMachineOptions } from "./json-machine.js";
import type { SettingsPlaces } from "./settings-places.js";

/** How a tool's result can hold a file's content, whatever server offers it. */
const FILE_USES: readonly (readonly [RegExp, "content" | "search" | "edit"])[] = [
  // Both runtimes' readers, the brain's, and any other server's `read` and `read_*`.
  [
    /^(?:read(?:_.*)?|cat|brain[ _]read(?:_.*)?|reference_read|notebookread|lsp|readmcpresource(?:tool)?)$/,
    "content",
  ],
  // The lines it returns come from any file below the path it names.
  [/^grep$/, "search"],
  // The answer can quote the file around the change.
  [/^(?:edit|multiedit|write|notebookedit|edit_file|write_file)$/, "edit"],
];
/** One of the runtimes' own tools, whose arguments are known, and not another server's. */
const isOwnTool = (tool: string): boolean => !/^mcp__/i.test(tool);
/** Takes a command and no path, so there is none a cut could hide. */
const isShell = (tool: string): boolean => /^bash$/i.test(tool);

type FileUse = "content" | "search" | "edit" | "other";
export function fileUse(tool: string): FileUse {
  const name = tool.replace(/^mcp__.+__/i, "").toLowerCase();
  return FILE_USES.find(([names]) => names.test(name))?.[1] ?? "other";
}

/** The longest tool name the rules read; a longer one is an unknown tool. */
export const TOOL_NAME = 256;

/** The arguments that name a file, alone or in a list, under any of these tools. */
const PATH_KEY = /^(?:file_path|filePath|notebook_path|path|paths|uri)(?:\[\])?$/;
/** Path items one call may name before its result cannot be checked. */
const PATH_ITEMS = 64;
const CONFIG_NAME =
  /^(?:\.env(?:\..*)?|.*\.key|.*\.pem|auth\.json|\.?credentials.*|\.claude\.json.*|\.mcp\.json|brain\.config\..*)$/is;
const CONFIG_DIRECTORY = /^\.(?:claude|pi)$/i;

const partsOf = (path: string) =>
  path.split("/").filter((part) => part !== "" && part !== "." && part !== "..");

/** A path as the rules compare it: separators, spelling of accents and case do not tell files apart. */
const comparable = (path: string): string =>
  path.trim().replaceAll("\\", "/").normalize("NFC").toLowerCase();

/** The path a `file:` address stands for; anything else as it is. */
function filePath(written: string): string {
  const address = /^file:(?:\/\/[^/]*)?(\/.*)$/is.exec(written)?.[1];
  if (address === undefined) return written;
  try {
    return decodeURIComponent(address);
  } catch {
    return address;
  }
}

const isWithin = (path: string, directory: string): boolean =>
  path === directory || path.startsWith(directory.endsWith("/") ? directory : `${directory}/`);

/** Whether a path that climbs out of an unknown folder could come down inside this directory. */
function couldEnter(parts: readonly string[], directory: string): boolean {
  const target = partsOf(directory);
  return parts.some(
    (_, index) =>
      index < target.length &&
      target.slice(-1 - index).every((part, offset) => part === parts[offset]),
  );
}

/** Whether a path leads to one of the places settings are kept, whatever its name. */
function isSettingsPlace(
  written: string,
  parts: readonly string[],
  { files = [], directories = [], root = "/", homes = [] }: SettingsPlaces,
): boolean {
  if (parts.length === 0) return false;
  const known = (path: string) => posix.normalize(comparable(path));
  // A relative path is not resolved for a file: any that could end at one counts.
  if (files.some((file) => known(file).endsWith(`/${parts.join("/")}`))) return true;
  const starts = /^~(?:\/|$)/.test(written)
    ? homes.map((home) => `${comparable(home)}/${written.slice(1)}`)
    : [written.startsWith("/") ? written : `${comparable(root)}/${written}`];
  const paths = starts.map((path) => posix.normalize(path));
  if (
    [...files, ...directories].some((place) => paths.some((path) => isWithin(path, known(place))))
  )
    return true;
  // The brain a worker sees can be a copy elsewhere, so how far a climb reaches is not known.
  return (
    posix.normalize(written).startsWith("../") &&
    directories.some((place) => couldEnter(parts, known(place)))
  );
}

/** Whether a path names a credential, runtime or settings file (exclusion rule 2). */
function isConfigPath(stored: string, settings: SettingsPlaces): boolean {
  // Pi takes a leading `@` for the mark of a mentioned file.
  const written = comparable(filePath(stored.trim().replace(/^@/, ""))),
    parts = partsOf(posix.normalize(written));
  return (
    CONFIG_NAME.test((parts.at(-1) ?? "").trim()) ||
    partsOf(written).some((part) => CONFIG_DIRECTORY.test(part)) ||
    isSettingsPlace(written, parts, settings)
  );
}

/** In the order of caution, which the call lookup stores as well (`CALL_CLASS`). */
const VERDICTS = ["safe", "config-path", "unverifiable-call"] as const;
export type CallVerdict = (typeof VERDICTS)[number];
export const moreCareful = (a: CallVerdict, b: CallVerdict): CallVerdict =>
  VERDICTS[Math.max(VERDICTS.indexOf(a), VERDICTS.indexOf(b))]!;

/**
 * Decides, from a call's own arguments, whether its result may be exported.
 * Any call that names a credential or settings file withholds it, and one that
 * was cut off or not stored may have named one. A tool that returns file
 * content must also show which file that is; one that does not is not guessed at.
 */
export class PathVerdict {
  private paths = 0;
  private config = false;
  private unknown = false;
  private outputMode: string | null | undefined;
  private readonly use: FileUse;

  constructor(
    private readonly tool: string,
    private readonly settings: SettingsPlaces,
  ) {
    this.use = fileUse(tool);
  }

  /** At any depth: a multi-read names its paths inside a list of requests. */
  readonly onString: NonNullable<JsonMachineOptions["onString"]> = (key, _depth, value) => {
    if (key === "output_mode") this.outputMode = value;
    if (!PATH_KEY.test(key)) return;
    if (value === null || ++this.paths > PATH_ITEMS) this.unknown = true;
    else if (isConfigPath(value, this.settings)) this.config = true;
  };

  /** `whole`: the arguments were seen to their end. */
  result(whole: boolean): CallVerdict {
    if (this.config) return "config-path";
    return this.unknown || !this.shown(whole) ? "unverifiable-call" : "safe";
  }

  private shown(whole: boolean): boolean {
    switch (this.use) {
      case "content":
        return whole && this.paths > 0;
      case "edit":
        // A runtime's own edit names one file, so what was cut off after it cannot name another.
        return this.paths > 0 && (whole || isOwnTool(this.tool));
      case "search":
        // Claude's own search lists only file names unless it is asked for more. Pi's never does.
        return (
          whole && this.tool === "Grep" && this.outputMode !== null && this.outputMode !== "content"
        );
      case "other":
        return whole || isShell(this.tool);
    }
  }
}
