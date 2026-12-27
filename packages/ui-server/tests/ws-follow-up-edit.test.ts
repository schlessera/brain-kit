/**
 * Editing a pending follow-up (#6571), through the real host, run loop and
 * socket handlers. An open edit holds its follow-up and what is queued behind
 * it until the edit is saved, given up or forgotten, and a saved text is the
 * one the agent gets. Every wait runs on a controlled clock.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { FOLLOW_UP_EDIT_HOLD_MS } from "@schlessera/brain-ui-sdk/protocol";
import { MAX_PROMPT_CHARS, parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createUiDb } from "../src/db/client";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost } from "../src/ws/host";
import { QUEUE_MAX_BYTES } from "../src/ws/limits";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { followUpView, type QueuedFollowUp } from "../src/ws/turns";
import { makeFakeBackend } from "./helpers/fake-backend";
import { testAuthorization, testPrincipal } from "./helpers/principal";
import { until as untilReal } from "../../../tests/helpers/until";

const SESSION = "sess-ithaca";
const CAPABLE = { followUpQueue: true, followUpActions: true };
const WINDS = ["req-winds", "Ask Aeolus about the winds"] as const;
const BAG = ["req-bag", "Keep the bag of winds shut"] as const;
const CYCLOPES = ["req-cyclopes", "Steer clear of the Cyclopes"] as const;
const EDITED = "Ask Aeolus about the west wind only";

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
const until = (predicate: () => boolean, what?: string) =>
  untilReal(predicate, what, undefined, { clock });
/** Long enough for a turn that was going to start to have started. */
async function settle() {
  for (let i = 0; i < 25; i++) await nextTurn();
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.useRealTimers();
});

/** Every turn names the session and then waits until the test finishes it. */
function setup(options: { label?: (text: string) => Promise<string | null> } = {}) {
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

const texts = (report: any) => report.followUps.map((entry: any) => entry.text);
const pass = (ms: number) => vi.advanceTimersByTime(ms);

describe("saving an edit", () => {
  test("every client sees the new text, and the agent gets it exactly once", async () => {
    const s = setup();
    const phone = await s.connect(CAPABLE);
    const desk = await s.connect(CAPABLE);
    await s.pending(phone, WINDS, BAG);
    const edit = s.edit(desk, "req-winds");
    const before = desk.queue();
    expect(before.followUps[0].editable).toBe(true);
    expect("textVersion" in before.followUps[0], "never edited").toBe(false);

    await edit.hold();
    expect(edit.texts()).toEqual([
      { type: "follow_up_text", ...edit.name, text: WINDS[1], textVersion: 0 },
    ]);
    await edit.save(EDITED);
    for (const client of [phone, desk]) {
      const report = client.queue();
      expect(texts(report)).toEqual([EDITED, BAG[1]]);
      expect(report.followUps[0]).toEqual({
        ...before.followUps[0],
        text: EDITED,
        textVersion: 1,
      });
      expect(report.edited).toEqual({ id: edit.name.followUpId, editId: edit.name.editId });
      expect(parseServerMessage(JSON.stringify(report)).ok).toBe(true);
    }
    expect(edit.refusals()).toEqual([]);

    s.finish();
    await until(() => s.prompts.length === 2);
    expect(phone.queue().started).toMatchObject({ id: edit.name.followUpId, text: EDITED });
    s.finish();
    await until(() => s.prompts.length === 3);
    expect(s.prompts).toEqual(["Chart the way home", EDITED, BAG[1]]);
  });

  test("a follow-up longer than the report opens with its whole text", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    const long = `${"The crew rows past the Sirens. ".repeat(900)}End.`;
    await s.pending(client, ["req-long", long]);
    expect(client.queue().followUps[0]).toMatchObject({ textTruncated: true, editable: true });
    const edit = s.edit(client, "req-long");
    await edit.hold();
    expect(edit.texts()[0].text).toBe(long);
    const saved = long.replace("End.", "Home.");
    await edit.save(saved);
    s.finish();
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(saved);
  });

  test("a save that arrives before the follow-up is taken wins, though the turn has ended", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS);
    const edit = s.edit(client, "req-winds");
    s.finish();
    await edit.save(EDITED);
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(EDITED);
    expect(edit.refusals()).toEqual([]);
  });

  test("a save that arrives once it is taken is refused, and the turn runs with the old text", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS);
    const edit = s.edit(client, "req-winds");
    const replay = s.host.failureReplay;
    const begin = replay.begin.bind(replay);
    let start!: () => void;
    const held = new Promise<void>((resolve) => (start = resolve));
    replay.begin = async (...args) => {
      await held;
      return begin(...args);
    };
    s.finish();
    await until(() => s.slot().handingOver === edit.entry);
    await edit.save(EDITED);
    await edit.hold();
    await edit.release();
    start();
    await until(() => s.prompts.length === 2);
    await edit.save(EDITED);
    expect(edit.refusals()).toEqual([
      ["replace", "started"],
      ["hold", "started"],
      ["replace", "started"],
    ]);
    expect(s.prompts[1]).toBe(WINDS[1]);
  });

  test("of two edits the second save is refused, and after reading the new text it can be saved", async () => {
    const s = setup();
    const phone = await s.connect(CAPABLE);
    const desk = await s.connect(CAPABLE);
    await s.pending(phone, WINDS);
    const first = s.edit(phone, "req-winds", "edit-phone");
    const second = s.edit(desk, "req-winds", "edit-desk");
    await first.hold();
    await second.hold();
    await first.save(EDITED);
    await second.hold(0);
    await second.save("Ask Aeolus about nothing");
    expect(second.refusals()).toEqual([
      ["hold", "changed"],
      ["replace", "changed"],
    ]);
    expect(texts(desk.queue())).toEqual([EDITED]);
    await second.hold();
    expect(second.texts().at(-1)).toMatchObject({ text: EDITED, textVersion: 1 });
    await second.save("Ask Aeolus about nothing", 1);
    expect(texts(phone.queue())).toEqual(["Ask Aeolus about nothing"]);
    expect(phone.queue().followUps[0].textVersion).toBe(2);
  });

  test("the follow-up keeps its place, its files and the time it was sent", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, BAG);
    await client.send({
      type: "chat_message",
      text: WINDS[1],
      attachments: [{ mediaType: "image/png", data: "aXRoYWNh" }],
      sessionId: SESSION,
      requestId: "req-winds",
    });
    await client.send({
      type: "chat_message",
      text: CYCLOPES[1],
      sessionId: SESSION,
      requestId: "req-3",
    });
    await until(() => s.slot().queue.length === 3);
    const edit = s.edit(client, "req-winds");
    const { text: _text, ...before } = edit.entry;
    pass(60_000);
    await edit.save(EDITED);
    const { text, textVersion, label: _label, edits: _edits, ...after } = edit.entry;
    expect({ text, textVersion }).toEqual({ text: EDITED, textVersion: 1 });
    expect(after as unknown).toEqual(before);
    expect(client.queue().followUps.map((entry: any) => entry.requestId)).toEqual([
      "req-bag",
      "req-winds",
      "req-3",
    ]);
    // Without words it still has a picture to send, as in the composer.
    await edit.save("  ", 1);
    expect(edit.entry.text).toBe("  ");
  });

  test("a text the message rules refuse changes nothing, and says why", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS, BAG);
    const edit = s.edit(client, "req-winds");
    await edit.hold();
    await edit.save(" \n ");
    await edit.save("w".repeat(MAX_PROMPT_CHARS + 1));
    // The other message fills the queue but for a few bytes.
    s.slot().queue[1]!.attachments = [
      { mediaType: "image/png", data: "a".repeat(QUEUE_MAX_BYTES - 100) },
    ];
    await edit.save("w".repeat(200));
    expect(edit.refusals()).toEqual([
      ["replace", "empty"],
      ["replace", "too_long"],
      ["replace", "queue_full"],
    ]);
    expect(edit.entry).toMatchObject({ text: WINDS[1] });
    expect(edit.entry.textVersion).toBeUndefined();
    for (const frame of client.frames("follow_up_refused"))
      expect(parseServerMessage(JSON.stringify(frame)).ok).toBe(true);
    await edit.save("w".repeat(MAX_PROMPT_CHARS));
    expect(edit.refusals(), "still over the queue's budget").toHaveLength(4);
    s.slot().queue[1]!.attachments = [];
    await edit.save("w".repeat(MAX_PROMPT_CHARS));
    expect(edit.entry.text).toHaveLength(MAX_PROMPT_CHARS);
  });

  test("its label is written again from the new text, and a late one of the old text is not used", async () => {
    const answers = new Map<string, (label: string) => void>();
    const s = setup({ label: (text) => new Promise((resolve) => answers.set(text, resolve)) });
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS);
    const edit = s.edit(client, "req-winds");
    await edit.save(EDITED);
    expect([...answers.keys()]).toContain(EDITED);
    answers.get(WINDS[1])!("The winds");
    await settle();
    expect("label" in client.queue().followUps[0]).toBe(false);
    answers.get(EDITED)!("The west wind");
    await until(() => client.queue().followUps[0].label === "The west wind");
    await edit.save("Ask Circe instead", 1);
    expect("label" in client.queue().followUps[0], "until the next one is written").toBe(false);
  });
});

describe("an open edit holds the queue", () => {
  test("saving starts the follow-up at once with the new text", async () => {
    const s = setup();
    const phone = await s.connect(CAPABLE);
    const desk = await s.connect(CAPABLE);
    await s.pending(phone, WINDS, BAG);
    const edit = s.edit(desk, "req-winds");
    await edit.hold();
    expect(phone.queue().waiting, "a turn still runs").toBeUndefined();
    pass(20_000);
    const timers = vi.getTimerCount();
    await s.endTurnInto(edit.name.followUpId);
    for (const client of [phone, desk]) {
      expect(client.queue().waiting).toEqual({
        id: edit.name.followUpId,
        remainingMs: FOLLOW_UP_EDIT_HOLD_MS - 20_000,
      });
      expect(texts(client.queue()), "it is still pending").toEqual([WINDS[1], BAG[1]]);
      expect(parseServerMessage(JSON.stringify(client.queue())).ok).toBe(true);
    }
    await settle();
    expect(s.prompts).toHaveLength(1);
    await edit.save(EDITED);
    expect(phone.queue()).toMatchObject({ edited: { editId: edit.name.editId } });
    expect(phone.queue().waiting).toBeUndefined();
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(EDITED);
    expect(vi.getTimerCount(), "the wait left no timer").toBe(timers);
  });

  test("giving it up starts the follow-up at once with the old text", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS);
    const edit = s.edit(client, "req-winds");
    await edit.hold();
    await s.endTurnInto(edit.name.followUpId);
    await edit.release();
    expect(client.queue().waiting).toBeUndefined();
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(WINDS[1]);
  });

  test("a forgotten edit ends two minutes after the last sign of it, and no sooner", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS, BAG);
    const edit = s.edit(client, "req-winds");
    await edit.save(EDITED);
    await edit.hold();
    await s.endTurnInto(edit.name.followUpId);

    pass(FOLLOW_UP_EDIT_HOLD_MS - 1);
    await settle();
    expect(s.prompts).toHaveLength(1);
    // Typing just before the deadline renews the hold, and every client is told.
    await edit.hold(1);
    expect(client.queue().waiting).toEqual({
      id: edit.name.followUpId,
      remainingMs: FOLLOW_UP_EDIT_HOLD_MS,
    });
    pass(FOLLOW_UP_EDIT_HOLD_MS - 1);
    await settle();
    expect(s.prompts, "a millisecond before the renewed deadline").toHaveLength(1);
    pass(1);
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1], "the last saved text").toBe(EDITED);
    expect(client.queue().waiting).toBeUndefined();
    await edit.save("too late", 1);
    expect(edit.refusals()).toEqual([["replace", "started"]]);
    s.finish();
    await until(() => s.prompts.length === 3);
    expect(s.prompts[2]).toBe(BAG[1]);
  });

  test("a hold that ran out behind a running turn holds nothing, and typing takes a new one", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS);
    const edit = s.edit(client, "req-winds");
    await edit.hold();
    pass(FOLLOW_UP_EDIT_HOLD_MS);
    await edit.hold(0);
    pass(FOLLOW_UP_EDIT_HOLD_MS - 1);
    await s.endTurnInto(edit.name.followUpId);
    pass(1);
    await until(() => s.prompts.length === 2);
  });

  test("the one ahead of an edited follow-up runs, and the one behind it waits", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS, BAG, CYCLOPES);
    const edit = s.edit(client, "req-bag");
    await edit.hold();
    s.finish();
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(WINDS[1]);
    await s.endTurnInto(edit.name.followUpId);
    await settle();
    expect(s.prompts).toHaveLength(2);
    await edit.release();
    await until(() => s.prompts.length === 3);
    s.finish();
    await until(() => s.prompts.length === 4);
    expect(s.prompts.slice(2)).toEqual([BAG[1], CYCLOPES[1]]);
  });

  test("a lost connection does not end it, its deadline does, and a message sent meanwhile stays behind", async () => {
    const s = setup();
    const phone = await s.connect(CAPABLE);
    const desk = await s.connect(CAPABLE);
    await s.pending(desk, WINDS);
    const edit = s.edit(phone, "req-winds");
    await edit.hold();
    await s.endTurnInto(edit.name.followUpId);
    phone.close();
    await desk.send({
      type: "chat_message",
      text: BAG[1],
      sessionId: SESSION,
      requestId: "req-bag",
    });
    await until(() => s.slot().queue.length === 2);
    expect(desk.queue()).toMatchObject({ waiting: { id: edit.name.followUpId } });
    // Whoever connects now is told as well.
    const reloaded = await s.connect(CAPABLE);
    expect(reloaded.queue()).toMatchObject({ waiting: { id: edit.name.followUpId } });
    await settle();
    expect(s.prompts).toHaveLength(1);
    pass(FOLLOW_UP_EDIT_HOLD_MS);
    await until(() => s.prompts.length === 2);
    s.finish();
    await until(() => s.prompts.length === 3);
    expect(s.prompts.slice(1)).toEqual([WINDS[1], BAG[1]]);
  });

  test("one ahead of it that loses its sender's access is dropped, and the edited one still waits", async () => {
    const s = setup();
    const owner = await s.connect(CAPABLE);
    const tablet = await s.connect(CAPABLE, "principal-borrowed-tablet");
    await s.pending(owner);
    await tablet.send({
      type: "chat_message",
      text: BAG[1],
      sessionId: SESSION,
      requestId: "req-bag",
    });
    await owner.send({
      type: "chat_message",
      text: WINDS[1],
      sessionId: SESSION,
      requestId: "req-winds",
    });
    await until(() => s.slot().queue.length === 2);
    const edit = s.edit(owner, "req-winds");
    await edit.hold();
    // Its access ends without anyone sweeping the queue for it.
    s.slot().queue[0]!.authorization.valid = false;
    await s.endTurnInto(edit.name.followUpId);
    await settle();
    expect(s.prompts).toHaveLength(1);
    await edit.save(EDITED);
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(EDITED);
  });

  test("a cancel ends the wait at once and leaves no timer and no lease", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    const idleLeases = s.leases();
    const idleTimers = vi.getTimerCount();
    await s.pending(client, WINDS, BAG);
    const edit = s.edit(client, "req-winds");
    await edit.hold();
    await s.endTurnInto(edit.name.followUpId);
    await client.send({ type: "cancel", sessionId: SESSION });
    expect(client.queue()).toMatchObject({
      followUps: [],
      dropped: [{ requestId: "req-winds" }, { requestId: "req-bag" }],
    });
    expect(client.queue().waiting).toBeUndefined();
    await until(() => !s.host.coordinator.bySession.has(SESSION), "the slot to close");
    expect(s.leases()).toBe(idleLeases);
    expect(vi.getTimerCount()).toBe(idleTimers);
    expect(s.prompts).toHaveLength(1);
  });

  test("deleting the held follow-up starts the next one", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS, BAG);
    const edit = s.edit(client, "req-winds");
    await edit.hold();
    await s.endTurnInto(edit.name.followUpId);
    await client.send({ type: "follow_up_withdraw", ...edit.name });
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(BAG[1]);
    await edit.save(EDITED);
    expect(edit.refusals()).toEqual([["replace", "not_pending"]]);
  });

  test("while two edits are open, the end of one leaves the other's hold", async () => {
    const s = setup();
    const phone = await s.connect(CAPABLE);
    const desk = await s.connect(CAPABLE);
    await s.pending(phone, WINDS);
    const first = s.edit(phone, "req-winds", "edit-phone");
    const second = s.edit(desk, "req-winds", "edit-desk");
    await first.hold();
    pass(30_000);
    await second.hold();
    await s.endTurnInto(first.name.followUpId);
    await first.save(EDITED);
    await settle();
    expect(s.prompts).toHaveLength(1);
    expect(phone.queue()).toMatchObject({
      waiting: { remainingMs: FOLLOW_UP_EDIT_HOLD_MS },
    });
    await second.release();
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(EDITED);
  });

  test("the held follow-up's sender is signed out: the next one starts", async () => {
    const s = setup();
    const owner = await s.connect(CAPABLE);
    const tablet = await s.connect(CAPABLE, "principal-borrowed-tablet");
    await s.pending(owner);
    await tablet.send({
      type: "chat_message",
      text: WINDS[1],
      sessionId: SESSION,
      requestId: "req-winds",
    });
    await until(() => s.slot().queue.length === 1);
    await owner.send({
      type: "chat_message",
      text: BAG[1],
      sessionId: SESSION,
      requestId: "req-bag",
    });
    await until(() => s.slot().queue.length === 2);
    const edit = s.edit(owner, "req-winds");
    await edit.hold();
    await s.endTurnInto(edit.name.followUpId);
    s.host.revokePrincipals(["principal-borrowed-tablet"], 4001, "revoked");
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(BAG[1]);
  });
});

describe("who may edit what", () => {
  test("a connection that did not declare the capability changes nothing and gets no answer", async () => {
    const s = setup();
    const owner = await s.connect(CAPABLE);
    const old = await s.connect({ followUpQueue: true });
    await s.pending(owner, WINDS);
    const edit = s.edit(old, "req-winds");
    const before = old.sent.length;
    await edit.hold();
    await edit.save(EDITED);
    await edit.release();
    expect(old.sent).toHaveLength(before);
    expect(edit.entry.text).toBe(WINDS[1]);
    expect(edit.entry.edits).toBeUndefined();
  });

  test("a chat of another account is answered as an unknown one is", async () => {
    const s = setup();
    const owner = await s.connect(CAPABLE);
    const stranger = await s.connect(CAPABLE, "principal-suitor");
    await s.pending(owner, WINDS);
    s.host.catalog.sessionOwnedBy = (_sessionId, principalId) => principalId !== "principal-suitor";
    const mine = s.edit(owner, "req-winds");
    await mine.hold();
    const edit = s.edit(stranger, "req-winds", mine.name.editId);
    await edit.hold();
    await edit.save(EDITED);
    await edit.release();
    expect(edit.refusals()).toEqual([
      ["hold", "not_pending"],
      ["replace", "not_pending"],
    ]);
    expect(edit.texts()).toEqual([]);
    expect(edit.entry.text).toBe(WINDS[1]);
    expect([...edit.entry.edits!.keys()], "nor can it end the owner's hold").toEqual([
      mine.name.editId,
    ]);
  });

  test("a text the host wrote or tied to something else is never offered, and refused", async () => {
    const entry: QueuedFollowUp = {
      principalId: "odysseus",
      authorization: testAuthorization("odysseus"),
      text: WINDS[1],
      attachments: [],
      releaseAuthorization: () => {},
      followUpId: "f-1",
    };
    const held = { exchanges: [], order: 1 } as unknown as QueuedFollowUp["refusedFollowUp"];
    expect(followUpView(entry, true).editable).toBe(true);
    const tied: Partial<QueuedFollowUp>[] = [
      { work: { posture: "voice", started() {}, observe() {}, settle() {} } },
      { lateAnswer: { delivered() {}, lost() {} } },
      { retried: { textStart: 4 } as unknown as QueuedFollowUp["retried"] },
      { refusedFollowUp: held },
      { text: "\u2026".repeat(MAX_PROMPT_CHARS) },
    ];
    for (const part of tied)
      expect("editable" in followUpView({ ...entry, ...part }, true), Object.keys(part)[0]).toBe(
        false,
      );

    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS);
    const edit = s.edit(client, "req-winds");
    edit.entry.lateAnswer = { delivered() {}, lost() {} };
    await edit.hold();
    await edit.save(EDITED);
    expect(edit.refusals()).toEqual([
      ["hold", "not_editable"],
      ["replace", "not_editable"],
    ]);
    expect(edit.entry.edits).toBeUndefined();
  });

  test("one that is being handed to the agent is still listed, but not offered", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS, BAG);
    const edit = s.edit(client, "req-winds");
    const slot = s.slot();
    slot.handingOver = slot.queue.shift();
    expect(
      s.host.followUpQueueFrame(SESSION).followUps.map((view) => [view.requestId, view.editable]),
    ).toEqual([
      ["req-winds", undefined],
      ["req-bag", true],
    ]);
    await edit.hold();
    expect(edit.refusals()).toEqual([["hold", "started"]]);
    slot.queue.unshift(slot.handingOver!);
    slot.handingOver = undefined;
  });

  test("one follow-up keeps a bounded number of open edits", async () => {
    const s = setup();
    const client = await s.connect(CAPABLE);
    await s.pending(client, WINDS);
    for (let i = 0; i < 40; i++) await s.edit(client, "req-winds", `edit-${i}`).hold();
    const { edits } = s.slot().queue[0]!;
    expect(edits!.size).toBe(16);
    expect([...edits!.keys()].at(-1)).toBe("edit-39");
  });
});
