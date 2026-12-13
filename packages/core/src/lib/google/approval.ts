/** Google's own approval request, shown only on the controlling terminal. */
import { closeSync, openSync, writeSync } from "node:fs";
import { ReadStream, WriteStream } from "node:tty";
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import type {
  GoogleMcpClient,
  McpApproval,
  McpInput,
  McpReadHooks,
  McpReadOperation,
  McpThread,
} from "@schlessera/brain-common/internal/google-mcp";

export interface GoogleTerminal {
  choose(request: McpApproval, signal: AbortSignal): Promise<string | null>;
  answered(line: string): void;
}
// Mail may be quoted in Google's dialog: render controls inert, never terminal escapes.
export const inert = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
/** Preserve message lines, but never let untrusted controls drive the terminal. */
export function renderGoogleApproval(request: McpApproval): string {
  const message = (request.message ?? request.tool).split("\n").map(inert).join("\n");
  return (
    `${message}\n${inert(request.question ?? "Google approval")}\n` +
    request.choices.map((value, i) => `${i + 1}. ${inert(request.labels?.[i] ?? value)}\n`).join("")
  );
}
function openTerminal() {
  let inputFd: number | undefined, outputFd: number | undefined;
  try {
    inputFd = openSync("/dev/tty", "r");
    outputFd = openSync("/dev/tty", "w");
    return { input: new ReadStream(inputFd), output: new WriteStream(outputFd) };
  } catch {
    if (inputFd !== undefined) closeSync(inputFd);
    if (outputFd !== undefined) closeSync(outputFd);
    return null;
  }
}
/** Test dependencies replace the terminal streams and the five-minute prompt deadline. */
export function createGoogleTerminal(
  deps: {
    open?: () => { input: Readable; output: Writable } | null;
    timeoutMs?: number;
    write?: (line: string) => void;
  } = {},
): GoogleTerminal {
  let tail = Promise.resolve();
  async function choose(request: McpApproval, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return null;
    let streams: ReturnType<NonNullable<typeof deps.open>>;
    // A terminal that cannot be opened declines, like no terminal at all.
    try {
      streams = (deps.open ?? openTerminal)();
    } catch {
      return null;
    }
    if (!streams) return null;
    const { input, output } = streams;
    const rl = createInterface({ input, output, terminal: true });
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), deps.timeoutMs ?? 5 * 60_000);
    try {
      output.write(renderGoogleApproval(request));
      const answer = await rl.question("Choice (blank declines): ", {
        signal: AbortSignal.any([signal, timeout.signal]),
      });
      if (!/^[1-9]\d*$/.test(answer.trim())) return null;
      return request.choices[Number(answer.trim()) - 1] ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      rl.close();
      input.destroy();
      output.destroy();
    }
  }
  return {
    choose(request, signal) {
      const answer = tail.then(() => choose(request, signal));
      tail = answer.then(
        () => {},
        () => {},
      );
      return answer;
    },
    answered(line) {
      if (deps.write) {
        deps.write(inert(line));
        return;
      }
      let fd: number | undefined;
      try {
        fd = openSync("/dev/tty", "w");
        writeSync(fd, `${inert(line)}\n`);
      } catch {
        /* No controlling terminal: no disclosure on stdout or stderr. */
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}
export const googleTerminal = createGoogleTerminal();

/** What disconnect will do, shown before the owner confirms it (#5124). */
export interface GoogleDisconnectPlan {
  account: string | null;
  home: string;
  /** The Google files in the home it removes. */
  files: string[];
  /** Whether it asks Google to revoke the grant, and why not when it does not. */
  revoke: { will: true } | { will: false; why: string };
  /** The ledger stores it empties for the account (#5128): its writes' undo records. */
  stores: string[];
  unreachable: string[];
}

/** Asks the owner to confirm a disconnect: true or false, or null when nobody can be asked. */
export type GoogleDisconnectConfirm = (plan: GoogleDisconnectPlan) => Promise<boolean | null>;

/** The plan as the prompt shows it; untrusted controls are rendered inert. */
function renderGoogleDisconnectPlan(plan: GoogleDisconnectPlan): string {
  return [
    `Disconnect ${inert(plan.account ?? "the Google account")} from brain google?`,
    plan.revoke.will
      ? "This revokes brain-kit's access at Google,"
      : `Google is not asked to revoke the access (${inert(plan.revoke.why)}),`,
    `then deletes from ${inert(plan.home)}:`,
    ...(plan.files.length
      ? plan.files.map((file) => `  ${inert(file)}`)
      : ["  nothing: no Google file is there"]),
    ...(plan.stores.length
      ? [
          `and empties the account's undo records in the Google ledger: ${plan.stores.map(inert).join(", ")}.`,
        ]
      : []),
    `It cannot reach: ${plan.unreachable.map(inert).join(", ")}.`,
    "",
  ].join("\n");
}

/** Test dependencies replace the terminal streams and the prompt deadline. */
function createGoogleDisconnectConfirm(
  deps: { open?: () => { input: Readable; output: Writable } | null; timeoutMs?: number } = {},
): GoogleDisconnectConfirm {
  return async (plan) => {
    let streams: ReturnType<NonNullable<typeof deps.open>>;
    try {
      streams = (deps.open ?? openTerminal)();
    } catch {
      return null;
    }
    if (!streams) return null;
    const { input, output } = streams;
    const rl = createInterface({ input, output, terminal: true });
    const timeout = AbortSignal.timeout(deps.timeoutMs ?? 5 * 60_000);
    try {
      output.write(renderGoogleDisconnectPlan(plan));
      const answer = await rl.question("Type yes to disconnect: ", { signal: timeout });
      return answer.trim().toLowerCase() === "yes";
    } catch {
      return false;
    } finally {
      rl.close();
      input.destroy();
      output.destroy();
    }
  };
}
export const googleDisconnectConfirm = createGoogleDisconnectConfirm();

/**
 * A read's client that keeps the ids of the messages its own thread listing returned (#6038): a `gmail.thread.get` the
 * read asks for itself (no `owner`; a search's hit read is the search's). Google returns a listing only once it is
 * approved, so a declined or refused listing adds nothing.
 */
export function googleThreadListing(client: GoogleMcpClient, listed: Set<string>): GoogleMcpClient {
  return {
    start: (signal) => client.start(signal),
    write: (tool, input, signal, hooks) => client.write(tool, input, signal, hooks),
    async execute<O extends McpReadOperation>(
      operation: O,
      input: McpInput<O>,
      signal?: AbortSignal,
      hiddenLabels?: readonly string[],
      hooks?: McpReadHooks,
      owner?: McpReadOperation,
    ) {
      const answer = await client.execute(operation, input, signal, hiddenLabels, hooks, owner);
      if (answer.ok && operation === "gmail.thread.get" && owner === undefined)
        for (const message of (answer.value as McpThread).messages) listed.add(message.id);
      return answer;
    },
  };
}

/** `listed`: the ids the read's own thread listing returned ({@link googleThreadListing}), when the read keeps them. */
export function googleApproval(terminal: GoogleTerminal | null, listed?: ReadonlySet<string>) {
  return async (request: McpApproval, signal: AbortSignal): Promise<string | null> => {
    // A search's own hit read: the thread read Google applies the answer to, owned by the search (#6039).
    if (
      request.owner === "gmail.search" &&
      request.operation === "gmail.thread.get" &&
      request.tool === "get_thread" &&
      request.choices.includes("ALLOW_ONCE")
    ) {
      terminal?.answered("Google approval: gmail.search get_thread — answered Allow once.");
      return "ALLOW_ONCE";
    }
    // A thread page's message read of a message its read's own listing returned, which the owner approved (#6038).
    const messageId = request.arguments.messageId;
    if (
      request.owner === "gmail.thread.get" &&
      request.operation === "gmail.message.get" &&
      request.tool === "get_message" &&
      typeof messageId === "string" &&
      listed?.has(messageId) === true &&
      request.choices.includes("ALLOW_ONCE")
    ) {
      terminal?.answered("Google approval: gmail.thread.get get_message — answered Allow once.");
      return "ALLOW_ONCE";
    }
    return terminal?.choose(request, signal) ?? null;
  };
}
