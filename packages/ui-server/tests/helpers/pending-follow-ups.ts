/**
 * A chat with pending follow-ups, through the real host, run loop and socket
 * handlers, for the tests of what their reader may still change (#6569,
 * #6571). Every wait of the host runs on a controlled clock.
 */
import { vi } from "bun:test";
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { createUiDb } from "../../src/db/client";
import type { WSContext } from "../../src/ws/clients";
import { createWsHandlers } from "../../src/ws/connection";
import { WsHost } from "../../src/ws/host";
import { createSessionCatalog } from "../../src/ws/session-catalog";
import { until as untilReal } from "../../../../tests/helpers/until";
import { makeFakeBackend } from "./fake-backend";
import { testPrincipal } from "./principal";
import { hostBrain } from "./host-brain";

export const SESSION = "sess-ithaca";
export const CAPABLE = { followUpQueue: true, followUpActions: true };
export const WINDS = ["req-winds", "Ask Aeolus about the winds"] as const;
export const BAG = ["req-bag", "Keep the bag of winds shut"] as const;
export const CYCLOPES = ["req-cyclopes", "Steer clear of the Cyclopes"] as const;

/**
 * Real time, for waits on the host: the test holds every timer and every clock
 * it could read, and a bounded wait on memory is not one of them.
 */
let turns = 0;
const cell = new Int32Array(new SharedArrayBuffer(4));
async function nextTurn(): Promise<void> {
  turns++;
  await Atomics.waitAsync(cell, 0, 0, 1).value;
}
const clock = { now: () => turns, sleep: nextTurn };
export const until = (predicate: () => boolean, what?: string) =>
  untilReal(predicate, what, undefined, { clock });
/** Long enough for a turn that was going to start to have started. */
export async function settle() {
  for (let i = 0; i < 25; i++) await nextTurn();
}

let cleanup: (() => void) | null = null;
/** For `afterEach`: end every turn, and close the host and its database. */
export function closeFollowUps(): void {
  cleanup?.();
  cleanup = null;
  vi.useRealTimers();
}

/** Every turn names the session and then waits until the test finishes it. */
export function setup(options: { label?: (text: string) => Promise<string | null> } = {}) {
  vi.useFakeTimers({ now: Date.parse("2026-07-12T09:00:00Z") });
  const db = createUiDb(":memory:");
  const finishers: Array<() => void> = [];
  const prompts: string[] = [];
  const backend = makeFakeBackend({
    id: "fake",
    startTurn: async ({ bridge, prompt, signal }) => {
      prompts.push(prompt);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: prompts.length === 1 });
      await new Promise<void>((resolve) => {
        finishers.push(resolve);
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      bridge.emit({
        type: "result",
        sessionId: SESSION,
        outcome: "success",
        durationMs: 1,
        numTurns: 1,
        isError: false,
      });
    },
  });
  const { label } = options;
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    ...(label ? { labeller: { enabled: true, label: (_item, text) => label(text) } } : {}),
  });
  cleanup = () => {
    for (const finish of finishers) finish();
    host.close();
    db.close();
  };
  /** The last queue report each client was sent. */
  const reports: Array<() => any> = [];
  async function connect(capabilities?: Record<string, boolean>, principalId?: string) {
    const handlers = createWsHandlers(host, testPrincipal(principalId));
    const sent: string[] = [];
    const ws = { send: (d: string) => sent.push(d) } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    /** The host handles a frame a moment after it arrives. */
    const send = async (f: Record<string, unknown>) => {
      handlers.onMessage({ data: JSON.stringify(f) } as MessageEvent, ws);
      await nextTurn();
    };
    if (capabilities) await send({ type: "client_hello", protocolRev: 5, capabilities });
    const frames = (type: string): any[] =>
      sent.map((x) => JSON.parse(x)).filter((f) => f.type === type);
    await until(() => frames("server_hello").length === 1, "the server's hello");
    const queue = () => frames("session_queue").at(-1);
    reports.push(queue);
    const close = () => handlers.onClose({ code: 1000 } as CloseEvent, ws);
    return { send, sent, frames, queue, close };
  }
  type Client = Awaited<ReturnType<typeof connect>>;
  const slot = () => host.coordinator.bySession.get(SESSION)!;
  /** One edit of one follow-up by one client: its frames, with the ids filled in. */
  const edit = (client: Client, requestId: string, editId = `edit-${requestId}`) => {
    const entry = slot().queue.find((queued) => queued.requestId === requestId)!;
    const name = { sessionId: SESSION, followUpId: entry.followUpId!, editId };
    const texts = () => client.frames("follow_up_text").filter((f) => f.editId === editId);
    return {
      entry,
      name,
      hold: (textVersion?: number) =>
        client.send({
          type: "follow_up_hold",
          ...name,
          ...(textVersion === undefined ? {} : { textVersion }),
        }),
      save: (text: string, textVersion = 0) =>
        client.send({ type: "follow_up_replace", ...name, textVersion, text }),
      release: () => client.send({ type: "follow_up_release", ...name }),
      texts,
      refusals: () =>
        client
          .frames("follow_up_refused")
          .filter((f) => f.editId === editId)
          .map((f) => [f.action, f.code]),
    };
  };
  /** Start the chat's first turn, with `messages` waiting behind it. */
  async function pending(client: Client, ...messages: (readonly [string, string])[]) {
    await client.send({ type: "chat_message", text: "Chart the way home", requestId: "req-first" });
    await until(() => finishers.length === 1 && host.coordinator.bySession.has(SESSION));
    for (const [requestId, text] of messages)
      await client.send({ type: "chat_message", text, sessionId: SESSION, requestId });
    await until(() => slot().queue.length === messages.length, "the messages to be queued");
  }
  /** End the running turn, and wait until the queue is reported to wait for an edit. */
  async function endTurnInto(id: string) {
    finishers.at(-1)!();
    await until(
      () => reports.some((report) => report()?.waiting?.id === id),
      "the queue to wait for the edit",
    );
  }
  /** The leases every login's context is held by. */
  const leases = () =>
    [...host.coordinator.authorizationRegistry.values()].reduce((sum, held) => sum + held, 0);
  const finish = () => finishers.at(-1)!();
  return { host, prompts, connect, slot, edit, pending, endTurnInto, finish, leases };
}

export const texts = (report: any) => report.followUps.map((entry: any) => entry.text);
export const pass = (ms: number) => vi.advanceTimersByTime(ms);
