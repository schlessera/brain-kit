import type { JsonMachineOptions } from "./json-machine.js";

/** Tools whose result is a file's content: both runtimes' readers, and the brain's under any MCP prefix. */
const READ_TOOL = /^(?:read|cat|brain read|(?:mcp__.+__)?brain_read(?:_many)?)$/i;
export const isReadTool = (name: string): boolean => READ_TOOL.test(name);

/** Path items one call may name before its result cannot be checked. */
const PATH_ITEMS = 64;
const CONFIG_NAME =
  /^(?:\.env(?:\..*)?|.*\.key|.*\.pem|auth\.json|credentials.*|brain\.config\..*)$/i;
const CONFIG_DIRECTORY = /^\.(?:claude|pi)$/i;

/** Whether a path names a credential, runtime or settings file (exclusion rule 2). */
function isConfigPath(path: string, settingsFiles: readonly string[] = []): boolean {
  const parts = path.split(/[\\/]+/).filter((part) => part !== "" && part !== ".");
  return (
    CONFIG_NAME.test((parts.at(-1) ?? "").trim()) ||
    parts.some((part) => CONFIG_DIRECTORY.test(part)) ||
    settingsFiles.some((file) => file === path)
  );
}

/** In the order of caution, which the call lookup stores as well (`CALL_CLASS`). */
const VERDICTS = ["safe", "config-path", "unverifiable-call"] as const;
export type CallVerdict = (typeof VERDICTS)[number];
export const moreCareful = (a: CallVerdict, b: CallVerdict): CallVerdict =>
  VERDICTS[Math.max(VERDICTS.indexOf(a), VERDICTS.indexOf(b))]!;

/**
 * Decides, from a read-type call's own arguments, whether its result may be
 * exported. A call that names no path this can read is not guessed at.
 */
export class PathVerdict {
  private paths = 0;
  private config = false;
  private unknown = false;

  constructor(private readonly settingsFiles: readonly string[]) {}

  /** At any depth: a multi-read names its paths inside a list of requests. */
  readonly onString: NonNullable<JsonMachineOptions["onString"]> = (key, _depth, value) => {
    if (key !== "file_path" && key !== "path" && key !== "paths[]") return;
    if (value === null || ++this.paths > PATH_ITEMS) this.unknown = true;
    else if (isConfigPath(value, this.settingsFiles)) this.config = true;
  };

  /** `whole`: the arguments were seen to their end. */
  result(whole: boolean): CallVerdict {
    if (this.config) return "config-path";
    return this.unknown || !whole || this.paths === 0 ? "unverifiable-call" : "safe";
  }
}
