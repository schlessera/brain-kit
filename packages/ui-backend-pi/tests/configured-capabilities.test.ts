/**
 * #6511: a new interactive pi session carries external compute, Apify, the
 * host GitHub tools and Gmail with Calendar only for the capabilities the
 * deployment configured when it was created, and keeps that set for its life.
 * The host's worker launch is replaced by a scripted worker that records what
 * the host sends it; what that worker would register and brief is built by the
 * same code the real worker runs from that init.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough, Writable } from "node:stream";
import * as worker from "@schlessera/brain-host-runtime/internal";
import {
  DEPLOYMENT_CAPABILITIES,
  UNNAMED_DEPLOYMENT_CAPABILITIES,
  createKeyedLock,
  sessionPromptContext,
  type DeploymentCapability,
  type StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createPiBackend } from "../src/backend.js";
import { INTERACTIVE_SESSION_CAPS, type SessionCaps } from "../src/backend-options.js";
import { createBrainAccess } from "../src/brain-access.js";
import { piBridgeToolNames } from "../src/bridge-tools.js";
import { decidePiToolPermission } from "../src/permission-gate.js";
import { createSessionResources } from "../src/session-resources.js";
import { savePiSession } from "../src/session-storage.js";
import { toolLockFromKeyed } from "../src/tools.js";
import { createTurnContext } from "../src/turn-context.js";
import { sendPipe } from "../src/worker-protocol.js";
import { openPiWorkerSession } from "../src/worker-session.js";

/** One tool of each capability, as pi names it. */
const TOOL_OF: Record<DeploymentCapability, string> = {
  compute: "brain_compute_run",
  apify: "brain_apify_discover",
  github: "brain_github_issue_read",
  google: "brain_google_gmail_search",
  schedules: "schedule_task",
};
const NAMES_OF: Record<DeploymentCapability, RegExp> = {
  compute: /^brain_compute_/,
  apify: /^brain_apify_/,
  github: /^brain_github_/,
  google: /^brain_google_/,
  schedules: /^(schedule_task|list_scheduled_tasks|cancel_scheduled_task)$/,
};
/** What each capability's brief says; Apify has none. */
const BRIEF_OF: Partial<Record<DeploymentCapability, string>> = {
  compute: "`brain_compute_run`",
  github: "GitHub goes through the host tools.",
  google: "Gmail goes through the host tools.",
  schedules: "`schedule_task`",
};

let root: string, brain: string, sessionDir: string;
let launch: ReturnType<typeof spyOn>, probe: ReturnType<typeof spyOn>;
/** Every init the host sent a worker, and every prompt it then sent. */
let inits: any[], prompts: string[];
const children: Array<() => void> = [];
const restore: Array<() => void> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-configured-capabilities-"));
  brain = join(root, "ithaca");
  sessionDir = join(root, "sessions");
  mkdirSync(brain);
  mkdirSync(sessionDir);
  for (const [key, value] of [
    ["HOME", join(root, "home")],
    ["PI_CODING_AGENT_DIR", join(root, "agent")],
  ] as const) {
    const previous = process.env[key];
    process.env[key] = value;
    restore.push(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  inits = [];
  prompts = [];
  probe = spyOn(worker.workerHostBoundary, "probe").mockReturnValue({ ok: true });
  launch = spyOn(worker, "launchAgentWorkerAsync").mockImplementation(async () => {
    const stdout = new PassThrough(),
      stderr = new PassThrough();
    const exited = Promise.withResolvers<number>();
    const stop = () => {
      stdout.end();
      stderr.end();
      exited.resolve(0);
    };
    children.push(stop);
    let init: any;
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(String(chunk));
        if (message.type === "init") {
          init = message;
          inits.push(message);
          // The worker reports the append it assembled; the host keeps a new session's first one.
          sendPipe(stdout, {
            type: "ready",
            sessionId: message.sessionId,
            levels: [],
            cost: 0,
            append: "Odysseus keeps the brief the session opened with.",
          });
        } else if (message.type === "prompt") {
          prompts.push(message.text);
          const header = {
            type: "session",
            version: 3,
            id: init.sessionId,
            cwd: brain,
            timestamp: "2026-07-12T00:00:00.000Z",
          };
          const prior = init.entries?.length ? init.entries : [header];
          sendPipe(stdout, {
            type: "snapshot",
            entries: [
              ...prior,
              {
                type: "message",
                id: `odysseus-${prompts.length}`,
                parentId: prior.at(-1)?.type === "message" ? prior.at(-1).id : null,
                timestamp: "2026-07-12T00:00:00.000Z",
                message: { role: "user", content: message.text, timestamp: 0 },
              },
            ],
          });
          sendPipe(stdout, { type: "done", cost: 0 });
        }
        callback();
      },
    });
    return {
      stdin,
      stdout,
      stderr,
      exited: exited.promise,
      kill: stop,
      limitReport: () => ({ hits: [], fatal: false }),
      released: async () => {},
    } as unknown as ReturnType<typeof worker.launchAgentWorker>;
  });
});
afterEach(() => {
  for (const stopChild of children.splice(0)) stopChild();
  launch.mockRestore();
  probe.mockRestore();
  for (const undo of restore.splice(0)) undo();
  rmSync(root, { recursive: true, force: true });
});

/** Every capability's host handler, present in every turn: only the session's set may decide. */
const handlers = Object.fromEntries(
  DEPLOYMENT_CAPABILITIES.map((capability) => [
    capability,
    async () => {
      throw new Error("Unused fixture capability");
    },
  ]),
);

async function turn(
  configuredCapabilities: readonly DeploymentCapability[] | undefined,
  sessionId?: string,
): Promise<string> {
  const frames: ServerMessage[] = [];
  await createPiBackend({ brainPath: brain, sessionDir }).startTurn({
    sessionId,
    prompt: "Return to Ithaca",
    signal: new AbortController().signal,
    ...(configuredCapabilities ? { configuredCapabilities } : {}),
    bridge: {
      emit: (frame: ServerMessage) => frames.push(frame),
      requestPermission: async () => ({ behavior: "allow" }),
      ...handlers,
    } as unknown as StartTurnRequest["bridge"],
  });
  const result = frames.findLast((frame) => frame.type === "result");
  if (result?.type !== "result" || result.outcome !== "success")
    throw new Error(JSON.stringify(frames));
  return result.sessionId;
}

/** The bridge tools a worker registers from the caps the host sent it. */
const registered = (caps: SessionCaps) => [...piBridgeToolNames(caps)];

/** The append a worker assembles for a new session from the caps the host sent it. */
async function brief(caps: SessionCaps): Promise<string> {
  let observed: string | undefined;
  const resources = createSessionResources({
    backend: { brainPath: brain, loadExtensions: false },
    brain: createBrainAccess(brain),
    lock: toolLockFromKeyed(createKeyedLock()),
    loadExtensions: false,
    observeAppend: (append) => {
      observed = append;
    },
  });
  await resources.build({ caps });
  return observed!;
}

const SETS: readonly (readonly DeploymentCapability[])[] = [
  [],
  ...DEPLOYMENT_CAPABILITIES.map((capability) => [capability]),
  DEPLOYMENT_CAPABILITIES,
];
for (const configured of SETS)
  test(`a new Pi session configured with [${configured.join(", ")}] carries exactly those capabilities`, async () => {
    const sessionId = await turn(configured);
    const init = inits.at(-1)!;
    expect(init.env.configuredCapabilities, "CONFIGURATION_STAYS_ON_THE_HOST").toBeUndefined();
    const tools = registered(init.env.caps);
    const text = await brief(init.env.caps);
    for (const capability of DEPLOYMENT_CAPABILITIES) {
      const kept = configured.includes(capability);
      expect(
        tools.some((tool) => NAMES_OF[capability].test(tool)),
        `CAPABILITY_REGISTERED ${capability}`,
      ).toBe(kept);
      const line = BRIEF_OF[capability];
      if (line) expect(text.includes(line), `CAPABILITY_BRIEFED ${capability}`).toBe(kept);
      // The first message's capabilities fact names only what the session carries.
      // A session opened without the schedule tools says nothing of them, so an earlier one's fact keeps its bytes (#916).
      if (capability === "schedules" && !kept)
        expect(prompts.at(-1)!, "CAPABILITY_FACT schedules").not.toContain('"schedules"');
      else
        expect(prompts.at(-1)!, `CAPABILITY_FACT ${capability}`).toContain(
          `"${capability}":${kept}`,
        );
    }
    expect(
      sessionPromptContext(sessionDir, brain, sessionId).capabilities(),
      "CAPABILITIES_RETAINED_AT_CREATION",
    ).toEqual(configured);
  });

test("a Pi session with no configuration named carries the original four, as before", async () => {
  await turn(undefined);
  const tools = registered(inits.at(-1)!.env.caps);
  for (const capability of UNNAMED_DEPLOYMENT_CAPABILITIES)
    expect(tools, `UNNAMED_CONFIGURATION_KEEPS ${capability}`).toContain(TOOL_OF[capability]);
  expect(tools, "UNNAMED_CONFIGURATION_GAINS_NO_SCHEDULES").not.toContain(TOOL_OF.schedules);
});

test("a resumed Pi session keeps the capabilities it opened with, whatever is configured now", async () => {
  const sessionId = await turn(["github", "schedules"]);
  const opened = registered(inits.at(-1)!.env.caps);
  for (const configured of [DEPLOYMENT_CAPABILITIES, [], ["compute", "google"] as const]) {
    expect(await turn(configured, sessionId), "SAME_SESSION").toBe(sessionId);
    expect(registered(inits.at(-1)!.env.caps), "RESUMED_ROSTER_KEPT").toEqual(opened);
    // The capabilities fact is told again only when it changes; it never claims what the session lacks.
    for (const capability of ["compute", "apify", "google"])
      expect(prompts.at(-1)!, `RESUMED_FACT_KEPT ${capability}`).not.toContain(
        `"${capability}":true`,
      );
  }
  expect(opened).toContain(TOOL_OF.github);
  expect(opened).toContain(TOOL_OF.schedules);
  for (const capability of ["compute", "apify", "google"] as const)
    expect(opened, `RESUMED_NOT_GAINED ${capability}`).not.toContain(TOOL_OF[capability]);
});

test("a Pi session retained before the capability set keeps the original four on resume", async () => {
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const timestamp = "2026-07-12T00:00:00.000Z";
  savePiSession(sessionDir, sessionId, [
    { type: "session", version: 3, id: sessionId, cwd: brain, timestamp },
    {
      type: "message",
      id: "voyage",
      parentId: null,
      timestamp,
      message: { role: "user", content: "Return to Ithaca", timestamp: 0 },
    },
  ]);
  sessionPromptContext(sessionDir, brain, sessionId).retainAppend("Odysseus kept an older brief.");
  await turn(["schedules"], sessionId);
  const tools = registered(inits.at(-1)!.env.caps);
  for (const capability of UNNAMED_DEPLOYMENT_CAPABILITIES)
    expect(tools, `LEGACY_KEEPS ${capability}`).toContain(TOOL_OF[capability]);
  expect(tools, "LEGACY_GAINS_NO_SCHEDULES").not.toContain(TOOL_OF.schedules);
});

for (const capability of DEPLOYMENT_CAPABILITIES)
  test(`Pi's permission decision refuses ${capability} outside the session's set`, async () => {
    const turnContext = createTurnContext();
    let cards = 0;
    turnContext.bridge = {
      emit() {},
      requestPermission: async () => {
        cards++;
        return { behavior: "allow" as const };
      },
      ...handlers,
    } as unknown as NonNullable<typeof turnContext.bridge>;
    turnContext.capabilities = DEPLOYMENT_CAPABILITIES.filter((other) => other !== capability);
    const name = TOOL_OF[capability];
    const decision = await decidePiToolPermission(
      { turn: turnContext, allowedTools: new Set([name]), confirmPatterns: [] },
      name,
      {},
      "raft",
    );
    expect(decision, `OUTSIDE_SET_REFUSED ${capability}`).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("not in this session's roster"),
    });
    expect(cards).toBe(0);
    // The same tool inside the set is not refused on this ground.
    turnContext.capabilities = [capability];
    const inside = await decidePiToolPermission(
      { turn: turnContext, allowedTools: new Set([name]), confirmPatterns: [] },
      name,
      {},
      "raft",
    );
    expect(JSON.stringify(inside), `INSIDE_SET_NOT_REFUSED ${capability}`).not.toContain(
      "not in this session's roster",
    );
  });

test("a resumed Pi session's host permission decision holds the retained set", async () => {
  const sessionId = await turn(["apify"]);
  // The host turn context the worker's tool calls are admitted against (`decidePiToolPermission` via worker RPC).
  const { session, turnContext } = await openPiWorkerSession(
    { brainPath: brain },
    sessionDir,
    {
      caps: { ...INTERACTIVE_SESSION_CAPS },
      configuredCapabilities: DEPLOYMENT_CAPABILITIES,
    },
    undefined,
    sessionId,
  );
  try {
    expect(turnContext.capabilities, "HOST_TURN_HOLDS_RETAINED_SET").toEqual(["apify"]);
  } finally {
    await session.abort();
  }
});
