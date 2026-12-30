/** A real worker process, its inference relay and an upstream around one journaled turn (#4292). */
import { readFileSync } from "node:fs";
import type { ActivityTurnHold } from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import {
  type EgressRecord,
  startEgressProxy,
  startInferenceRelay,
} from "@schlessera/brain-host-runtime/internal";
import { registerFixtureSocket } from "../../../../scripts/test-network-guard";
import { scopeFixture } from "./scope-fixture.js";

type Worker = Parameters<NonNullable<StartTurnRequest["workerStarted"]>>[0];
/** Posts one request per line it reads and prints what it receives, with the time it did. */
const CLIENT = `
const [socket] = process.argv.slice(1);
const print = (value) => process.stdout.write(JSON.stringify({ at: Date.now(), ...value }) + "\\n");
print({ kind: "ready" });
for await (const line of console) {
  const id = line.trim();
  void (async () => {
    const response = await fetch("http://127.0.0.1/v1/messages", { unix: socket, method: "POST", body: id });
    let bytes = 0;
    for await (const chunk of response.body) {
      if (!bytes) print({ kind: "first", id, status: response.status });
      bytes += chunk.length;
    }
    print({ kind: "end", id, bytes });
  })().catch((error) => print({ kind: "error", id, error: String(error) }));
}`;

export type WorkerEvent = {
  at: number;
  kind: "ready" | "first" | "end" | "error";
  id?: string;
  status?: number;
  bytes?: number;
};
/** The process's state letter; undefined once it is gone. */
const state = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/status`, "utf8").match(/^State:\s+(\S)/m)?.[1];
  } catch {
    return undefined;
  }
};
const stopped = (pid: number) => state(pid) === "T";

export async function deferredHoldFixture(
  options: {
    scope?: Parameters<typeof scopeFixture>[0];
    respond?: (body: string) => Response | Promise<Response>;
    /** What the worker's stop control reports; by default a confirmed stop. */
    freeze?: (stop: () => boolean) => boolean | void;
  } = {},
) {
  const controller = new AbortController();
  const f = scopeFixture(options.scope ?? {}, undefined, undefined, undefined, () =>
    controller.abort(),
  );
  const holds: ActivityTurnHold[] = [],
    events: WorkerEvent[] = [],
    sent: { body: string; at: number; workerStopped: boolean }[] = [],
    /** The terminal egress record of every request. */
    records: EgressRecord[] = [];
  const listeners = new Set<() => void>();
  const changed = () => [...listeners].forEach((listener) => listener());
  /** Settles on the condition; the test's own timeout is the only watchdog. */
  const until = (condition: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (!condition()) return;
        listeners.delete(check);
        resolve();
      };
      listeners.add(check);
      check();
    });
  let pid = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = await request.text();
      sent.push({ body, at: Date.now(), workerStopped: pid > 0 && stopped(pid) });
      changed();
      return (await options.respond?.(body)) ?? new Response(`Penelope answers ${body}`);
    },
  });
  const proxy = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    outwardHosts: [],
    maxBytes: 200_000_000,
    signal: controller.signal,
    observe: (record) => void records.push(record),
  });
  let refusing = false,
    losing = false;
  const credentials: number[] = [];
  // As the turn's own proxy carries it: the hold is not part of the public egress type.
  const egress = {
    ...proxy,
    resultHold: f.journal.resultHold("voyage"),
    inference(...input: Parameters<typeof proxy.inference>) {
      const operation = proxy.inference(...input);
      if (!refusing) return operation;
      return {
        ...operation,
        async admit() {
          operation.finish("denied", "call_not_admitted");
          return false;
        },
      };
    },
  };
  const relay = startInferenceRelay({
    upstream: upstream.url.origin,
    routes: ["/v1/messages"],
    async credentials() {
      credentials.push(Date.now());
      if (losing) throw new Error("no credential");
      return {};
    },
    egress,
  });
  const revokeSocket = registerFixtureSocket(relay.socketPath);
  const child = Bun.spawn([process.execPath, "-e", CLIENT, relay.socketPath], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  pid = child.pid;
  void (async () => {
    let text = "";
    for await (const chunk of child.stdout) {
      text += new TextDecoder().decode(chunk);
      const lines = text.split("\n");
      text = lines.pop()!;
      for (const line of lines) if (line) events.push(JSON.parse(line) as WorkerEvent);
      changed();
    }
  })();
  let checkpointGate: Promise<void> | undefined,
    openCheckpoints = () => {};
  const checkpoint = f.native.manager.checkpoint.bind(f.native.manager);
  let checkpoints = 0;
  f.native.manager.checkpoint = async (...input) => {
    checkpoints++;
    changed();
    await checkpointGate;
    return checkpoint(...input);
  };
  const stop = (): boolean => {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    process.kill(child.pid, "SIGSTOP");
    for (;;) {
      const now = state(child.pid);
      if (now === "T") return true;
      if (now === undefined || now === "Z") return false;
      Bun.sleepSync(1);
    }
  };
  const control: Worker = {
    exited: child.exited,
    freeze: () => (options.freeze ? options.freeze(stop) : stop()),
    resume() {
      process.kill(child.pid, "SIGCONT");
      return true;
    },
    kill: () => child.kill("SIGKILL"),
  } as unknown as Worker;
  await until(() => events.some((event) => event.kind === "ready"));
  await f.begin();
  f.journal.evidence(
    "voyage",
    (hold) => holds.push(hold),
    () => proxy.inferenceInFlight(),
  );
  f.scope.workerStarted("voyage", control);
  /** The worker sends one request. */
  const send = (id: string) => {
    child.stdin.write(`${id}\n`);
    void child.stdin.flush();
  };
  const received = (id: string, kind: WorkerEvent["kind"] = "end") =>
    events.find((event) => event.id === id && event.kind === kind);
  return {
    ...f,
    relay,
    proxy,
    holds,
    events,
    sent,
    records,
    /** When the relay resolved each request's credential. */
    credentials,
    until,
    send,
    received,
    get checkpoints() {
      return checkpoints;
    },
    get turnStopped() {
      return f.stopped;
    },
    workerStopped: () => stopped(child.pid),
    alive: () => child.exitCode === null && child.signalCode === null,
    exited: child.exited,
    /** Observations wait at their checkpoint until the returned call. */
    holdCheckpoints() {
      const gate = Promise.withResolvers<void>();
      checkpointGate = gate.promise;
      openCheckpoints = () => {
        checkpointGate = undefined;
        gate.resolve();
      };
      return openCheckpoints;
    },
    /** The upstream goes away with every request it holds. */
    loseUpstream: () => upstream.stop(true),
    loseCredentials() {
      losing = true;
    },
    refuseAdmission() {
      refusing = true;
    },
    /** A turn with one answered request, as every turn that has a tool call is. */
    async converse() {
      send("opening");
      await until(() => received("opening") !== undefined && !proxy.inferenceInFlight());
    },
    /** One tool call and its result. */
    tool(id: string, name = "Bash") {
      f.journal.toolStarted("voyage", id, name, true);
      return f.journal.toolEnded("voyage", id);
    },
    /** A request of the host's own process, for what a stopped worker cannot ask. */
    ask: (body: string, method = "POST", signal?: AbortSignal) =>
      fetch("http://127.0.0.1/v1/messages", {
        unix: relay.socketPath,
        method,
        ...(method === "POST" ? { body } : {}),
        ...(signal ? { signal } : {}),
      }),
    async close() {
      // A failed assertion may leave the gate shut; the journal could not close behind it.
      openCheckpoints();
      if (child.exitCode === null && child.signalCode === null) {
        process.kill(child.pid, "SIGCONT");
        child.kill("SIGKILL");
      }
      await child.exited;
      revokeSocket();
      relay.stop();
      proxy.stop();
      await upstream.stop(true);
      await f.close();
    },
  };
}
