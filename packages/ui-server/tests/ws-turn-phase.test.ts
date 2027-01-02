/**
 * What the host is doing with a turn, as its clients hear it (#4311): the
 * typed `phase` on `status` frames, once as each phase starts, for a new chat
 * and a known one, and never anything a backend claims.
 */
import { afterEach, expect, test } from "bun:test";
import type { BackendBridge, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import type { TurnJournal } from "../src/brain/turn-journal";
import { createUiDb } from "../src/db/client";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { makeFakeBackend } from "./helpers/fake-backend";
import { hostBrain } from "./helpers/host-brain";
import { testPrincipal } from "./helpers/principal";

const SESSION = "sess-ithaca";

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

type Turn = (req: StartTurnRequest & { bridge: BackendBridge }) => Promise<void> | void;

/** A host whose backend runs `turn` between naming the session and its own idle and result. */
async function setup(turn: Turn = () => {}, journal?: Partial<TurnJournal>) {
  const db = createUiDb(":memory:");
  let turns = 0;
  const backend = makeFakeBackend({
    id: "fake",
    startTurn: async (req) => {
      req.bridge.emit({ type: "session_info", sessionId: SESSION, isNew: turns++ === 0 });
      req.startupTiming?.received();
      await turn(req as never);
      // Every later model request of the turn reports itself the same way.
      req.startupTiming?.received();
      req.bridge.emit({ type: "text_delta", sessionId: SESSION, text: "Ithaca by morning." });
      req.bridge.emit({ type: "status", status: "idle", sessionId: SESSION });
      req.bridge.emit({
        type: "result",
        sessionId: SESSION,
        outcome: "success",
        durationMs: 1,
        numTurns: 1,
        isError: false,
      });
    },
  });
  const store = createActivityStore(db);
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    activity: { store, stream: createActivityStream(store) },
    ...(journal
      ? {
          journal: {
            isHeld: () => false,
            idle: async () => {},
            observe: async () => {},
            toolStarted() {},
            toolEnded: async () => {},
            summary: () => ({ state: "unknown" }),
            bindSession: async () => {},
            finish: async () => {},
            ...journal,
          } as unknown as TurnJournal,
        }
      : {}),
  });
  cleanup = () => {
    host.close();
    db.close();
  };
  const handlers = createWsHandlers(host, testPrincipal());
  const frames: any[] = [];
  const ws = { send: (data: string) => frames.push(JSON.parse(data)) } as WSContext;
  await handlers.onOpen(undefined as never, ws);
  return {
    frames,
    send: (text: string, requestId: string, sessionId?: string) =>
      handlers.onMessage(
        {
          data: JSON.stringify({
            type: "chat_message",
            text,
            requestId,
            ...(sessionId ? { sessionId } : {}),
          }),
        } as MessageEvent,
        ws,
      ),
    cancel: () =>
      handlers.onMessage(
        { data: JSON.stringify({ type: "cancel", sessionId: SESSION }) } as MessageEvent,
        ws,
      ),
    idles: () => frames.filter((f) => f.type === "status" && f.status === "idle" && f.turnId),
  };
}

/** The turn's frames that matter here, in order, by the shortest name for each. */
const story = (frames: any[]) =>
  frames.flatMap((f) =>
    f.phase !== undefined
      ? [f.phase]
      : f.type === "status" && f.status === "idle" && f.turnId
        ? [f.hostTurnComplete ? "host idle" : "backend idle"]
        : ["session_info", "tool_result", "text_delta", "result"].includes(f.type)
          ? [f.type]
          : [],
  );

const COMPLETE = [
  "preparing",
  "starting",
  "session_info",
  "model",
  "text_delta",
  "backend idle",
  "finishing",
  "result",
  "host idle",
];

test("a new chat and a known one hear each phase once, in order", async () => {
  const t = await setup();
  t.send("Chart the way home", "req-first");
  await until(() => t.idles().length === 2);
  expect(story(t.frames)).toEqual(COMPLETE);

  // The new chat has no session yet: its first phases name the request instead.
  const [preparing, starting] = t.frames.filter((f) => f.phase);
  expect(preparing).toEqual({
    type: "status",
    status: "thinking",
    phase: "preparing",
    requestId: "req-first",
  });
  expect(starting).toMatchObject({ requestId: "req-first", turnId: expect.any(String) });
  expect(starting.sessionId).toBeUndefined();

  const before = t.frames.length;
  t.send("And past Scylla", "req-second", SESSION);
  await until(() => t.idles().length === 4);
  const second = t.frames.slice(before);
  expect(story(second)).toEqual(COMPLETE);
  for (const frame of second.filter((f) => f.phase)) {
    expect(frame).toMatchObject({ sessionId: SESSION, requestId: "req-second" });
    expect(parseServerMessage(JSON.stringify(frame))).toMatchObject({
      ok: true,
      message: { phase: frame.phase },
    });
  }
});

test("a queued follow-up hears its own phases when its turn starts", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const t = await setup(() => held);
  t.send("Chart the way home", "req-first");
  await until(() => t.frames.some((f) => f.phase === "model"));
  t.send("And past Scylla", "req-second", SESSION);
  await until(() => t.frames.some((f) => f.status === "queued"));
  expect(t.frames.filter((f) => f.phase === "preparing")).toHaveLength(1);
  release();
  await until(() => t.idles().length === 4);
  const own = t.frames.filter((f) => f.phase && f.requestId === "req-second");
  expect(own.map((f) => f.phase)).toEqual(["preparing", "starting", "model", "finishing"]);
  expect(new Set(own.map((f) => f.turnId)).size, "one turn").toBe(1);
});

test("a tool result is recorded, then the model works again; results together record once", async () => {
  const settle = new Map<string, () => void>();
  const t = await setup(
    async ({ bridge }) => {
      for (const toolUseId of ["loom", "oar"])
        bridge.emit({ type: "tool_result", toolUseId, output: "done", isError: false });
      await until(() => settle.size === 2);
      settle.get("loom")!();
      await Promise.resolve();
      expect(t.frames.filter((f) => f.phase === "model")).toHaveLength(1);
      settle.get("oar")!();
      await until(() => t.frames.filter((f) => f.phase === "model").length === 2);
    },
    { toolEnded: (_turn, id) => new Promise<void>((resolve) => settle.set(id, resolve)) },
  );
  t.send("Mend the loom and the oar", "req-first");
  await until(() => t.idles().length === 2);
  expect(story(t.frames)).toEqual([
    "preparing",
    "starting",
    "session_info",
    "model",
    "tool_result",
    "tool_result",
    "recording",
    "model",
    "text_delta",
    "backend idle",
    "finishing",
    "result",
    "host idle",
  ]);
});

test("a tool result with nothing to record says nothing", async () => {
  const t = await setup(
    async ({ bridge }) => {
      bridge.emit({ type: "tool_result", toolUseId: "loom", output: "seen", isError: false });
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
    { toolEnded: async () => {} },
  );
  t.send("Look at the loom", "req-first");
  await until(() => t.idles().length === 2);
  expect(story(t.frames)).toEqual(COMPLETE.toSpliced(4, 0, "tool_result"));
});

test("a backend cannot name a phase, and one that works on after its idle finishes again", async () => {
  const t = await setup(({ bridge }) => {
    bridge.emit({ type: "status", status: "thinking", phase: "finishing", detail: "Weaving" });
    bridge.emit({ type: "status", status: "idle", sessionId: SESSION });
    bridge.emit({ type: "status", status: "idle", sessionId: SESSION });
  });
  t.send("Chart the way home", "req-first");
  await until(() => t.idles().length === 4);
  const claimed = t.frames.find((f) => f.detail === "Weaving");
  expect(claimed).toBeDefined();
  expect("phase" in claimed).toBe(false);
  expect(story(t.frames).slice(4)).toEqual([
    "backend idle",
    "finishing",
    "backend idle",
    "text_delta",
    "backend idle",
    "finishing",
    "result",
    "host idle",
  ]);
});

test("a cancelled turn is not finishing", async () => {
  // This backend still reports itself idle, as if its answer were complete.
  const t = await setup(
    ({ signal }) =>
      new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
  );
  t.send("Chart the way home", "req-first");
  await until(() => t.frames.some((f) => f.phase === "model"));
  t.cancel();
  await until(() => t.idles().length === 2);
  expect(story(t.frames)).not.toContain("finishing");
});
