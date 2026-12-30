import { expect } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type Request as BrowserRequest,
} from "playwright";
import { carriedFrames } from "./fixtures/client-frames.ts";
import type { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { until as untilCondition } from "../../../tests/helpers/until.js";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import { withCachedOrdinaryHostProbe } from "../../ui-server/tests/helpers/boot-probe-cache.js";
import { seedTestUiDb } from "../../ui-server/tests/helpers/seed-ui-db.js";
import { requireTurnFreeSpace } from "../../ui-server/tests/helpers/turn-free-space.js";
import type {
  ClientMessage,
  DraftListResponse,
  ServerMessage,
  SessionHistoryMessage,
  SessionRecovery,
} from "@schlessera/brain-ui-sdk/protocol";
import { askUserFormSpec } from "@schlessera/brain-ui-sdk/internal/client";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";

// Parallel sessions end to end (#953, the #929 epic's integrated proof): the
// whole app as a hosting shell composes it (AppShell, Chat, Actions, Graph)
// in real Chrome against the real host, its recovery route (#964) and its
// draft routes (#979). Every activation is a real click or tap on what is on
// screen; the page's probe only reads state. Keyless: the backend is
// scripted, every turn streams real text, and a held turn waits until the
// test releases it.
//
// What each test proves, by D52's sections:
// - §4: work left in A and B is tracked where the width draws it, through
//   success, failure, a queued follow-up, an approval and all four question
//   forms; more than two collapse into a summary; a reconnect, a reload and
//   a host restart keep every tracker, and nothing unfinished or
//   unavailable ever reads done. A tracker clears only once its latest turn
//   is on screen: selecting it, a panel over Chat and a scrolled-up
//   transcript do not. Each change is announced once, never by a ticking
//   age or a replay.
// - §5: each session's own text and image come back through every New chat,
//   session and destination entry point, a remount, a reload, a host
//   restart and another device; a save the host refuses (offline, too
//   large, full) is never called saved and keeps the words; New chat opens
//   empty with no confirmation, and leaving a streaming session aborts
//   nothing. A new chat holding only a track the real host read stays a
//   Draft entry through New chat, and sends nothing (#1112). While a track
//   is staged out of view a reload asks Chromium's leave confirmation, and
//   once it is sent or removed neither a reload nor a waiting update asks
//   (#1150).
//
// This module is the proof's harness and registers no test (#5808): every
// case lives in the test file that runs it, grouped by call site so the unit
// queue runs them side by side. parallel-sessions-summary-runtime.test.ts holds
// the summary and recovery, parallel-sessions-trackers-runtime.test.ts
// the trackers and Actor approvals;
// parallel-sessions-approval-recovery-runtime.test.ts the refused approval
// sends; parallel-sessions-drafts-runtime.test.ts the drafts, the staged
// tracks and the leave guard. Each file registers its own hooks around
// `setUp`, `startCase`, `settleCase` and `tearDown`. Bun evaluates this module once per
// process and shares it between every test file that process runs, so each
// file's setup starts from `resetState`.
const candidates = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
export const executablePath = candidates.find(
  (path) => path && statSync(path, { throwIfNoEntry: false })?.isFile(),
);
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("Parallel-sessions runtime proof requires real Chrome");
if (!executablePath)
  console.warn(
    "SKIPPING parallel-sessions runtime proof: no Chrome; #929 is unverified in a browser locally.",
  );

const repo = resolve(import.meta.dir, "../../..");
export let browser: Browser | undefined;
export let app: Awaited<ReturnType<typeof createApp>> | undefined;
let scratch: string | undefined;
let config: ReturnType<typeof testServerConfig> | undefined;
let backend: AgentBackend | undefined;
let assets = "";
export let port = 0;
export let origin = "";
let sequence = 0;

/** What the backend answers a history read with, by session. */
export const transcripts = new Map<string, SessionHistoryMessage[]>();
export const titles = new Map<string, string>();
/** While `held` is pending, no history read ends: what the host sends meanwhile goes first. */
export const reads: { held?: Promise<void> } = {};
/** Held turns, by prompt: release with `ok` or `fail`. */
export const gates = new Map<string, (how: "ok" | "fail") => void>();
/** Every turn the host started, and every one whose signal fired. */
export const started: Array<{ sessionId: string; prompt: string; command: string }> = [];
export const aborted: string[] = [];
/** Late first messages arriving on the host socket, even if a turn never starts. */
export const receivedChats = new Map<string, number>();
/** What the backend's tools were answered with, by prompt. */
export const answers = new Map<string, unknown>();

type Server = ReturnType<typeof Bun.serve>;
/**
 * The listening server belongs to each test file: two of its cases stop it and
 * listen again by assigning their file's own `server`, and a module's import
 * is read-only. `setUp` takes the file's binding; the host's start, drop,
 * restart and teardown read and write the server through it.
 */
export interface ServerBinding {
  hook: ReturnType<typeof runtimeHookPhases>;
  get(): Server | undefined;
  set(server: Server | undefined): void;
}
interface Fixture extends ServerBinding {
  caseNumber: number;
  stopping: boolean;
  pending?: Promise<void>;
}
let fixture: Fixture | undefined;

/**
 * Every binding above that setup, a hook or a case changes, compact enough to
 * print when it fails: whether each object is set, each scalar, and the keys
 * of each collection. A binding added there belongs here and in `resetState`.
 */
const sharedState = () => ({
  browser: browser !== undefined,
  app: app !== undefined,
  fixture: fixture !== undefined,
  scratch,
  config: config !== undefined,
  backend: backend !== undefined,
  assets,
  port,
  origin,
  sequence,
  transcripts: [...transcripts.keys()],
  titles: [...titles],
  gates: [...gates.keys()],
  started: started.map((turn) => turn.command),
  aborted: [...aborted],
  receivedChats: [...receivedChats],
  answers: [...answers.keys()],
});
/** The state before any test file has run. */
const PRISTINE = sharedState();
/**
 * Back to `PRISTINE`: a test file that ran earlier in this process leaves its
 * closed browser and host, its server binding, its port and every session it
 * recorded here.
 */
function resetState() {
  browser = undefined;
  app = undefined;
  fixture = undefined;
  scratch = undefined;
  config = undefined;
  backend = undefined;
  assets = "";
  port = 0;
  origin = "";
  sequence = 0;
  transcripts.clear();
  titles.clear();
  gates.clear();
  started.length = 0;
  aborted.length = 0;
  receivedChats.clear();
  answers.clear();
}

/** A long answer, so the transcript scrolls at every width. */
const LOG = Array.from(
  { length: 40 },
  (_, i) => `Day ${i + 1}: the wax held, and the crew rowed on.`,
).join("\n\n");

/** A 64×64 PNG, so the composer's decoder takes it (32px is its floor). */
function png(rgb: [number, number, number]): Buffer {
  const size = 64;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) rows.set(rgb, y * (size * 3 + 1) + 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
export const SAIL = png([200, 120, 40]);

export const ASKS = {
  "Ask list": {
    tool: "mcp__brain-ui__ask_user_list",
    input: {
      prompt: "Choose raft supplies",
      items: [{ id: "rope", label: "Rope" }],
      scale: [{ label: "Pack" }, { label: "Leave" }],
      allowSkip: false,
      notes: false,
    },
  },
  "Ask rank": {
    tool: "mcp__brain-ui__ask_user_rank",
    input: {
      prompt: "Order raft supplies",
      items: [
        { id: "rope", label: "Rope" },
        { id: "timber", label: "Timber" },
      ],
    },
  },
  "Ask form": {
    tool: "mcp__brain-ui__ask_user_form",
    input: {
      prompt: "Record raft supplies",
      nodes: [{ id: "note", kind: "text", prompt: "Supply note", required: true }],
    },
  },
  "Ask user": {
    tool: "mcp__brain-ui__ask_user",
    input: {
      questions: [
        {
          question: "Which harbour first?",
          header: "Harbour",
          multiSelect: false,
          options: [
            { label: "Ithaca", description: "Home" },
            { label: "Pylos", description: "Nestor’s court" },
          ],
        },
      ],
    },
  },
} as const;
export type AskKind = keyof typeof ASKS;

/** The scripted backend: the prompt's first word says what the turn does. */
function scriptedBackend(): AgentBackend {
  return {
    id: "parallel-scripted",
    bridgeToolPrefix: "mcp__brain-ui__",
    capabilities: {
      resume: true,
      permissions: true,
      thinking: false,
      attachments: true,
      askUser: true,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "parallel-scripted", label: "Local fixture" }],
    listSessions: async () =>
      [...transcripts.keys()].map((id, i) => ({
        id,
        title: titles.get(id) ?? "Odysseus",
        createdAt: 1 + i,
        lastActiveAt: Date.now(),
        totalCostUsd: 0,
        numTurns: 1,
      })),
    getHistory: async (sessionId) => {
      await reads.held;
      return structuredClone(transcripts.get(sessionId) ?? []);
    },
    async startTurn({ prompt: contextPrompt, bridge, sessionId: resumed, signal }) {
      // Route the fixture command independently of appended host budget context.
      const prompt = contextPrompt.split("\n", 1)[0]!;
      signal.addEventListener("abort", () => aborted.push(prompt), { once: true });
      const sessionId = resumed ?? `odysseus-parallel-${++sequence}`;
      started.push({ sessionId, prompt: contextPrompt, command: prompt });
      const title = prompt.replace(/^[^:]*:\s*/, "").split(" (")[0]!;
      if (!titles.has(sessionId)) titles.set(sessionId, title);
      // A first message the host has not named a session for yet.
      if (prompt.startsWith("Late:"))
        await new Promise<"ok" | "fail">((release) => gates.set(prompt, release));
      if (signal.aborted) return;
      bridge.emit({ type: "session_info", sessionId, isNew: !resumed });
      const transcript = transcripts.get(sessionId) ?? [];
      transcripts.set(sessionId, transcript);
      // The transcript keeps the composer originals' block a real backend
      // records (#3153): replay strips it only once it reproduces byte for byte.
      const attachments =
        /\n\n<brain-attachments>\n[\s\S]*?\n<\/brain-attachments>/.exec(contextPrompt)?.[0] ?? "";
      transcript.push({ role: "user", content: prompt + attachments, toolCalls: [] });
      const kind = prompt.split(":")[0]!;
      const finish = (text: string, outcome: "success" | "error") => {
        transcript.push({ role: "assistant", content: text, toolCalls: [] });
        bridge.emit({ type: "text_delta", sessionId, text });
        bridge.emit({
          type: "result",
          sessionId,
          outcome,
          durationMs: 0,
          numTurns: 1,
          isError: outcome === "error",
        });
      };
      if (kind === "Hold") {
        // A long answer streams first, so the transcript can be scrolled
        // while the turn is still running. Like a real backend's transcript,
        // the history holds what was said so far.
        const opening = `Setting out: ${title}. ${LOG}\n\n`;
        const partial: SessionHistoryMessage = {
          role: "assistant",
          content: opening,
          toolCalls: [],
        };
        transcript.push(partial);
        bridge.emit({ type: "text_delta", sessionId, text: opening });
        const how = await new Promise<"ok" | "fail">((release) => gates.set(prompt, release));
        if (signal.aborted) return;
        const end = how === "fail" ? "The mast cracked in the storm." : `Landed: ${title}.`;
        partial.content = opening + end;
        bridge.emit({ type: "text_delta", sessionId, text: end });
        bridge.emit({
          type: "result",
          sessionId,
          outcome: how === "fail" ? "error" : "success",
          durationMs: 0,
          numTurns: 1,
          isError: how === "fail",
        });
        return;
      }
      if (kind === "Strait") {
        // A turn in three parts, each after its own release: text, then a
        // tool with more text, then the end. Its history holds what is done.
        const said: SessionHistoryMessage = {
          role: "assistant",
          content: "",
          toolCalls: [],
          parts: [],
        };
        transcript.push(said);
        const say = (text: string) => {
          said.content += text;
          said.parts!.push({ kind: "text", text });
          // As a provider streams it: many fragments.
          for (const word of text.split(/(?<= )/))
            bridge.emit({ type: "text_delta", sessionId, text: word });
        };
        const wait = () =>
          new Promise<"ok" | "fail">((release) => gates.set(prompt, release)).then(
            () => signal.aborted,
          );
        say(`Rowing for the strait: ${title}. `);
        if (await wait()) return;
        const id = `strait-${started.length}`;
        const input = { file_path: "charts/strait.md" };
        const output = "Keep to the side of the cliff.";
        bridge.emit({ type: "tool_use_start", sessionId, toolUseId: id, toolName: "Read" });
        bridge.emit({
          type: "tool_use_complete",
          sessionId,
          toolUseId: id,
          toolName: "Read",
          input,
        });
        bridge.emit({ type: "tool_result", sessionId, toolUseId: id, output, isError: false });
        said.parts!.push({ kind: "tool", toolIndex: said.toolCalls.length });
        said.toolCalls.push({ id, name: "Read", input, output });
        say("The chart says to hold close to the cliff. ");
        if (await wait()) return;
        say("Through the strait.");
        bridge.emit({
          type: "result",
          sessionId,
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
        return;
      }
      if (kind === "Actorapprove") {
        const toolUseId = `actor-${sequence}`;
        bridge.emit({ type: "tool_use_start", sessionId, toolUseId, toolName: "Apify Actor run" });
        bridge.emit({
          type: "tool_use_complete",
          sessionId,
          toolUseId,
          toolName: "Apify Actor run",
          input: {},
        });
        const decision = await bridge.requestPermission({
          toolUseId,
          toolName: "Apify Actor run",
          kind: "actor",
          input: {
            actor: { id: "SeaCharts01", name: "odysseus/sea-charts" },
            build: { number: "1.4.2" },
            eligibility: { executable: true, reasons: [] },
            account_id: "IthacaHousehold01",
            max_charge_usd: 0.05,
            input: { novelField: "Record the harbour notices" },
          },
          description: "Approve this Actor.",
        });
        answers.set(prompt, decision);
        bridge.emit({
          type: "tool_result",
          sessionId,
          toolUseId,
          output: "Actor decision recorded.",
          isError: decision.behavior !== "allow",
        });
        finish(`Actor answered: ${title}.`, "success");
        // Keep the last Actor turn registered after its result. The fixture
        // must drain this real predecessor window before the next case connects.
        if (prompt.includes("Deny"))
          await new Promise<"ok" | "fail">((release) => gates.set(prompt, release));
        return;
      }
      if (kind === "Approve" || kind === "Subapprove" || kind === "Remember") {
        const toolUseId = `wax-${sequence}`;
        if (kind === "Subapprove") {
          const agentId = `wax-agent-${sequence}`;
          bridge.emit({ type: "tool_use_start", sessionId, toolUseId: agentId, toolName: "Agent" });
          bridge.activity?.({
            kind: "subagent_started",
            toolUseId: agentId,
            subagentType: "general-purpose",
            description: "Prepare the wax",
          });
          bridge.emit({
            type: "tool_use_complete",
            sessionId,
            toolUseId: agentId,
            toolName: "Agent",
            input: {
              description: "Prepare the wax",
              subagent_type: "general-purpose",
              prompt: "Seal the crew's ears",
            },
          });
          bridge.emit({
            type: "tool_use_start",
            sessionId,
            toolUseId,
            toolName: "Bash",
            parentToolUseId: agentId,
          });
          bridge.emit({
            type: "tool_use_complete",
            sessionId,
            toolUseId,
            toolName: "Bash",
            parentToolUseId: agentId,
            input: { command: "seal --ears crew" },
          });
        }
        const decision = await bridge.requestPermission({
          toolUseId,
          toolName: kind === "Remember" ? "Read" : "Bash",
          input:
            kind === "Remember" ? { file_path: "crew/wax.md" } : { command: "seal --ears crew" },
          kind: kind === "Remember" ? "tool" : "command",
          description: "Seal the crew's ears with wax.",
        });
        answers.set(prompt, decision.behavior);
        bridge.emit({
          type: "tool_result",
          sessionId,
          toolUseId,
          output: decision.behavior === "allow" ? "Ears sealed." : "Denied by user",
          isError: decision.behavior !== "allow",
        });
        finish(`Sealed: ${title}.`, "success");
        return;
      }
      if (kind in ASKS) {
        const ask = ASKS[kind as AskKind];
        const requestId = `toolu_${kind.replace(" ", "_")}_${sequence}`;
        bridge.emit({
          type: "tool_use_start",
          sessionId,
          toolUseId: requestId,
          toolName: ask.tool,
        });
        bridge.emit({
          type: "tool_use_complete",
          sessionId,
          toolUseId: requestId,
          toolName: ask.tool,
          input: ask.input,
        });
        transcript.push({
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: requestId,
              name: ask.tool,
              input: ask.input,
            } as SessionHistoryMessage["toolCalls"][number],
          ],
          parts: [{ kind: "tool", toolIndex: 0 }],
        });
        try {
          const result =
            kind === "Ask user"
              ? await bridge.askUser!(requestId, ASKS["Ask user"].input.questions as never)
              : kind === "Ask list"
                ? await bridge.askUserList!(requestId, ASKS["Ask list"].input as never)
                : kind === "Ask rank"
                  ? await bridge.askUserRank!(requestId, ASKS["Ask rank"].input as never)
                  : await bridge.askUserForm!(
                      requestId,
                      askUserFormSpec(ASKS["Ask form"].input as never),
                    );
          answers.set(prompt, result);
          bridge.emit({
            type: "tool_result",
            sessionId,
            toolUseId: requestId,
            output: JSON.stringify(result),
            isError: false,
          });
          finish(`Answered: ${title}.`, "success");
        } catch (error) {
          bridge.emit({
            type: "tool_result",
            sessionId,
            toolUseId: requestId,
            output: (error as Error).message,
            isError: true,
          });
          bridge.emit({
            type: "result",
            sessionId,
            outcome: "cancelled",
            durationMs: 0,
            numTurns: 1,
            isError: false,
          });
        }
        return;
      }
      finish(`Noted: ${title}.`, "success");
    },
  };
}

function observeMessages(websocket: NonNullable<typeof app>["websocket"]): typeof websocket {
  return {
    ...websocket,
    message(ws, data) {
      if (typeof data === "string") {
        try {
          for (const frame of carriedFrames<ClientMessage>(data))
            if (frame.type === "chat_message" && frame.text.startsWith("Late:"))
              receivedChats.set(frame.text, (receivedChats.get(frame.text) ?? 0) + 1);
        } catch {
          // Leave malformed messages to the real host.
        }
      }
      return websocket.message(ws, data);
    },
  };
}

async function startHost(owner: Fixture) {
  const { caseNumber, hook } = owner;
  hook.report("host-start", "start", { caseNumber, port });
  seedTestUiDb(config!.dbPath);
  const next = await withCachedOrdinaryHostProbe(() =>
    createApp({
      config: config!,
      staticRoot: assets,
      registry: createStaticBackendRegistry([backend!], backend!.id),
      observability: createRecordingObservability(),
      turnTimeoutMs: 120_000,
    }),
  );
  // Bun can leave a timed-out hook running, even across files. A late boot
  // must close its own app without publishing it to the next file or case.
  try {
    if (owner !== fixture || owner.stopping)
      throw new Error("Parallel fixture retired during boot");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: next.fetch,
      websocket: observeMessages(next.websocket),
    });
    owner.set(server);
    app = next;
    port = server.port!;
    origin = `http://127.0.0.1:${port}`;
    hook.report("listener", "bound", { caseNumber, port });
  } catch (error) {
    await next.close();
    throw error;
  }
}

/** A dropped connection: the same host, every socket closed, then listening again. */
export async function dropConnections() {
  const owner = fixture!;
  const active = app!;
  await owner.get()!.stop(true);
  await Bun.sleep(200);
  if (owner !== fixture || owner.stopping || active !== app)
    throw new Error("Parallel fixture retired during reconnect");
  owner.set(
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: active.fetch,
      websocket: observeMessages(active.websocket),
    }),
  );
}

async function stopHost(owner: Fixture) {
  const active = app;
  if (!active) return;
  const server = owner.get();
  const details = { caseNumber: owner.caseNumber, port, listener: !!server };
  owner.set(undefined);
  app = undefined;
  owner.hook.report("listener", "stopping", details);
  const stopped = server?.stop(true).then(() => owner.hook.report("listener", "stopped", details));
  active.cancelActiveTurns();
  // Shutdown drains admitted turns. Resolve the fixture waits after cancellation
  // so unfinished work cannot be reported successful while close waits for it.
  for (const release of gates.values()) release("ok");
  gates.clear();
  owner.hook.report("turn-drain", "start", details);
  const drained = active.close().then(() => owner.hook.report("turn-drain", "complete", details));
  const results = await Promise.allSettled([stopped, drained]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/** Only an explicit in-case restart or the next case's setup may bind a listener. */
async function changeHost(owner: Fixture, action: "start" | "restart" | "stop") {
  if (owner.pending || owner.stopping)
    throw new Error(`Parallel host unavailable after case ${owner.caseNumber}`);
  const task = (async () => {
    if (action !== "start") await stopHost(owner);
    if (action !== "stop" && !owner.stopping) await startHost(owner);
  })();
  owner.pending = task;
  try {
    await task;
  } catch (error) {
    owner.stopping = true;
    throw error;
  } finally {
    owner.pending = undefined;
  }
}

/** A normal host restart: the process's turns end, its database stays. */
export async function restartHost() {
  await changeHost(fixture!, "restart");
}

/** A test file's own `runtimePackageBuild`, whose hook receipts name that file. */
export type ProofBuild = (repo: string) => Promise<[string, string, number]>;

/** One test file's setup, from `PRISTINE`: its build, brain, client, host and browser. */
export async function setUp(build: ProofBuild, server: ServerBinding) {
  resetState();
  expect(sharedState(), "FRESH_PARALLEL_SESSIONS_STATE").toEqual(PRISTINE);
  const owner: Fixture = { ...server, caseNumber: 0, stopping: false };
  fixture = owner;
  if (!executablePath) return;
  const [out, err, code] = await build(repo);
  if (code !== 0)
    throw new Error(`Parallel-sessions fixture package build failed (${code}): ${out}\n${err}`);
  scratch = await mkdtemp(resolve(tmpdir(), "odysseus-parallel-"));
  const brain = resolve(scratch, "brain");
  await createFixtureBrain(repo, brain);
  requireTurnFreeSpace(brain);
  assets = resolve(scratch, "client");
  await mkdir(assets);
  const bundle = Bun.spawn(
    [
      process.execPath,
      "-e",
      'const result = await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:{entry:"client.js",chunk:"[name]-[hash].js"},splitting:true}); if(!result.success){console.error(result.logs);process.exit(1);}',
      resolve(import.meta.dir, "fixtures/parallel-sessions-client.tsx"),
      assets,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  const [bundleOut, bundleErr, bundleCode] = await Promise.all([
    new Response(bundle.stdout).text(),
    new Response(bundle.stderr).text(),
    bundle.exited,
  ]);
  if (bundleCode !== 0)
    throw new Error(
      `Parallel-sessions client build failed (${bundleCode}): ${bundleOut}\n${bundleErr}`,
    );
  await writeFile(
    resolve(assets, "index.html"),
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
  );
  for (const [file, pkg] of [
    ["kit.css", "ui-kit"],
    ["app.css", "ui-react"],
  ]) {
    await writeFile(
      resolve(assets, file!),
      await readFile(resolve(repo, `packages/${pkg}/dist/styles.css`)),
    );
  }
  backend = scriptedBackend();
  config = testServerConfig(
    { brain, db: resolve(scratch, "ui.db") },
    { MAX_CONCURRENT_SESSIONS: "12" },
  );
  // Cold startup belongs to the file build, as before. Later cases open
  // their own host against the same database only after the previous drain.
  await changeHost(owner, "start");
  browser = await launchTestBrowser(chromium, {
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    timeout: 120_000,
  });
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo").finally(() => cdp.detach());
  const childPid = processInfo.find((p) => p.type === "browser")?.id;
  owner.hook.report("browser", "connected", { childPid });
  browser.once("disconnected", () => {
    owner.hook.report("browser", "disconnected", {
      childPid,
      caseNumber: owner.caseNumber,
      stopping: owner.stopping,
    });
  });
}

export async function startCase() {
  const owner = fixture!;
  if (owner.pending || owner.stopping || !browser?.isConnected()) {
    const reason = owner.pending
      ? "host transition pending"
      : owner.stopping
        ? "fixture stopped"
        : "browser disconnected";
    throw new Error(`PARALLEL_FIXTURE_UNAVAILABLE after case ${owner.caseNumber}: ${reason}`);
  }
  owner.caseNumber++;
  if (!app) await changeHost(owner, "start");
  if (!browser.isConnected())
    throw new Error("PARALLEL_FIXTURE_UNAVAILABLE: browser disconnected during setup");
}

/**
 * A result can precede the host releasing a turn. Drain it before another
 * page connects. Never rebind from afterEach: Bun may have timed it out and
 * advanced to the next case while close was still pending (#6741).
 */
export async function settleCase() {
  const owner = fixture!;
  if (owner.pending) {
    // An interrupted setup or in-case restart must never publish a late listener.
    owner.stopping = true;
    return;
  }
  if (app) await changeHost(owner, "stop");
}

export async function tearDown() {
  const owner = fixture;
  if (!owner) return;
  owner.stopping = true;
  const directory = scratch;
  const shutdown = owner.pending ?? stopHost(owner);
  const results = await Promise.allSettled([browser?.close(), shutdown]);
  if (directory) await rm(directory, { recursive: true, force: true });
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export type View = {
  sessionId: string;
  state: string;
  pendingKind: string | null;
  cleared: boolean;
  turnId: string | null;
  settled: boolean;
};
type Probe = {
  connected(): boolean;
  socketOpens(): number;
  recoveryReads(): Record<string, { socket: number; complete: boolean }>;
  draftsSupported(): boolean | null;
  activeSessionId(): string | null;
  view(): string;
  views(): View[];
  records(): Record<string, { seen: { turnId: string; basis: string } | null }>;
  spoken(): string[];
  draft(): { text: string; images: number; sessionId: string | null };
  outgoing(): { state: string; dispatch?: string; revision: number | null } | null;
  unbound(): string[];
  transcript(sessionId: string | null): string[];
  streaming(sessionId: string): boolean;
  staged(): boolean;
};
export const probe = <T>(page: Page, fn: (p: Probe) => T) =>
  page.evaluate(`(${fn.toString()})(window.__parallel)`) as Promise<T>;
export const SESSION_WAIT_MS = 15_000;
export async function until(page: Page, predicate: string, timeout = SESSION_WAIT_MS) {
  try {
    await page.waitForFunction(
      `(() => { const p = window.__parallel; return ${predicate}; })()`,
      undefined,
      { timeout },
    );
  } catch (error) {
    console.error(
      `never held: ${predicate}`,
      JSON.stringify(
        await page
          .evaluate(
            "({ views: window.__parallel?.views(), active: window.__parallel?.activeSessionId(), draft: window.__parallel?.draft() })",
          )
          .catch(() => null),
      ),
    );
    throw error;
  }
}

/** The backend's result can clear the tracker while the host still owns the turn. */
export function waitForHostIdle(
  approvals: Device["approvals"],
  sessionId: string,
  turnId: string | null | undefined,
  timeout?: number,
) {
  if (!turnId) throw new Error("Missing turn identity for the host idle check");
  return untilCondition(
    () =>
      approvals.some(
        ({ event, frame }) =>
          event === "framereceived" &&
          frame.type === "status" &&
          frame.status === "idle" &&
          frame.sessionId === sessionId &&
          frame.turnId === turnId &&
          frame.hostTurnComplete === true,
      ),
    () => {
      const host = app!.wsHost;
      const slot = host.coordinator.bySession.get(sessionId);
      const turn = slot?.turnId === turnId ? slot : undefined;
      return {
        waitingFor: "host idle for the original turn",
        stillAdmitted: turn?.startedAt !== undefined,
        backendStarted: turn?.backendStarted,
        result: turn?.lastResult,
        journal: host.journal?.summary(turnId).state,
        recordedOutcome: host.activity?.store.runRollup?.(turnId)?.outcome ?? null,
      };
    },
    timeout,
  );
}

/** Idle follows recorder settlement. Still require the matching durable recovery response. */
export async function terminalRecovery(
  approvals: Device["approvals"],
  sessionId: string,
  turnId: string,
): Promise<SessionRecovery> {
  await waitForHostIdle(approvals, sessionId, turnId, SESSION_WAIT_MS);
  return durableTerminalRecovery(sessionId, turnId);
}

/** A disconnected page misses idle. Its host still has to record the exact turn. */
export async function durableTerminalRecovery(
  sessionId: string,
  turnId: string,
): Promise<SessionRecovery> {
  const deadline = Date.now() + watchdogMs(5_000);
  do {
    const response = await fetch(`${origin}/api/sessions/${sessionId}/recovery`);
    expect(response.status, "the host supplied completion evidence").toBe(200);
    const recovery = (await response.json()) as SessionRecovery;
    if (recovery.latest?.turnId === turnId && recovery.latest.state === "terminal") return recovery;
    await Bun.sleep(25);
  } while (Date.now() < deadline);
  throw new Error(`PARALLEL_DURABLE_TERMINAL_NOT_OBSERVED: ${sessionId} ${turnId}`);
}

export async function release(prompt: string, how: "ok" | "fail" = "ok") {
  await untilCondition(() => gates.has(prompt), `No turn is waiting on ${prompt}`);
  const gate = gates.get(prompt)!;
  gates.delete(prompt);
  gate(how);
}

/** What the host keeps, read past the UI. */
export async function hostDrafts(): Promise<DraftListResponse["drafts"]> {
  const res = await fetch(`${origin}/api/drafts`, { headers: { origin } });
  if (!res.ok) throw new Error(`GET /api/drafts ${res.status}`);
  return ((await res.json()) as DraftListResponse).drafts;
}
export async function hostUntil(
  predicate: (drafts: DraftListResponse["drafts"]) => boolean,
  timeout = SESSION_WAIT_MS,
) {
  const end = Date.now() + watchdogMs(timeout);
  for (;;) {
    const drafts = await hostDrafts();
    if (predicate(drafts)) return drafts;
    if (Date.now() > end) throw new Error(`host drafts never matched: ${JSON.stringify(drafts)}`);
    await Bun.sleep(100);
  }
}
export async function clearHostDrafts() {
  for (const d of await hostDrafts())
    await fetch(`${origin}/api/drafts/${d.draftId}`, {
      method: "DELETE",
      headers: { origin, "if-match": String(d.revision) },
    });
}

export type Run = { name: string; theme: "dark" | "light"; options: BrowserContextOptions };
export const runs: Run[] = [
  {
    name: "390 phone, light, coarse pointer, reduced motion",
    theme: "light",
    options: {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    },
  },
  {
    name: "1279 desktop, dark, fine pointer",
    theme: "dark",
    options: { viewport: { width: 1279, height: 800 } },
  },
  {
    name: "1440 desktop, light, fine pointer, reduced motion",
    theme: "light",
    options: { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" },
  },
];
export const wide = (run: Run) => (run.options.viewport?.width ?? 0) >= 1280;
export const phone = (run: Run) => (run.options.viewport?.width ?? 0) < 480;

/**
 * Runs in the page before the app (#1150): a browser with an update waiting,
 * which `window.__worker.takeover()` installs and hands control to, and a
 * count of the documents this tab has loaded, so a reload is observed rather
 * than inferred.
 */
function waitingWorker() {
  const loads = Number(sessionStorage.getItem("odysseus-loads") ?? 0) + 1;
  sessionStorage.setItem("odysseus-loads", String(loads));
  let check: unknown;
  const worker = Object.assign(new EventTarget(), {
    state: "installing",
    postMessage(message: unknown) {
      check = message;
    },
  });
  const registration = Object.assign(new EventTarget(), { installing: worker });
  const container = Object.assign(new EventTarget(), {
    controller: {} as object | null,
    register: async () => registration,
    takeover() {
      worker.state = "installed";
      worker.dispatchEvent(new Event("statechange"));
      // Exercise the reload guard even if control changes while busy, but
      // only after observing the page's actual readiness request.
      if (!check) throw new Error("Missing worker readiness request");
      container.controller = worker;
      container.dispatchEvent(new Event("controllerchange"));
      return check;
    },
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
  Object.assign(window, { __worker: container, __loads: loads });
}

export type ApprovalInput = {
  type: string;
  target: string | null;
  at: number;
  node: number | null;
  connected: boolean;
  y: number | null;
};
type ApprovalFrame = {
  event: "framesent" | "framereceived";
  socket: number;
  at: number;
  frame: ClientMessage | ServerMessage;
};
type ProfileRead = { path: string; status?: number; body?: string; failure?: string };
export type Device = {
  profileReads: ProfileRead[];
  context: BrowserContext;
  page: Page;
  dialogs: string[];
  sockets: string[];
  approvals: ApprovalFrame[];
};
/**
 * Without composer files: the real host's hello reaches the page without
 * `capabilities.composerFiles` and `attachmentLimits`, as an older host's
 * would (design §9, "new client, old host"). The client then keeps D52's
 * tab-only staged-track path, which the cases that prove it (#1112, #1150)
 * need; on a host with composer files a track is a draft-bound original
 * instead (#3155). Without the combined command, a message's snapshot
 * still takes the separate draft PUT path, including transient retries.
 */
export async function withoutHostCapability(
  context: BrowserContext,
  capability: "composerFiles" | "draftSaveAndSend",
) {
  await context.routeWebSocket(`${origin.replace("http", "ws")}/**`, (socket) => {
    const host = socket.connectToServer();
    host.onMessage((message) => {
      if (typeof message === "string" && message.includes('"server_hello"')) {
        const frame = JSON.parse(message) as Record<string, unknown> & {
          type: string;
          capabilities?: Record<string, boolean>;
        };
        if (frame.type === "server_hello") {
          if (capability === "composerFiles") delete frame.attachmentLimits;
          if (frame.capabilities) delete frame.capabilities[capability];
          socket.send(JSON.stringify(frame));
          return;
        }
      }
      socket.send(message);
    });
  });
}

export async function device(
  run: Run,
  opts: {
    clock?: boolean;
    update?: boolean;
    legacyHost?: boolean;
    /** Runs before the page exists, for a test that stands between its socket and the host. */
    prepare?: (context: BrowserContext) => Promise<void>;
  } = {},
): Promise<Device> {
  const owner = fixture!;
  const context = await browser!.newContext(run.options).catch((error) => {
    owner.hook.report("newContext", "rejected", {
      caseNumber: owner.caseNumber,
      connected: browser?.isConnected(),
      listener: !!owner.get(),
    });
    throw error;
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  if (opts.legacyHost) await withoutHostCapability(context, "composerFiles");
  await opts.prepare?.(context);
  // The whole app applies the root's stored theme to the document, so the
  // run's theme is stored under the fixture root's prefix before it loads.
  await context.addInitScript((theme) => {
    localStorage.setItem("odysseus-parallel:brain-theme", theme);
  }, run.theme);
  if (opts.update) await context.addInitScript(waitingWorker);
  const page = await context.newPage();
  // A page clock the test can move forward; it runs in real time otherwise.
  if (opts.clock) await page.clock.install();
  const dialogs: string[] = [];
  // Every socket the page opens, so a reconnect is observed rather than inferred.
  const sockets: string[] = [];
  const approvals: ApprovalFrame[] = [];
  // Keep bounded evidence for a composer that never reaches admitted Send.
  // Successful later runs cannot explain a missing response in an earlier run.
  const profileReads: ProfileRead[] = [];
  const rememberProfile = (read: ProfileRead) => {
    profileReads.push(read);
    if (profileReads.length > 8) profileReads.shift();
  };
  page.on("response", async (response) => {
    const path = new URL(response.url()).pathname;
    if (path.endsWith("/profile"))
      rememberProfile({
        path,
        status: response.status(),
        body: (await response.text().catch((error) => String(error))).slice(0, 4096),
      });
  });
  page.on("requestfailed", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/profile")) rememberProfile({ path, failure: request.failure()?.errorText });
  });
  page.on("websocket", (ws) => {
    const socket = sockets.push(ws.url()) - 1;
    const record = (event: ApprovalFrame["event"], payload: string | Buffer) => {
      const frame = JSON.parse(String(payload)) as ClientMessage | ServerMessage;
      if (
        [
          "server_hello",
          "session_info",
          "tool_approval_request",
          "ask_user_request",
          "ask_user_list_request",
          "ask_user_rank_request",
          "ask_user_form_request",
          "tool_approval",
          "tool_denial",
          "tool_resolution",
          "tool_result",
          "result",
          "error",
          "session_history",
          "session_resume",
          "status",
        ].includes(frame.type)
      )
        approvals.push({ event, socket, at: Date.now(), frame });
    };
    ws.on("framesent", ({ payload }) => record("framesent", payload));
    ws.on("framereceived", ({ payload }) => record("framereceived", payload));
  });
  // A tap may return without a click. Capture its input events before page
  // load, without adding a synchronization point before the action (#1217).
  await page.addInitScript(() => {
    const events: ApprovalInput[] = [];
    const nodes = new WeakMap<Element, number>();
    let sequence = 0;
    Object.assign(window, { __approvalTouches: events });
    for (const type of ["pointerdown", "pointerup", "touchstart", "touchend", "click"])
      document.addEventListener(
        type,
        (event) => {
          const target = event.target instanceof Element ? event.target : null;
          if (
            target &&
            (target.closest("[data-approval-card]") ||
              /^(Allow|Deny|Always allow)$/.test(
                target.closest('button, [role="button"]')?.textContent?.trim() ?? "",
              ))
          ) {
            const control = target.closest('button, [role="button"]') ?? target;
            if (!nodes.has(control)) nodes.set(control, ++sequence);
            events.push({
              type,
              target: control.textContent,
              at: Date.now(),
              node: nodes.get(control)!,
              connected: control.isConnected,
              y: control.getBoundingClientRect().y,
            });
          }
        },
        true,
      );
  });
  // A native confirm, alert or prompt is recorded and refused: none may
  // appear. A leave confirmation is recorded by its type, and refused too:
  // the page stays (#1150).
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type() === "beforeunload" ? "beforeunload" : dialog.message());
    void dialog.dismiss();
  });
  await page.goto(opts.update ? `${origin}/?update` : origin);
  await until(page, "p?.connected() && p.draftsSupported() === true");
  expect(
    await page.evaluate(() => document.documentElement.dataset.theme),
    "the run's theme is the one drawn",
  ).toBe(run.theme);
  return { context, page, dialogs, sockets, approvals, profileReads };
}

/** A real tap under a coarse pointer, a real click otherwise; Playwright waits until the control is at rest (#992). */
export async function press(run: Run, target: Locator) {
  await target.waitFor({ state: "visible" });
  if (run.options.hasTouch) await target.tap();
  else await target.click();
}
export const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).first();
export const composer = (page: Page) => page.locator("textarea[data-composer]");
/** No modal of the app's own asks anything either. */
export const confirmations = (page: Page) => page.locator('[role="alertdialog"]').count();

/** The host upload control owns connectivity only until its original ready-chip wait finishes. */
export async function withTrackOnline(page: Page, run: () => Promise<void>) {
  let uploadRequests = 0;
  const recordUpload = (request: BrowserRequest) => {
    if (new URL(request.url()).pathname.endsWith("/track-upload")) uploadRequests++;
  };
  const original = await page.evaluate(() => {
    const previous = Object.getOwnPropertyDescriptor(navigator, "onLine");
    const online = navigator.onLine;
    Object.assign(window, {
      __restoreTrackOnline: () => {
        if (previous) Object.defineProperty(navigator, "onLine", previous);
        else Reflect.deleteProperty(navigator, "onLine");
        window.dispatchEvent(new Event(online ? "online" : "offline"));
        const restored = Object.getOwnPropertyDescriptor(navigator, "onLine");
        const same = previous
          ? restored !== undefined &&
            Object.keys(restored).length === Object.keys(previous).length &&
            Object.entries(previous).every(
              ([key, value]) => restored[key as keyof PropertyDescriptor] === value,
            )
          : restored === undefined;
        Reflect.deleteProperty(window, "__restoreTrackOnline");
        return { same, online: navigator.onLine };
      },
    });
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
    window.dispatchEvent(new Event("online"));
    return online;
  });
  page.on("request", recordUpload);
  try {
    await run();
  } catch (error) {
    console.error(
      "STAGED_TRACK_UPLOAD",
      JSON.stringify({
        uploadRequests,
        ...(await page.evaluate(() => ({
          online: navigator.onLine,
          chips: [...document.querySelectorAll("[data-track-chip]")].map((chip) =>
            chip.getAttribute("aria-label"),
          ),
        }))),
      }),
    );
    throw error;
  } finally {
    page.off("request", recordUpload);
    const restored = await page.evaluate(() =>
      (
        window as unknown as { __restoreTrackOnline(): { same: boolean; online: boolean } }
      ).__restoreTrackOnline(),
    );
    expect(restored.same, "the complete connectivity descriptor is restored").toBe(true);
    expect(restored.online, "the following connectivity sentinel inherits the browser").toBe(
      original,
    );
  }
}

/** New chat from where the width draws it: the overlay disc below 1280, the pane's New conversation from 1280. */
export async function newChat(run: Run, page: Page) {
  await press(run, button(page, wide(run) ? "New conversation" : "New chat"));
  await until(page, "p.activeSessionId() === null");
}

/** Sends what the composer holds, with the keyboard's Enter (or the send button on a phone). */
export async function send(run: Run, page: Page, text: string) {
  await composer(page).fill(text);
  await page.waitForFunction(() => {
    const send = document.querySelector('[role="button"][aria-label="Send"]');
    // An admitted streaming session still accepts Enter while showing Stop.
    return (
      (send !== null && send.getAttribute("aria-disabled") !== "true") ||
      document.querySelector('[role="button"][aria-label="Stop generating"]') !== null
    );
  });
  if (phone(run)) await press(run, button(page, "Send"));
  else await composer(page).press("Enter");
}

/** Where a session's tracker is drawn: the left half of the row below 1280, the pane's Working group from 1280. */
export function trackerControl(run: Run, page: Page, sessionId: string) {
  return wide(run)
    ? page.locator(
        `section[data-sessions-pane] [data-working-row][data-session="${sessionId}"] [role="button"]`,
      )
    : page.locator(
        `[data-row-half="left"] [data-session-strip] [data-session="${sessionId}"] [role="button"]`,
      );
}
/** The trackers drawn now, as session ids, in order. */
export async function drawn(run: Run, page: Page) {
  const sel = wide(run)
    ? "section[data-sessions-pane] [data-working-row]"
    : '[data-row-half="left"] [data-session-strip] [data-session]';
  return page
    .locator(sel)
    .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.session!));
}
/** Opens a session's tracker by pressing it where it is drawn, through the summary's sheet when it is folded there. */
export async function openTracker(run: Run, page: Page, sessionId: string) {
  const direct = trackerControl(run, page, sessionId);
  if (await direct.count()) return press(run, direct.first());
  await press(run, page.locator('[data-row-half="left"] [data-strip-summary]').first());
  await press(
    run,
    page.locator(`[data-working-sheet] [data-session="${sessionId}"] [role="button"]`).first(),
  );
}
/** Opens a session through the Sessions destination's own row: the drawer below 1280, the pane from 1280. */
export async function openFromSessions(run: Run, page: Page, sessionId: string) {
  if (!wide(run))
    await press(
      run,
      page
        .getByRole("tab", { name: /^Sessions/ })
        .locator("visible=true")
        .first(),
    );
  await press(
    run,
    page
      .locator(
        `[data-session-row][data-session="${sessionId}"] [data-session-main] [role="button"], [data-working-row][data-session="${sessionId}"] [role="button"]`,
      )
      .locator("visible=true")
      .first(),
  );
  await until(page, `p.activeSessionId() === ${JSON.stringify(sessionId)}`);
}

/**
 * The reader scrolls the transcript up: Chromium's own scroll gesture, by
 * touch under a coarse pointer and by mouse wheel otherwise, through the
 * input pipeline rather than a scrollTop write.
 *
 * Each swipe's finger comes to rest before it lifts, so the gesture leaves
 * no fling behind. The events carry their own times, so the rest does not
 * depend on how fast they are dispatched. A fling still moving the
 * transcript would decide the next press instead: a tap that lands on a
 * fling only stops it, and Chromium swallows that tap as a phone does, so
 * "Scroll to latest" would never be pressed (#3377).
 */
export async function scrollUp(run: Run, page: Page) {
  // The transcript's scroller, as it is drawn: the gesture starts at its middle.
  const box = await page.locator("[data-reading-column]").evaluate((el) => {
    const r = el.parentElement!.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const cdp = await page.context().newCDPSession(page);
  try {
    if (!run.options.hasTouch) {
      await cdp.send("Input.synthesizeScrollGesture", {
        x: Math.round(box.x),
        y: Math.round(box.y),
        yDistance: 4000,
        speed: 6000,
        gestureSourceType: "mouse",
      });
      return;
    }
    // A finger dragging the transcript down, a few times: a move every
    // 16ms, then held still for 200ms before it lifts. The times end no
    // later than now, so the next real tap is never older than this swipe.
    const swipes = 3,
      steps = 12,
      moveMs = 16,
      restMs = 200;
    let at = Date.now() - swipes * ((steps + 1) * moveMs + restMs);
    const touch = (
      type: "touchStart" | "touchMove" | "touchEnd",
      touchPoints: Array<{ x: number; y: number }>,
      afterMs: number,
    ) => {
      at += afterMs;
      return cdp.send("Input.dispatchTouchEvent", { type, touchPoints, timestamp: at / 1000 });
    };
    for (let swipe = 0; swipe < swipes; swipe++) {
      const x = Math.round(box.x);
      let y = Math.round(box.y - 120);
      await touch("touchStart", [{ x, y }], moveMs);
      for (let step = 0; step < steps; step++) {
        y += 20;
        await touch("touchMove", [{ x, y }], moveMs);
      }
      await touch("touchEnd", [], restMs);
    }
  } finally {
    await cdp.detach();
  }
}

/** No session reads done while its work is unfinished or unknown: the pill's word and the probe's state. */
export async function neverDone(run: Run, page: Page, sessionIds: string[]) {
  const views = await probe(page, (p) => p.views());
  for (const id of sessionIds) {
    const v = views.find((x) => x.sessionId === id);
    expect(v?.state, `${id} is not done`).not.toBe("done");
  }
  const words = await page
    .locator(
      wide(run)
        ? "section[data-sessions-pane] [data-working-row] [role=button]"
        : '[data-row-half="left"] [data-session-strip] [role="button"]',
    )
    .evaluateAll((els) => els.map((el) => el.getAttribute("aria-label") ?? ""));
  for (const id of sessionIds) {
    const title = titles.get(id)!;
    for (const w of words.filter((x) => x.startsWith(title)))
      expect(w, `${title}'s pill`).not.toMatch(/, done/);
  }
}

// Staged tracks live in this tab only (#1150): while any view holds one, a
// manual reload asks Chromium's own leave confirmation; once the last is sent
// or removed it does not, and a waiting update reloads once without asking.
// Chromium draws its own words, so the test reads the dialog's type. Under
// Playwright's control Chromium 152 asks even before any gesture; a user's
// browser also needs one (sticky activation), which this harness cannot show,
// so every cell presses something first, as a user would have.
export const leaveRuns: Run[] = [
  {
    name: "320 phone, dark, coarse pointer, reduced motion",
    theme: "dark",
    options: {
      viewport: { width: 320, height: 720 },
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    },
  },
  {
    name: "1280 desktop, light, fine pointer",
    theme: "light",
    options: { viewport: { width: 1280, height: 800 } },
  },
];
