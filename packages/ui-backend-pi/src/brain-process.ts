/**
 * The child processes one `BrainAccess` owns (#1398). Everything here goes
 * through core's supported contracts: a `brain` command per call, and one
 * reused `brain mcp` server for the context briefing, whose options no
 * command has. The brain's `brain.config.ts` therefore runs in a child under
 * the exec wrapper and the tool environment, never in this process.
 *
 * Every child belongs to this object. A call ends its child on abort or at
 * the deadline, and `close()` ends whatever is left.
 */

import { statSync } from "fs";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { WORKER_EGRESS_TRANSPORT_ENV } from "@schlessera/brain-host-runtime/worker";
import { execWrapperSpawnOptions } from "@schlessera/brain-ui-sdk/server";
import { killWrapped, wrapCommand, type ExecWrapperConfig } from "@schlessera/brain-ui-sdk/server";

import { ambientExecConfig, subprocessEnv } from "./config/env.js";

/** The longest one brain call may take, its child's start included. */
const CALL_TIMEOUT_MS = 60_000;
/** How long a child has to leave after each step of a stop. */
const STOP_GRACE_MS = 2_000;

/** The roots a strict turn's worker launch supplies: core maps its data tree to the frozen config. */
const WORKER_ROOT_ENV = ["BRAIN_WORKER_DATA_ROOT", "BRAIN_WORKER_CONFIG_ROOT"] as const;

type McpResult = Awaited<ReturnType<Client["callTool"]>>;

interface McpServerChild {
  client: Client;
  /** Identifies the index file the child has open. */
  index: string;
  /** The child is gone, by itself or stopped; the next call starts another. */
  closed: boolean;
  stop(): Promise<void>;
}

interface BrainProcess {
  /** One `brain` command's stdout; a nonzero exit throws the CLI's own message. */
  run(args: readonly string[], options?: { stdin?: string; signal?: AbortSignal }): Promise<string>;
  /** One tool call on the reused `brain mcp` server; a tool error throws its message. */
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<McpResult>;
  /** Stops every child this object started and refuses later calls. */
  close(): Promise<void>;
}

let cliEntry: string | undefined;
/**
 * The `brain` program of the core release this package loads, from the same
 * build of it: Bun picks source or compiled output as it does for every other
 * core import. The manifest's `bin` names only the build, which a source
 * checkout may lack or hold stale.
 */
const brainCliEntry = (): string =>
  (cliEntry ??= Bun.resolveSync("@schlessera/brain/cli", import.meta.dir));

/** The CLI's own message, without its notices about modules it could not load. */
function cliError(stderr: string, code: number): Error {
  const message = stderr
    .replace(/^(?:Warning: .*\n)+/, "")
    .replace(/^Invalid brain\.config:\n/, "")
    .trim();
  return new Error(message || `brain exited with code ${code}`);
}

/** The index file's identity: a replaced index is another file at the same path. */
function indexIdentity(dbPath: string): string {
  const stat = statSync(dbPath, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : "";
}

export function createBrainProcess(
  root: string,
  dbPath: string,
  exec: ExecWrapperConfig = ambientExecConfig(),
  /** Names a worker's launcher admitted for the operator; the worker itself never sees the setting. */
  admittedEnv: readonly string[] = [],
): BrainProcess {
  const closing = new AbortController();
  const children = new Set<Promise<unknown>>();
  let server: Promise<McpServerChild> | undefined;

  /** Aborts with the caller, with `close()`, or at the deadline. */
  const bounded = (signal?: AbortSignal): AbortSignal =>
    AbortSignal.any([
      ...(signal ? [signal] : []),
      closing.signal,
      AbortSignal.timeout(CALL_TIMEOUT_MS),
    ]);

  const spawn = (args: readonly string[], stderr: "pipe" | "ignore") => {
    const proc = Bun.spawn(
      wrapCommand([process.execPath, brainCliEntry(), ...args], exec.wrapper),
      {
        // Never the brain itself: Bun reads `.env` and `bunfig.toml` from here.
        cwd: "/",
        env: {
          ...subprocessEnv([...WORKER_EGRESS_TRANSPORT_ENV, ...WORKER_ROOT_ENV, ...admittedEnv]),
          BRAIN_ROOT: root,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr,
        ...execWrapperSpawnOptions(exec.wrapper),
      },
    );
    const exited = proc.exited.finally(() => children.delete(exited));
    children.add(exited);
    return proc;
  };
  type Child = ReturnType<typeof spawn>;

  const leaves = (proc: Child) =>
    Promise.race([proc.exited.then(() => true), Bun.sleep(STOP_GRACE_MS).then(() => false)]);
  const stop = async (proc: Child): Promise<void> => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    killWrapped(proc, exec);
    if (await leaves(proc)) return;
    killWrapped(proc, exec, "SIGKILL");
    await leaves(proc);
  };

  /** `work`, or the abort reason as soon as `signal` aborts and `onAbort` is done. */
  const until = async <T>(
    signal: AbortSignal,
    work: Promise<T>,
    onAbort: () => Promise<void> = async () => {},
  ): Promise<T> => {
    const aborted = Promise.withResolvers<never>();
    const abort = () => void onAbort().finally(() => aborted.reject(signal.reason));
    // The loser of the race settles later; its rejection has been answered.
    work.catch(() => {});
    aborted.promise.catch(() => {});
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      const value = await Promise.race([work, aborted.promise]);
      // An abort that already ended the child outranks the output it left.
      return signal.aborted ? await aborted.promise : value;
    } catch (error) {
      return signal.aborted ? await aborted.promise : Promise.reject(error);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };

  const startServer = async (): Promise<McpServerChild> => {
    const [{ Client }, { ReadBuffer, serializeMessage }] = await Promise.all([
      import("@modelcontextprotocol/sdk/client/index.js"),
      import("@modelcontextprotocol/sdk/shared/stdio.js"),
    ]);
    closing.signal.throwIfAborted();
    const index = indexIdentity(dbPath);
    const proc = spawn(["mcp"], "ignore");
    // An idle server never keeps its owner alive; it exits when its stdin ends.
    proc.unref();
    const transport: Transport = {
      async start() {
        void (async () => {
          const buffer = new ReadBuffer();
          for await (const chunk of proc.stdout) {
            buffer.append(Buffer.from(chunk));
            for (let message = buffer.readMessage(); message; message = buffer.readMessage())
              transport.onmessage?.(message);
          }
        })()
          // Output that is not the protocol ends the server; its calls fail by name.
          .catch(() => stop(proc))
          .finally(() => transport.onclose?.());
      },
      async send(message) {
        proc.stdin.write(serializeMessage(message));
        await proc.stdin.flush();
      },
      async close() {
        // `brain mcp` closes its index and exits when its client hangs up.
        await Promise.resolve(proc.stdin.end()).catch(() => {});
        if (!(await leaves(proc))) await stop(proc);
      },
    };
    const client = new Client({ name: "pi-brain-access", version: "1.0.0" });
    const child: McpServerChild = {
      client,
      index,
      closed: false,
      stop: () => {
        child.closed = true;
        return transport.close();
      },
    };
    client.onclose = () => {
      child.closed = true;
    };
    try {
      await until(bounded(), client.connect(transport));
    } catch (error) {
      await stop(proc);
      throw error;
    }
    return child;
  };

  const currentServer = async (): Promise<McpServerChild> => {
    const current = server;
    const child = await current?.catch(() => undefined);
    // A replaced index is read on the next call: a running server has the old file open.
    if (child && !child.closed && child.index === indexIdentity(dbPath)) return child;
    // Of several calls that find no usable server, the first one starts it.
    if (server === current) {
      void child?.stop();
      server = startServer();
    }
    return server!;
  };

  return {
    async run(args, { stdin = "", signal } = {}) {
      const ended = bounded(signal);
      ended.throwIfAborted();
      const proc = spawn(args, "pipe");
      const output = Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      proc.stdin.write(stdin);
      void Promise.resolve(proc.stdin.end()).catch(() => {});
      const [stdout, stderr, code] = await until(ended, output, () => stop(proc));
      if (code !== 0) throw cliError(stderr, code);
      return stdout;
    },

    async callTool(name, args, { signal } = {}) {
      const ended = bounded(signal);
      ended.throwIfAborted();
      const child = await until(ended, currentServer());
      let result: McpResult;
      try {
        result = await until(
          ended,
          child.client.callTool({ name, arguments: args }, undefined, {
            signal: ended,
            timeout: CALL_TIMEOUT_MS + STOP_GRACE_MS,
          }),
        );
      } catch (error) {
        // A server that missed the deadline is not reused.
        if (ended.reason instanceof DOMException && ended.reason.name === "TimeoutError")
          await child.stop();
        throw error;
      }
      if (result.isError) {
        const [first] = result.content as Array<{ text?: string }>;
        throw new Error((first?.text ?? `${name} failed`).replace(/^Error: /, ""));
      }
      return result;
    },

    async close() {
      if (!closing.signal.aborted) closing.abort(new Error("The brain connection is closed."));
      const child = await server?.catch(() => undefined);
      await child?.stop();
      await Promise.race([Promise.allSettled([...children]), Bun.sleep(2 * STOP_GRACE_MS)]);
    },
  };
}
