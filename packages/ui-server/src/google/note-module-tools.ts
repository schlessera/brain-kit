/**
 * The brain's module tools as its own registry lists them, for the Google
 * note rule (#5612 item 34). `brain module list --json` names each enabled
 * module's MCP tools by their canonical names (`tools`, `moduleList`,
 * `packages/core/src/cli/commands/module.ts`), the names `brain mcp` registers
 * (`registerModuleTools`, `packages/core/src/lib/module-mcp-tools.ts`). The
 * rule recognises a module tool by that record under whatever prefix a
 * runtime gives it (`listedModuleTool`, `./note-rule.ts`).
 *
 * The registry only adds to what the rule recognises: the
 * `mcp__brain__<module>_<tool>` name Claude gives a module tool
 * (`moduleToolShape`) is always one, whatever a read lists (#5612). A runtime
 * keeps offering the tools its MCP server started with, so a module removed
 * from the brain's configuration since is still callable under that name
 * while a fresh listing no longer names it.
 *
 * When it is read: only for a call the rule must check (in a chat with a
 * Google content result or unknown coverage) by a tool neither that shape nor
 * a read has named whose name could carry a module tool's canonical name
 * (`mayNameModuleTool`), and at most once per turn. Every name a read ever
 * listed is kept for the host's life, a dormant module's included.
 *
 * Where it gives no answer for a turn (no read has run since the turn began,
 * or this turn's read failed, timed out or listed a module without its
 * `tools`), the rule recognises the names earlier reads listed and the name
 * shape. A read that runs past its bound is ended, not only abandoned: its
 * process is stopped and its hold on the brain released (#5612).
 */
import type { BrainClient } from "../brain/client.js";
import { listedModuleTool, mayNameModuleTool, moduleToolShape } from "./note-rule.js";

/** How long a turn waits for one registry read; past it, the read is ended and the turn goes on without its answer. */
const GOOGLE_NOTE_MODULE_READ_MS = 5_000;

export interface GoogleNoteModuleTools {
  /** A mark for a turn the guard sees for the first time: a read begun after it answers for that turn. */
  mark(): number;
  /** Whether `toolName` is a module tool, with no read: the name shape Claude gives one, or a name a read listed. */
  recognises(toolName: string): boolean;
  /** Whether a read could change that answer for a turn first seen at `mark`: the tool is not yet one, its name could carry one, and no read was tried for the turn. */
  unsettled(toolName: string, mark: number): boolean;
  /** Settles the registry's answer for a turn first seen at `mark`: one read, shared with any read begun after the mark. Never rejects. */
  settle(mark: number): Promise<void>;
}

/** Why a read gave no answer, in the rule's own words. */
class UnreadListing extends Error {}

/** The module tools one read lists, or null when it lists them incompletely. */
function toolsOf(listing: unknown): string[] | null {
  const enabled = (listing as { enabled?: unknown } | null)?.enabled;
  if (!Array.isArray(enabled)) return null;
  const names: string[] = [];
  for (const module of enabled) {
    const tools = (module as { tools?: unknown } | null)?.tools;
    // A module listed without its tools (a brain CLI before `tools`) leaves its tools unknown.
    if (!Array.isArray(tools) || !tools.every((name) => typeof name === "string")) return null;
    names.push(...(tools as string[]));
  }
  return names;
}

export function createGoogleNoteModuleTools(options: {
  /** The brain's module listing (`brain module list --json`); its signal aborts when the wait is over, and ends the listing's run. */
  list(signal: AbortSignal): Promise<unknown>;
  /** Where a failed read is reported, once until a read succeeds again; a failing report changes nothing. */
  report?: (message: string) => void;
  readMs?: number;
}): GoogleNoteModuleTools {
  const readMs = options.readMs ?? GOOGLE_NOTE_MODULE_READ_MS;
  const listed = new Set<string>();
  /** Reads begun, in order; a read's number is its place. */
  let begun = 0;
  /** The number of the last read that answered, and of the last that ended either way. */
  let answered = 0;
  let ended = 0;
  let latest: { number: number; done: Promise<void> } | null = null;
  let reported = false;
  const report = (message: string) => {
    if (reported) return;
    reported = true;
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };

  function read(): { number: number; done: Promise<void> } {
    const number = ++begun;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), readMs);
    });
    const done = (async () => {
      try {
        const listing = await Promise.race([options.list(controller.signal), late]);
        if (listing === "late") throw new UnreadListing("no answer in time");
        const tools = toolsOf(listing);
        if (!tools) throw new UnreadListing("a module listed without its tools");
        for (const name of tools) listed.add(name);
        answered = Math.max(answered, number);
        reported = false;
      } catch (error) {
        // The listing's own error text may name paths: only its kind is logged, as the rule's other reports do.
        const why =
          error instanceof UnreadListing
            ? error.message
            : error instanceof Error
              ? error.name
              : typeof error;
        report(
          `The Google note rule could not read the brain's module tools (${why}); until a read succeeds, it recognises only the names earlier reads listed and a module tool's name on the brain's MCP server.`,
        );
      } finally {
        clearTimeout(timer);
        controller.abort();
        ended = Math.max(ended, number);
      }
    })();
    return { number, done };
  }

  // A listing only adds names (#5612): one that omits a tool of the shape never makes it an ordinary tool.
  const recognises = (toolName: string) =>
    moduleToolShape(toolName) || listedModuleTool(toolName, listed);

  return {
    mark: () => begun,
    recognises,
    // A read numbered past a turn's mark began after the guard first saw the turn.
    unsettled: (toolName, mark) =>
      !recognises(toolName) && answered <= mark && ended <= mark && mayNameModuleTool(toolName),
    async settle(mark) {
      if (answered > mark || ended > mark) return;
      if (!latest || latest.number <= mark) latest = read();
      await latest.done;
    },
  };
}

/**
 * The note rule's registry of module tools for a host's brain: its own module
 * listing (`BrainClient.modules`, `brain module list --json`). The read's
 * signal ends the CLI run too, not only its admission, so a read past its
 * bound stops its process and releases its hold on the writer gate (#5612).
 * Undefined for a brain client that cannot list modules, where a module tool
 * is recognised by the name Claude gives it.
 */
export function googleNoteModuleToolsOf(
  brain: Pick<BrainClient, "modules">,
  report?: (message: string) => void,
  readMs?: number,
): GoogleNoteModuleTools | undefined {
  const modules = brain.modules?.bind(brain);
  if (!modules) return undefined;
  return createGoogleNoteModuleTools({
    list: (signal) => modules({ signal, runSignal: signal }),
    report,
    ...(readMs === undefined ? {} : { readMs }),
  });
}
