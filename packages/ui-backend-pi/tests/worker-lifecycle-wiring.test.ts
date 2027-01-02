/**
 * The Pi backend's use of the host runtime's supported launch, probe and relay
 * helpers (#2528): a host that fails its probe launches nothing, and the
 * restricted relay, which holds the turn's real credential, is stopped on every
 * way out. No worker process starts here.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import * as worker from "@schlessera/brain-host-runtime/internal";
import { until } from "../../../tests/helpers/until.js";
import { openPiWorkerSession } from "../src/worker-session.js";

let root: string;
let probe: ReturnType<typeof spyOn<typeof worker.workerHostBoundary, "probe">>;
let launch: ReturnType<typeof spyOn<typeof worker, "launchAgentWorkerAsync">>;
let relay: ReturnType<typeof spyOn<typeof worker, "startInferenceRelay">>;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odysseus-pi-lifecycle-"));
  mkdirSync(join(root, "brain"));
  for (const [name, value] of [
    ["PI_CODING_AGENT_DIR", join(root, "agent")],
    ["ANTHROPIC_API_KEY", "sk-odysseus-offline"],
  ] as const) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
  probe = spyOn(worker.workerHostBoundary, "probe").mockReturnValue({ ok: true });
  launch = spyOn(worker, "launchAgentWorkerAsync").mockRejectedValue(new Error("LAUNCH_REFUSED"));
  relay = spyOn(worker, "startInferenceRelay");
});

afterEach(() => {
  for (const started of relays()) started.stop();
  for (const spy of [relay, launch, probe]) spy.mockRestore();
  for (const [name, value] of saved)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  saved.clear();
  rmSync(root, { recursive: true, force: true });
});

const open = (restricted: boolean) =>
  openPiWorkerSession(
    { brainPath: join(root, "brain"), model: "anthropic/claude-sonnet-4-6" },
    join(root, "sessions"),
    {
      ...(restricted
        ? {
            autonomous: {
              origin: "autonomous" as const,
              persistence: "none" as const,
              containment: "restricted" as const,
              allowedTools: [],
              systemPromptAppend: "Odysseus offline fixture.",
            },
          }
        : {}),
      caps: {
        askUser: false,
        askUserList: false,
        askUserRank: false,
        location: false,
        activity: false,
        mask: false,
      },
    },
  );

/** The relays the turn started, as the real helper returned them. */
const relays = () => relay.mock.results.map(({ value }) => value as worker.InferenceRelay);

/** The one relay the turn started: its private directory, which `stop` removes. */
function relayDir(): string {
  expect(relay).toHaveBeenCalledTimes(1);
  return relays()[0]!.dir;
}

for (const restricted of [false, true])
  test(`a failed host probe launches nothing for ${restricted ? "a restricted" : "an ordinary"} pi turn`, async () => {
    probe.mockReturnValue({ ok: false, requirement: "fixture capability missing" });
    await expect(open(restricted)).rejects.toThrow("fixture capability missing");
    expect(launch, "PI_FAILED_PROBE_LAUNCHES_NOTHING").not.toHaveBeenCalled();
    if (restricted) expect(existsSync(relayDir()), "PI_FAILED_PROBE_STOPS_RELAY").toBe(false);
  });

test("a refused launch stops the restricted relay", async () => {
  let live = false;
  launch.mockImplementation(async (options) => {
    live = existsSync(options.restricted!.inferenceDir);
    throw new Error("LAUNCH_REFUSED");
  });
  await expect(open(true)).rejects.toThrow("LAUNCH_REFUSED");
  expect(live, "the worker was offered the live relay").toBe(true);
  expect(existsSync(relayDir()), "PI_REFUSED_LAUNCH_STOPS_RELAY").toBe(false);
});

test("the restricted relay stops when its worker exits", async () => {
  const exited = Promise.withResolvers<number>();
  const stdio = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  };
  const exit = () => {
    stdio.stdout.end();
    stdio.stderr.end();
    exited.resolve(1);
  };
  launch.mockImplementation(
    async () =>
      ({
        ...stdio,
        exited: exited.promise,
        kill: exit,
        limitReport: () => ({ hits: [], fatal: false }),
        released: async () => {},
      }) as unknown as worker.LaunchedWorker,
  );
  const opening = open(true).catch((error: unknown) => error);
  await until(() => launch.mock.calls.length === 1, "the worker launch");
  await Bun.sleep(0);
  expect(existsSync(relayDir()), "the relay outlives the launch").toBe(true);
  exit();
  await opening;
  await until(() => !existsSync(relayDir()), "PI_WORKER_EXIT_STOPS_RELAY");
});
