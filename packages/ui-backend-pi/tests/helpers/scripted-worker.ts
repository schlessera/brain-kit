/** A pipe peer for openPiWorkerSession. Only process creation is replaced. */
import { afterEach, expect, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { createWorkerFileObserver } from "@schlessera/brain-host-runtime";
import * as host from "@schlessera/brain-host-runtime/internal";
import {
  BackendRequestError,
  type AgentBackend,
  type PermissionDecision,
} from "@schlessera/brain-ui-sdk/server";
import { createBrainAccess } from "../../src/brain-access.js";
import type { CreatePiBackendOptions, SessionEnv } from "../../src/backend-options.js";
import { createSessionResources } from "../../src/session-resources.js";
import * as workerSession from "../../src/worker-session.js";
import { createWorkerToolBindings, type WorkerRequest } from "../../src/worker-tools.js";
import { sendPipe, type PiWorkerMessage } from "../../src/worker-protocol.js";
import { beforePiCall } from "./permission-rpc.js";

type Init = {
  sandboxNote: string;
  governed?: boolean;
  sharedLock?: boolean;
  sessionId: string;
  backend: CreatePiBackendOptions;
  env: SessionEnv;
  entries?: unknown[];
  resume: boolean;
};
interface Prompt {
  init: Init;
  text: string;
  options?: { images?: unknown[]; streamingBehavior?: string };
  signal: AbortSignal;
  thinkingLevel?: string;
  event(value: unknown): void;
  snapshot(): void;
  request: WorkerRequest;
}
export interface WorkerScript {
  error?: string;
  launch?(): Promise<void>;
  ready?(
    init: Init,
    request: WorkerRequest,
  ): void | Partial<
    Pick<Extract<PiWorkerMessage, { type: "ready" }>, "cost" | "model" | "thinkingLevel" | "levels">
  >;
  prompt?(turn: Prompt): Promise<number | void> | void;
  followUp?(text: string, options: Prompt["options"]): void;
  stop?(): void | Promise<void>;
}

export function scriptedWorkerPeer(script: WorkerScript) {
  const stdout = new PassThrough(),
    stderr = new PassThrough();
  const exited = Promise.withResolvers<number>();
  const controller = new AbortController();
  const pending = new Map<number, PromiseWithResolvers<unknown>>();
  let next = 0,
    init: Init,
    thinkingLevel: string | undefined;
  const send = (value: unknown) => sendPipe(stdout, value);
  const request: WorkerRequest = (method, toolName, toolCallId, input) => {
    const answer = Promise.withResolvers<unknown>();
    pending.set(++next, answer);
    send({ type: "rpc", id: next, method, toolName, toolCallId, input });
    return answer.promise;
  };
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      const msg = JSON.parse(String(chunk));
      switch (msg.type) {
        case "init": {
          init = msg;
          const ready = script.ready?.(init, request);
          thinkingLevel = ready?.thinkingLevel;
          send({
            type: "ready",
            sessionId: init.sessionId,
            append: "The voyage",
            levels: [],
            cost: 0,
            ...ready,
          });
          break;
        }
        case "thinking":
          thinkingLevel = msg.level;
          break;
        case "answer": {
          const answer = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) answer.reject(new Error(msg.error));
          else answer.resolve(msg.value);
          break;
        }
        case "abort":
          controller.abort();
          break;
        case "followUp":
          script.followUp?.(msg.text, msg.options);
          break;
        case "prompt": {
          const snapshot = () => {
            const prior = init.entries ?? [
              {
                type: "session",
                version: 3,
                id: init.sessionId,
                cwd: init.backend.brainPath,
                timestamp: "2026-07-12T00:00:00.000Z",
              },
            ];
            send({
              type: "snapshot",
              entries: [
                ...prior,
                {
                  type: "message",
                  id: "turn-" + prior.length,
                  parentId: prior.length > 1 ? (prior.at(-1) as { id: string }).id : null,
                  timestamp: "2026-07-12T00:00:00.000Z",
                  message: { role: "user", content: msg.text, timestamp: 0 },
                },
              ],
            });
          };
          // Keep the input pipe free for answers, cancellation and follow-up.
          void Promise.resolve()
            .then(() =>
              script.prompt?.({
                init,
                text: msg.text,
                options: msg.options,
                signal: controller.signal,
                request,
                thinkingLevel,
                snapshot,
                event: (event) => send({ type: "event", event }),
              }),
            )
            .then(
              (cost) => send({ type: "done", cost: cost ?? 0, error: script.error }),
              (error) => send({ type: "done", cost: 0, error: error.message }),
            );
          break;
        }
        default:
          throw new Error("Unrecognized Pi host message " + msg.type);
      }
      callback();
    },
  });
  const kill = () => {
    if (stdout.writableEnded) return;
    const stopped = script.stop?.();
    controller.abort();
    stdout.end();
    stderr.end();
    if (stopped) void stopped.then(() => exited.resolve(0), exited.reject);
    else exited.resolve(0);
  };
  return {
    stdin,
    stdout,
    stderr,
    exited: exited.promise,
    kill,
    limitReport: () => ({ hits: [], fatal: false }),
    released: async () => {},
  } as unknown as host.LaunchedWorker;
}

/** Register hooks in the calling test file. Multiple apps may run in a single test. */
export function scriptedWorkers() {
  type Script = WorkerScript & { onDispose?(sessionId: string, resume: boolean): void };
  const scripts = new Map<string, Script>();
  let restore: (() => void) | undefined;
  let restoreObserver: (() => void) | undefined;
  afterEach(() => {
    restoreObserver?.();
    restoreObserver = undefined;
    restore?.();
    restore = undefined;
    scripts.clear();
  });
  return (brainPath: string, script: Script) => {
    // prompt() stops the child before the pool disposes the host session.
    // Observe the real session returned by the handshake, keeping both calls intact.
    if (script.onDispose && !restoreObserver) {
      const open = workerSession.openPiWorkerSession;
      const observer = spyOn(workerSession, "openPiWorkerSession").mockImplementation(
        async (...args) => {
          const entry = await open(...args);
          const onDispose = scripts.get(args[0].brainPath)?.onDispose;
          if (onDispose) {
            const { session } = entry;
            const dispose = session.dispose.bind(session);
            session.dispose = () => {
              try {
                onDispose(session.sessionId, args[4] !== undefined);
              } finally {
                dispose();
              }
            };
          }
          return entry;
        },
      );
      restoreObserver = () => observer.mockRestore();
    }
    if (!restore) {
      const state = mkdtempSync(join(tmpdir(), "ithaca-worker-"));
      const previous = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = join(state, "agent");
      const probe = spyOn(host.workerHostBoundary, "probe").mockReturnValue({ ok: true });
      const launchWorker = host.launchAgentWorkerAsync;
      const entry = Bun.resolveSync("../../src/worker-entry", import.meta.dir);
      const launch = spyOn(host, "launchAgentWorkerAsync").mockImplementation(async (options) => {
        if (!options.command.includes(entry)) return launchWorker(options);
        const current = scripts.get(options.brainPath);
        if (!current) throw new Error("Unexpected worker launch");
        await current.launch?.();
        const brain = options.brainPath;
        return Object.assign(scriptedWorkerPeer(current), {
          observeFile: createWorkerFileObserver({
            brain,
            configurationRoot: brain,
            areas: [],
          }),
        });
      });
      restore = () => {
        launch.mockRestore();
        probe.mockRestore();
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(state, { recursive: true, force: true });
      };
    }
    const sessionDir = join(process.env.PI_CODING_AGENT_DIR!, "..", "sessions-" + scripts.size);
    mkdirSync(sessionDir, { recursive: true });
    scripts.set(brainPath, script);
    return { brainPath, sessionDir };
  };
}

/** A retained, disposed session would reject inside the worker instead of at the pool lookup. */
export async function expectNoRunningTurn(backend: AgentBackend, sessionId: string, phase: string) {
  expect(sessionId, phase).toBeTruthy();
  const followUp = backend.followUp!({ sessionId, prompt: "Ithaca" });
  await expect(followUp, phase).rejects.toThrow(
    `No running turn for session ${sessionId} to deliver a follow-up to.`,
  );
  await expect(followUp, phase).rejects.toBeInstanceOf(BackendRequestError);
}

export function textDelta(delta: string) {
  return { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } };
}

export const emptyUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function workerTools({ init, request, signal }: Prompt) {
  const bindings = createWorkerToolBindings(request, init);
  const toolkit = createSessionResources({
    backend: init.backend,
    brain: createBrainAccess(init.backend.brainPath),
    ...bindings.resources,
    loadExtensions: false,
  }).buildToolkit(init.env.caps);
  const { tools } = bindings.attach(toolkit, init.env.caps, signal);
  const admit = beforePiCall(
    (name, id, input) => request("permission", name, id, input) as Promise<PermissionDecision>,
  );
  return {
    tools,
    admit,
    async execute(name: string, id: string, input: Record<string, unknown>) {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error("Missing registered worker tool " + name);
      const refusal = await admit({ toolName: name, toolCallId: id, input });
      if (refusal?.block) throw new Error(refusal.reason);
      return tool.execute(id, input, signal, undefined, {} as never);
    },
  };
}
