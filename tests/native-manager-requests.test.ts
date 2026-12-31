/**
 * The efficiency proof's record of the native manager's requests (#4048): a call
 * whose client gives up while it queues leaves an entry too. The manager, its
 * lock, its trace, the socket server and the client are the real ones; only
 * privileged kernel operations are doubled.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as inspection from "../packages/host-runtime/src/server/native-identity-inspector";
import { createNativeBrainManager } from "../packages/host-runtime/src/server/native-brain-manager";
import { createNativeBrainManagerClient } from "../packages/host-runtime/src/server/native-brain-manager-client";
import { NativeBrainManagerError } from "../packages/host-runtime/src/server/native-brain-manager-protocol";
import {
  recordManagerRequests,
  serveRecordedManager,
  type ManagerRequest,
} from "../scripts/native-proof/manager-requests";
import { until } from "./helpers/until";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A native store on an ordinary directory. While `hold()` is in force, `ready` keeps the manager's lock. */
function store() {
  const root = fs.mkdtempSync(join(tmpdir(), "odysseus-manager-requests-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = {
    storePath: root,
    devicePath: join(root, "device"),
    socketPath: join(root, "manager.sock"),
    fsid: "40480000-0000-4000-8000-000000000001",
    brainUuid: "a".repeat(32),
    capacityBytes: 1024 ** 3,
    recoveryReserveBytes: 4096,
    appGid: 1000,
  };
  fs.mkdirSync(join(root, ".brain-native/state"), { recursive: true, mode: 0o700 });
  fs.chmodSync(join(root, ".brain-native"), 0o710);
  const seen = { inspecting: 0, inspectorsClosed: 0 };
  let gate: Promise<void> | undefined;
  const { lstatSync, statSync, fstatSync, readFileSync, readdirSync } = fs;
  const owned = <T extends { uid: number | bigint }>(entry: T) => Object.assign(entry, { uid: 0 });
  const doubles = [
    spyOn(process, "geteuid").mockReturnValue(0),
    spyOn(fs, "chownSync").mockImplementation(() => {}),
    spyOn(fs, "lstatSync").mockImplementation(((path: string, options?: never) => {
      const entry = owned(lstatSync(path, options) as fs.Stats);
      if (!path.startsWith(root)) entry.mode &= ~0o022;
      return entry;
    }) as typeof fs.lstatSync),
    spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) =>
      owned(fstatSync(...args) as fs.Stats)) as typeof fs.fstatSync),
    spyOn(fs, "statSync").mockImplementation(((path: string, options?: never) => {
      if (path === config.devicePath) return { isBlockDevice: () => true, rdev: 256n };
      if (["/usr/bin/btrfs", "/usr/bin/python3", "/usr/bin/fallocate"].includes(path))
        return { isFile: () => true, uid: 0, mode: 0o755 };
      return statSync(path, options);
    }) as typeof fs.statSync),
    spyOn(fs, "readFileSync").mockImplementation(((path: string | number, options?: never) => {
      if (path === "/proc/self/mountinfo")
        return `41 25 0:38 / ${root} rw - btrfs ${config.devicePath} rw\n`;
      if (path === "/sys/dev/block/1:0/size") return String(config.capacityBytes / 512);
      if (path === `/sys/fs/btrfs/${config.fsid}/devices/device/dev`) return "1:0";
      return readFileSync(path, options);
    }) as typeof fs.readFileSync),
    spyOn(fs, "readdirSync").mockImplementation(((path: string, options?: never) =>
      path === `/sys/fs/btrfs/${config.fsid}/devices`
        ? ["device"]
        : readdirSync(path, options)) as typeof fs.readdirSync),
    spyOn(fs, "statfsSync").mockReturnValue({
      type: 0x9123683e,
      bavail: 1000,
      bsize: 4096,
    } as fs.StatsFs),
    spyOn(inspection, "createNativeIdentityInspector").mockImplementation(() => ({
      launches: 0,
      async close() {
        seen.inspectorsClosed++;
      },
      async run(_program, _path, signal) {
        if (gate) {
          seen.inspecting++;
          const stopped = Promise.withResolvers<never>();
          signal?.addEventListener("abort", () => stopped.reject(signal.reason), { once: true });
          try {
            await Promise.race([gate, stopped.promise]);
          } catch {
            throw new NativeBrainManagerError("unknown", "The inspection was interrupted.");
          } finally {
            seen.inspecting--;
          }
        }
        return {
          code: 0,
          errors: "",
          text: JSON.stringify({
            fsid: config.fsid,
            devices: 1,
            uuid: config.brainUuid,
            parentUuid: "0".repeat(32),
            receivedUuid: "0".repeat(32),
            rootId: "256",
            transaction: "1",
            readOnly: false,
          }),
        };
      },
    })),
    spyOn(Bun, "spawn").mockImplementation(((argv: string[]) => {
      if (argv[0] === "/usr/bin/fallocate")
        fs.writeFileSync(argv[3]!, new Uint8Array(Number(argv[2])));
      const quota = argv[1] === "qgroup";
      return {
        stdout: new Response("").body!,
        stderr: new Response(quota ? "quota not enabled" : "").body!,
        exited: Promise.resolve(quota ? 1 : 0),
        kill() {},
      };
    }) as unknown as typeof Bun.spawn),
  ];
  cleanups.push(() => {
    for (const double of doubles.reverse()) double.mockRestore();
  });
  return {
    config,
    seen,
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      const free = () => {
        gate = undefined;
        resolve();
      };
      cleanups.push(free);
      return free;
    },
  };
}
type Served = Awaited<ReturnType<typeof serveRecordedManager>>;
async function serve(config: ReturnType<typeof store>["config"]) {
  const served = await serveRecordedManager(config);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= served.close());
  cleanups.push(close);
  return { ...served, close };
}
const client = (socketPath: string, timeoutMs?: number) =>
  createNativeBrainManagerClient({ socketPath, timeoutMs });
const caught = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error as NativeBrainManagerError,
  );
const shape = (entry: ManagerRequest) => [entry.operation, entry.lock, entry.outcome, entry.code];
const waits = (served: Pick<Served, "spans">) =>
  served.spans.filter((span) => span.phase === "lock_wait").map((span) => span.request);

test("a call that times out in the queue is recorded as never having the lock", async () => {
  const { config, seen, hold } = store(),
    served = await serve(config),
    free = hold();
  const holding = client(config.socketPath).ready();
  await until(() => seen.inspecting === 1, "ready holding the lock");
  const lost = await caught(client(config.socketPath, 50).listRecovery(null));
  expect(lost?.code, "CLIENT_DOES_NOT_KNOW_THE_OUTCOME").toBe("unknown");
  await until(
    () => served.requests[1]?.abortedAt != null,
    "MANAGER_REQUEST_QUEUED_CALL_SEEN: the manager's record of the call that left",
  );
  expect(served.requests.map(shape), "MANAGER_REQUEST_STILL_QUEUED").toEqual([
    ["ready", "acquired", "unknown", null],
    ["listRecovery", "unknown", "unknown", null],
  ]);
  const later = client(config.socketPath).listRecovery(null);
  await until(() => served.requests.length === 3, "the call behind it");
  free();
  await Promise.all([holding, later]);

  expect(served.requests.map(shape), "MANAGER_REQUEST_QUEUED_ABORT_RECORDED").toEqual([
    ["ready", "acquired", "answered", null],
    ["listRecovery", "never", "failed", "aborted"],
    ["listRecovery", "acquired", "answered", null],
  ]);
  const [first, second, third] = served.requests as [
    ManagerRequest,
    ManagerRequest,
    ManagerRequest,
  ];
  // It left the queue only when its turn came, long after its client had gone.
  expect(second.arrivedAt, "MANAGER_REQUEST_ARRIVAL").toBeLessThanOrEqual(second.abortedAt!);
  expect(second.abortedAt!, "MANAGER_REQUEST_ABORT_BEFORE_END").toBeLessThanOrEqual(
    second.endedAt!,
  );
  const held = served.spans.find(
    (span) => span.request === first.request && span.phase === "held",
  )!;
  expect(second.endedAt!, "MANAGER_REQUEST_QUEUED_UNTIL_ITS_TURN").toBeGreaterThanOrEqual(
    held.endedAt,
  );
  // The manager's own trace has no sign of it: that is why the record exists.
  expect(waits(served), "MANAGER_SPANS_ONLY_FOR_THE_LOCK").toEqual([
    first.request!,
    third.request!,
  ]);
  expect(second.request, "MANAGER_REQUEST_WITHOUT_SPANS").toBeNull();
});

test("a call aborted while it holds the lock is not mistaken for one that never had it", async () => {
  const { config, seen, hold } = store(),
    served = await serve(config),
    stop = new AbortController();
  hold();
  const holding = caught(client(config.socketPath).ready(stop.signal));
  await until(() => seen.inspecting === 1, "ready holding the lock");
  stop.abort();
  expect((await holding)?.code).toBe("unknown");
  await until(() => served.requests[0]?.endedAt != null, "the manager ending it");
  expect(shape(served.requests[0]!), "MANAGER_REQUEST_ABORTED_HOLDER").toEqual([
    "ready",
    "acquired",
    "failed",
    "unknown",
  ]);
  expect(served.requests[0]!.abortedAt, "MANAGER_REQUEST_HOLDER_ABORT_SEEN").not.toBeNull();
  expect(waits(served)).toEqual([served.requests[0]!.request!]);
});

test("a refusal under the lock and a call the closing manager drops keep their codes", async () => {
  const { config, seen, hold } = store(),
    served = await serve(config);
  const refused = await caught(client(config.socketPath).poolStatus());
  expect(refused?.code).toBe("unsupported");
  expect(shape(served.requests[0]!), "MANAGER_REQUEST_REFUSED").toEqual([
    "poolStatus",
    "acquired",
    "failed",
    "unsupported",
  ]);
  hold();
  const calls = [caught(client(config.socketPath).ready())];
  await until(() => seen.inspecting === 1, "ready holding the lock");
  calls.push(caught(client(config.socketPath).listRecovery(null)));
  await until(() => served.requests.length === 3, "the queued call");
  await served.close();
  // Read before the clients settle: the proof writes its file as soon as `close` returns.
  const ended = served.requests.map((entry) => entry.endedAt !== null);
  expect(ended, "MANAGER_REQUESTS_END_BEFORE_THE_FILE_IS_WRITTEN").toEqual([true, true, true]);
  expect(seen.inspectorsClosed, "MANAGER_CLOSED_WITH_ITS_SOCKET").toBe(1);
  await Promise.all(calls);
  expect(served.requests.slice(1).map((entry) => entry.lock)).toEqual(["acquired", "never"]);
  expect(served.requests.map((entry) => entry.outcome)).toEqual(["failed", "failed", "failed"]);
  // What a later run would read: names, codes, numbers and times, nothing a caller sent.
  expect(Object.keys(served.requests[2]!).sort(), "MANAGER_REQUEST_FIELDS").toEqual([
    "abortedAt",
    "arrivedAt",
    "code",
    "endedAt",
    "lock",
    "operation",
    "outcome",
    "request",
  ]);
});

test("concurrent calls keep their own entries, and the recorded manager answers and refuses like a bare one", async () => {
  const { config, seen, hold } = store(),
    log = recordManagerRequests(),
    manager = await createNativeBrainManager(config, { trace: log.trace });
  cleanups.push(() => manager.close());
  const { run } = log.record(manager),
    free = hold(),
    holding = run({ operation: "ready" });
  await until(() => seen.inspecting === 1, "ready holding the lock");
  const stops = Array.from({ length: 8 }, () => new AbortController());
  const id = "40480000-0000-4000-8000-00000000000a";
  stops[6]!.abort(new Error("Penelope left before the call arrived."));
  const calls = stops.map((stop, index) =>
    caught(
      run(
        index % 2 ? { operation: "listRecovery", after: null } : { operation: "checkpoint", id },
        stop.signal,
      ),
    ),
  );
  for (const index of [0, 2, 4]) stops[index]!.abort();
  free();
  const outcomes = await Promise.all(calls);
  expect((await holding).ok).toBe(true);
  // The caller gets the abort reason itself, not a copy: the record changes no refusal.
  for (const index of [0, 2, 4, 6])
    expect(outcomes[index] as unknown, "MANAGER_REFUSAL_PASSED_ON").toBe(
      stops[index]!.signal.reason,
    );
  expect(log.requests.slice(1).map(shape), "MANAGER_REQUESTS_NOT_MIXED").toEqual(
    stops.map((_, index) =>
      index % 2
        ? ["listRecovery", "acquired", "answered", null]
        : ["checkpoint", "never", "failed", "aborted"],
    ),
  );
  const acquired = log.requests.filter((entry) => entry.lock === "acquired");
  expect(
    acquired.map((entry) => entry.request),
    "MANAGER_REQUEST_NUMBERS_ITS_SPANS",
  ).toEqual(waits(log));
  for (const entry of acquired)
    expect(
      new Set(
        log.spans
          .filter((span) => span.request === entry.request)
          .map((span) => [span.operation, span.startedAt >= entry.arrivedAt].join()),
      ),
      "MANAGER_REQUEST_OWNS_ITS_SPANS",
    ).toEqual(new Set([`${entry.operation},true`]));
  // An abort after the answer says nothing about the call.
  stops[1]!.abort();
  expect(log.requests[2]!.abortedAt, "MANAGER_REQUEST_LATE_ABORT").toBeNull();
});

test("a socket that cannot be bound closes the manager it was for", async () => {
  const { config, seen } = store();
  fs.writeFileSync(config.socketPath, "");
  const refused = await caught(serveRecordedManager(config));
  expect(refused?.code).toBe("unsupported");
  expect(seen.inspectorsClosed, "MANAGER_CLOSED_AFTER_A_FAILED_BIND").toBe(1);
});
