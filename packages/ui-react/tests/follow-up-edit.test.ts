/**
 * Editing a pending follow-up on the client (#6571): what an open edit asks of
 * the host and when, and that no answer, and no missing one, loses what was typed.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { FOLLOW_UP_EDIT_HOLD_MS } from "@schlessera/brain-ui-sdk/protocol";
import { MAX_PROMPT_CHARS } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiRoot } from "../src/root.js";
import { pendingView } from "../src/components/chat/composer-row.js";
import { noticeText } from "../src/stores/follow-up-notice.js";
import { S, Socket, bag, busy, closeRoots, pending, users, winds } from "./follow-up-root.js";

afterEach(() => {
  vi.useRealTimers();
  closeRoots();
});

const westWind = { ...winds, editable: true };
const shutBag = { ...bag, editable: true };
const actions = { chatRequestAck: true, followUpQueue: true, followUpActions: true };

const hello = (socket: Socket, extra: Record<string, unknown> = {}) =>
  socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: actions, ...extra });
const queue = (socket: Socket, followUps: object[], change: object = {}) =>
  socket.deliver({ type: "session_queue", sessionId: S, followUps, ...change });
const store = (root: BrainUiRoot) => root.stores.followUp.getState();
const notice = (root: BrainUiRoot, session = S) => noticeText(store(root).notices[session]);
const edit = (root: BrainUiRoot) => store(root).edits[S];
const edits = (root: BrainUiRoot) => root.connection.followUpEdits;
/** What was asked about an edit, without the ids every frame repeats. */
const asked = (socket: Socket) =>
  socket.sent
    .map((raw) => JSON.parse(raw))
    .filter((f) => /^follow_up_(hold|release|replace)$/.test(f.type))
    .map(({ sessionId: _s, editId: _e, ...rest }) => rest);
const refuse = (socket: Socket, root: BrainUiRoot, action: string, code: string, message: string) =>
  socket.deliver({
    type: "follow_up_refused",
    sessionId: S,
    followUpId: edit(root)!.id,
    editId: edit(root)!.editId,
    action,
    code,
    message,
  });
const text = (socket: Socket, root: BrainUiRoot, whole: string, textVersion: number) =>
  socket.deliver({
    type: "follow_up_text",
    sessionId: S,
    followUpId: edit(root)!.id,
    editId: edit(root)!.editId,
    text: whole,
    textVersion,
  });

/** The busy session with both follow-ups pending on a host that lets them be changed. */
function waiting(followUps: object[] = [westWind, shutBag]) {
  const { root, socket } = busy();
  hello(socket);
  queue(socket, followUps);
  return { root, socket };
}
/** An edit of the first follow-up, with something typed into it. */
function typed(draft = "Ask Aeolus twice", followUps?: object[]) {
  const { root, socket } = waiting(followUps);
  edits(root).begin(S, winds.id, winds.text);
  edits(root).type(S, draft);
  return { root, socket, draft };
}
/** A closed connection, and the next one after its host has said hello. */
function reconnected(root: BrainUiRoot, socket: Socket) {
  socket.close();
  root.connection.reconnectNow();
  const next = Socket.instances.at(-1)!;
  expect(next, "a second socket").not.toBe(socket);
  next.open();
  hello(next);
  return next;
}

describe("saving", () => {
  test("the host holds the follow-up from the start, and its answer is the new text in the list", () => {
    const { root, socket } = waiting();
    edits(root).begin(S, winds.id, winds.text);
    expect(edit(root)).toMatchObject({ id: winds.id, draft: winds.text, state: "editing" });
    edits(root).type(S, "Ask Aeolus twice");
    edits(root).save(S);
    edits(root).save(S);
    expect(asked(socket)).toEqual([
      { type: "follow_up_hold", followUpId: winds.id },
      {
        type: "follow_up_replace",
        followUpId: winds.id,
        textVersion: 0,
        text: "Ask Aeolus twice",
      },
    ]);
    expect(pending(root)[0]!.text, "the host has the last word").toBe(winds.text);
    expect(edit(root)?.state).toBe("saving");
    queue(socket, [{ ...westWind, text: "Ask Aeolus twice", textVersion: 1 }, shutBag], {
      edited: { id: winds.id, editId: edit(root)!.editId },
    });
    expect(edit(root)).toBeUndefined();
    expect(pending(root).map((f) => f.text)).toEqual(["Ask Aeolus twice", bag.text]);
    expect(store(root).announcement?.text).toBe("Follow-up changed");
  });

  test("a save sent before the whole text has arrived is still answered only by its own answer", () => {
    const { root, socket, draft } = typed();
    edits(root).save(S);
    // What beginning the edit asked for. The save is behind it on the same connection.
    text(socket, root, winds.text, 0);
    expect(edit(root)).toMatchObject({ state: "saving", draft });
    expect(edit(root)!.problem).toBeUndefined();
    queue(socket, [{ ...westWind, text: draft, textVersion: 1 }, shutBag], {
      edited: { id: winds.id, editId: edit(root)!.editId },
    });
    expect(edit(root)).toBeUndefined();
  });

  test("the changed text is what enters the chat, also for a message sent from here", () => {
    const { root, socket } = busy();
    hello(socket);
    for (const sent of [winds, bag])
      store(root).addLocal(S, { ...sent, source: "typed", queuedAt: sent.queuedAt });
    queue(socket, [westWind, shutBag]);
    edits(root).begin(S, winds.id, winds.text);
    edits(root).type(S, "Ask Aeolus twice");
    edits(root).save(S);
    // The report carries only the head of it; this client has the whole.
    const head = { text: "Ask Aeolus…", textTruncated: true, textVersion: 1 };
    queue(socket, [{ ...westWind, ...head }, shutBag], {
      edited: { id: winds.id, editId: edit(root)!.editId },
    });
    expect(pending(root)[0]!.text).toBe("Ask Aeolus twice");
    // Somebody else changes the other one: this client's own words are old now.
    queue(socket, [
      { ...westWind, ...head },
      { ...shutBag, text: "Open the bag", textVersion: 1 },
    ]);
    expect(pending(root)[1]!.text).toBe("Open the bag");
    queue(socket, [{ ...shutBag, text: "Open the bag", textVersion: 1 }], {
      started: { ...westWind, ...head, turnId: "turn-2" },
    });
    queue(socket, [], {
      started: { ...shutBag, text: "Open the bag", textVersion: 1, turnId: "turn-3" },
    });
    expect(users(root)).toEqual(["Chart the way home", "Ask Aeolus twice", "Open the bag"]);
  });

  test("a text changed somewhere else is the one in the chat, though its turn failed before it was reported to start", () => {
    const { root, socket } = busy();
    hello(socket);
    store(root).addLocal(S, { ...winds, source: "typed" });
    queue(socket, [{ ...westWind, text: "Ask Aeolus twice", textVersion: 1 }]);
    socket.deliver({
      type: "error",
      code: "TURN_FAILED",
      message: "The agent could not start.",
      sessionId: S,
      turnId: "turn-2",
      requestId: winds.requestId,
    });
    expect(users(root)).toEqual(["Chart the way home", "Ask Aeolus twice"]);
  });

  test("a text the report shortened is edited only once the host has sent all of it", () => {
    const { root, socket } = waiting([{ ...westWind, textTruncated: true }]);
    edits(root).begin(S, winds.id, winds.text);
    edits(root).type(S, "typed too early");
    edits(root).save(S);
    expect(edit(root)).toMatchObject({ state: "opening", draft: "" });
    expect(asked(socket)).toEqual([{ type: "follow_up_hold", followUpId: winds.id }]);
    text(socket, root, `${winds.text}, and the east wind.`, 3);
    expect(edit(root)).toMatchObject({
      state: "editing",
      draft: `${winds.text}, and the east wind.`,
      version: 3,
    });
  });

  test("a text the host refuses stays in the editor with the reason, until typing goes on", () => {
    const { root, socket } = typed("");
    edits(root).save(S);
    const why = "A message needs some text. Delete the follow-up if you no longer want it.";
    refuse(socket, root, "replace", "empty", why);
    expect(edit(root)).toMatchObject({ state: "editing", draft: "", problem: why });
    expect(store(root).announcement?.text).toBe(why);
    edits(root).type(S, "Ask him");
    expect(edit(root)!.problem).toBeUndefined();
  });

  test("a text longer than a message may be is never sent, and stays in the editor with the reason", () => {
    const { root, socket } = typed("w".repeat(MAX_PROMPT_CHARS + 1));
    edits(root).save(S);
    expect(edit(root)).toMatchObject({
      state: "editing",
      problem: "A message can have at most 200,000 characters.",
    });
    edits(root).type(S, "w".repeat(MAX_PROMPT_CHARS));
    edits(root).save(S);
    expect(edit(root)).toMatchObject({ state: "saving" });
    const saves = asked(socket).filter((f) => f.type === "follow_up_replace");
    expect(saves.map((f) => f.text.length)).toEqual([MAX_PROMPT_CHARS]);
  });

  test("a text that was changed somewhere else is shown beside the draft, which can still be saved", () => {
    const { root, socket, draft } = typed();
    edits(root).save(S);
    refuse(socket, root, "replace", "changed", "Its text was changed somewhere else.");
    expect(asked(socket).at(-1)).toEqual({ type: "follow_up_hold", followUpId: winds.id });
    text(socket, root, "Ask Boreas instead", 1);
    expect(edit(root)).toMatchObject({
      state: "editing",
      draft,
      base: "Ask Boreas instead",
      changed: true,
    });
    edits(root).save(S);
    expect(asked(socket).at(-1)).toMatchObject({ textVersion: 1, text: draft });
  });
});

describe("the hold", () => {
  test("typing renews it at most every 15 seconds, and nothing does once typing stops", () => {
    vi.useFakeTimers();
    const { root, socket } = typed("Ask A");
    const renewals = () => asked(socket).filter((f) => f.textVersion !== undefined).length;
    for (let second = 0; second < 14; second++) {
      vi.advanceTimersByTime(1_000);
      edits(root).type(S, `Ask A${second}`);
    }
    expect(renewals(), "the first hold is fresh").toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(renewals(), "15 seconds after the edit began").toBe(1);
    vi.advanceTimersByTime(FOLLOW_UP_EDIT_HOLD_MS * 2);
    expect(renewals(), "a forgotten edit").toBe(1);
    edits(root).type(S, "Ask Aeolus");
    expect(renewals(), "typing again after a pause").toBe(2);
  });

  test("typing goes on renewing it after a save the host refused", () => {
    vi.useFakeTimers();
    const { root, socket } = typed();
    edits(root).save(S);
    refuse(socket, root, "replace", "queue_full", "The queue has no room for a text this long.");
    vi.advanceTimersByTime(15_000);
    edits(root).type(S, "Ask Aeolus");
    expect(asked(socket).at(-1)).toEqual({
      type: "follow_up_hold",
      followUpId: winds.id,
      textVersion: 0,
    });
  });

  test("typing goes on renewing it after a save there was no connection for", () => {
    vi.useFakeTimers();
    const { root, socket, draft } = typed();
    socket.close();
    edits(root).save(S);
    root.connection.reconnectNow();
    const next = Socket.instances.at(-1)!;
    next.open();
    hello(next);
    queue(next, [westWind, shutBag]);
    vi.advanceTimersByTime(15_000);
    edits(root).type(S, `${draft}.`);
    expect(asked(next)).toEqual([{ type: "follow_up_hold", followUpId: winds.id, textVersion: 0 }]);
  });

  test("a refused frame that names nothing never keeps up an edit nobody types in", () => {
    vi.useFakeTimers();
    const { root, socket } = waiting();
    edits(root).begin(S, winds.id, winds.text);
    text(socket, root, winds.text, 0);
    const limited = () =>
      socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many frames" });
    for (let i = 0; i < 4; i++) {
      limited();
      vi.advanceTimersByTime(30_000);
    }
    expect(asked(socket)).toEqual([{ type: "follow_up_hold", followUpId: winds.id }]);
    // It may have been the last sign of typing: the next one goes out soon.
    edits(root).type(S, "Ask A");
    limited();
    edits(root).type(S, "Ask Ae");
    vi.advanceTimersByTime(1_000);
    expect(asked(socket).slice(1)).toEqual([
      { type: "follow_up_hold", followUpId: winds.id, textVersion: 0 },
      { type: "follow_up_hold", followUpId: winds.id, textVersion: 0 },
    ]);
  });

  test("a refused sign of typing is given again, though nobody types after it", () => {
    vi.useFakeTimers();
    const { root, socket } = waiting();
    edits(root).begin(S, winds.id, winds.text);
    text(socket, root, winds.text, 0);
    const limited = () =>
      socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many frames" });
    const renewals = () => asked(socket).filter((f) => f.textVersion !== undefined).length;
    // Near the end of the hold: without a renewal the follow-up runs with its old text.
    vi.advanceTimersByTime(FOLLOW_UP_EDIT_HOLD_MS - 2_000);
    edits(root).type(S, "Ask Aeolus");
    expect(renewals()).toBe(1);
    limited();
    vi.advanceTimersByTime(1_000);
    expect(renewals(), "within the hold").toBe(2);
    // Refusals that go on do not keep it up: it is said again for 30 seconds at most.
    for (let i = 0; i < 60; i++) {
      limited();
      vi.advanceTimersByTime(1_000);
    }
    const said = renewals();
    limited();
    vi.advanceTimersByTime(FOLLOW_UP_EDIT_HOLD_MS);
    expect(renewals(), "nobody types").toBe(said);
  });

  test("a renewal refused long after the typing it stands for is given again", () => {
    vi.useFakeTimers();
    const { socket } = typed("Ask A");
    const renewals = () => asked(socket).filter((f) => f.textVersion !== undefined).length;
    vi.advanceTimersByTime(15_100);
    expect(renewals()).toBe(1);
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many frames" });
    vi.advanceTimersByTime(1_000);
    expect(renewals()).toBe(2);
  });

  test("a refused frame that may have begun the edit is asked again", () => {
    vi.useFakeTimers();
    const { root, socket } = waiting([{ ...westWind, textTruncated: true }]);
    edits(root).begin(S, winds.id, winds.text);
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many frames" });
    expect(edit(root)?.state).toBe("opening");
    vi.advanceTimersByTime(1_000);
    expect(asked(socket)).toEqual([
      { type: "follow_up_hold", followUpId: winds.id },
      { type: "follow_up_hold", followUpId: winds.id },
    ]);
    text(socket, root, "Ask Aeolus, whole", 0);
    expect(edit(root)).toMatchObject({ state: "editing", draft: "Ask Aeolus, whole" });
    vi.advanceTimersByTime(60_000);
    expect(asked(socket)).toHaveLength(2);
  });

  test("giving it up lets go at once, and so does saving what was not changed", () => {
    const { root, socket } = typed();
    edits(root).cancel(S);
    expect(edit(root)).toBeUndefined();
    edits(root).begin(S, winds.id, winds.text);
    edits(root).save(S);
    expect(edit(root)).toBeUndefined();
    expect(asked(socket).map((f) => f.type)).toEqual([
      "follow_up_hold",
      "follow_up_release",
      "follow_up_hold",
      "follow_up_release",
    ]);
  });

  test("a second edit replaces one with nothing typed, and none that has something", () => {
    const { root, socket } = waiting();
    edits(root).begin(S, winds.id, winds.text);
    edits(root).begin(S, bag.id, bag.text);
    expect(edit(root)!.id).toBe(bag.id);
    expect(asked(socket)).toEqual([
      { type: "follow_up_hold", followUpId: winds.id },
      { type: "follow_up_release", followUpId: winds.id },
      { type: "follow_up_hold", followUpId: bag.id },
    ]);
    edits(root).type(S, "Open the bag");
    edits(root).begin(S, winds.id, winds.text);
    expect(edit(root)).toMatchObject({ id: bag.id, draft: "Open the bag" });
    expect(asked(socket)).toHaveLength(3);
  });

  test("a wait ends on this device's own clock, no later than a whole hold from now", () => {
    // Whatever the host's clock says: only what is left of the wait is sent.
    vi.useFakeTimers({ now: 1_000_000 });
    const { root, socket } = waiting();
    queue(socket, [westWind], { waiting: { id: winds.id, remainingMs: 30_000 } });
    expect(store(root).waiting[S]).toEqual({
      id: winds.id,
      since: 1_000_000,
      until: 1_030_000,
    });
    for (const [remainingMs, left] of [
      [3_600_000, FOLLOW_UP_EDIT_HOLD_MS],
      [-1, 0],
    ] as const) {
      queue(socket, [westWind], { waiting: { id: winds.id, remainingMs } });
      expect(store(root).waiting[S]!.until).toBe(1_000_000 + left);
    }
    queue(socket, [], { started: { ...westWind, turnId: "turn-2" } });
    expect(store(root).waiting).toEqual({});
  });
});

describe("a follow-up that leaves while it is edited", () => {
  const leaves: Array<[string, object, string]> = [
    ["started", { started: { ...westWind, turnId: "turn-2" } }, "Its turn has already started."],
    [
      "was deleted somewhere else",
      { dropped: [{ id: winds.id, requestId: winds.requestId, reason: "withdrawn" }] },
      "The follow-up was deleted somewhere else.",
    ],
    [
      "was dropped",
      { dropped: [{ id: winds.id, requestId: winds.requestId, reason: "Cancelled by user" }] },
      "The follow-up is no longer pending.",
    ],
  ];
  for (const [how, change, why] of leaves)
    test(`the draft outlives a follow-up that ${how}, and says why`, () => {
      const { root, socket, draft } = typed();
      queue(socket, [shutBag], change);
      const left = `Your change was not saved. ${why}`;
      expect(edit(root)).toMatchObject({ draft, left });
      expect(store(root).announcement?.text).toBe(`“${winds.text}”: ${left}`);
      // Nothing more is asked about it.
      const before = asked(socket).length;
      edits(root).type(S, `${draft}.`);
      edits(root).save(S);
      edits(root).cancel(S);
      expect(asked(socket)).toHaveLength(before);
      expect(edit(root)).toBeUndefined();
    });

  test("a save the start was faster than is said once, whichever answer comes first", () => {
    for (const refusedFirst of [true, false]) {
      const { root, socket, draft } = typed();
      edits(root).save(S);
      const { editId } = edit(root)!;
      const answers = [
        () =>
          socket.deliver({
            type: "follow_up_refused",
            sessionId: S,
            followUpId: winds.id,
            editId,
            action: "replace",
            code: "started",
            message: "Its turn has already started.",
          }),
        () => queue(socket, [shutBag], { started: { ...westWind, turnId: "turn-2" } }),
      ];
      for (const answer of refusedFirst ? answers : answers.reverse()) answer();
      expect(edit(root)).toMatchObject({
        draft,
        left: "Your change was not saved. Its turn has already started.",
      });
      expect(users(root)).toEqual(["Chart the way home", winds.text]);
    }
  });

  test("a deletion asked for here does not take the draft when the follow-up starts first", () => {
    const { root, socket, draft } = typed();
    root.connection.withdrawFollowUp(S, winds.id, winds.text);
    queue(socket, [shutBag], { started: { ...westWind, turnId: "turn-2" } });
    expect(edit(root)).toMatchObject({
      draft,
      left: "Your change was not saved. Its turn has already started.",
    });
  });

  test("an edit with nothing typed goes with it, and so does one whose follow-up is deleted here", () => {
    const { root, socket } = waiting();
    edits(root).begin(S, winds.id, winds.text);
    queue(socket, [shutBag], { started: { ...westWind, turnId: "turn-2" } });
    expect(edit(root)).toBeUndefined();
    edits(root).begin(S, bag.id, bag.text);
    edits(root).type(S, "Open the bag");
    root.connection.withdrawFollowUp(S, bag.id, bag.text);
    queue(socket, [], {
      dropped: [{ id: bag.id, requestId: bag.requestId, reason: "withdrawn" }],
    });
    expect(edit(root)).toBeUndefined();
  });
});

describe("a connection that closes or refuses", () => {
  test("what was typed stays, and typing on the next connection renews the hold", () => {
    vi.useFakeTimers();
    const { root, socket, draft } = typed();
    const next = reconnected(root, socket);
    queue(next, [westWind, shutBag]);
    expect(edit(root)).toMatchObject({ draft, state: "editing" });
    vi.advanceTimersByTime(15_000);
    edits(root).type(S, `${draft}.`);
    expect(asked(next)).toEqual([{ type: "follow_up_hold", followUpId: winds.id, textVersion: 0 }]);
  });

  test("a save whose answer was lost is asked about, and is over when the host has it", () => {
    const { root, socket, draft } = typed();
    edits(root).save(S);
    const next = reconnected(root, socket);
    expect(asked(next), "not before the host has reported the queue").toEqual([]);
    queue(next, [{ ...westWind, text: draft, textVersion: 1 }]);
    expect(asked(next)).toEqual([{ type: "follow_up_hold", followUpId: winds.id }]);
    text(next, root, draft, 1);
    expect(edit(root)).toBeUndefined();
    // Asking took a hold, which nobody needs any more.
    expect(asked(next).at(-1)).toEqual({ type: "follow_up_release", followUpId: winds.id });
  });

  test("a save the host never got is offered again, and a late answer to it still counts", () => {
    const { root, socket, draft } = typed();
    edits(root).save(S);
    const next = reconnected(root, socket);
    queue(next, [westWind]);
    text(next, root, winds.text, 0);
    expect(edit(root)).toMatchObject({
      state: "editing",
      draft,
      problem: "Your change did not reach the host. Save it again.",
    });
    edits(root).type(S, `${draft}, politely`);
    queue(next, [{ ...westWind, text: draft, textVersion: 1 }], {
      edited: { id: winds.id, editId: edit(root)!.editId },
    });
    // What was typed since is a change to the saved text.
    expect(edit(root)).toMatchObject({ base: draft, version: 1, draft: `${draft}, politely` });
    edits(root).save(S);
    expect(asked(next).at(-1)).toMatchObject({ textVersion: 1, text: `${draft}, politely` });
  });

  test("a save whose answer was lost with its follow-up is not called unsaved", () => {
    const { root, socket } = typed();
    edits(root).save(S);
    const next = reconnected(root, socket);
    queue(next, []);
    expect(edit(root)!.left).toBe(
      "Your change may not have been saved. The follow-up is no longer pending.",
    );
  });

  test("without a connection an edit does not begin, and a save says why it did not happen", () => {
    const { root, socket, draft } = typed();
    socket.close();
    edits(root).save(S);
    expect(edit(root)).toMatchObject({ draft, problem: "The app is not connected." });
    edits(root).cancel(S);
    edits(root).begin(S, bag.id, bag.text);
    expect(edit(root)).toBeUndefined();
    expect(notice(root)).toBe(`“${bag.text}” was not changed. The app is not connected.`);
  });

  test("a save whose frame may have been refused is asked about, and not offered again before", () => {
    vi.useFakeTimers();
    for (const reached of [true, false]) {
      const { root, socket, draft } = typed();
      edits(root).save(S);
      socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many frames" });
      // Saved again now, the answer to the first save would end the second.
      expect(edit(root)).toMatchObject({ state: "saving", draft });
      vi.advanceTimersByTime(1_000);
      expect(asked(socket).at(-1)).toEqual({ type: "follow_up_hold", followUpId: winds.id });
      text(socket, root, reached ? draft : winds.text, reached ? 1 : 0);
      if (reached) expect(edit(root)).toBeUndefined();
      else
        expect(edit(root)).toMatchObject({
          state: "editing",
          draft,
          problem: "Your change did not reach the host. Save it again.",
        });
    }
  });
});

describe("what is never edited", () => {
  test("a text the host does not offer, one it has not reported, and any on a host without the capability", () => {
    const { root, socket } = busy();
    queue(socket, [westWind]);
    edits(root).begin(S, winds.id, winds.text);
    expect(asked(socket), "no capability").toEqual([]);
    hello(socket);
    queue(socket, [winds]);
    edits(root).begin(S, winds.id, winds.text);
    store(root).addLocal(S, { ...bag, source: "typed", queuedAt: 2 });
    edits(root).begin(S, `local:${bag.requestId}`, bag.text);
    expect(asked(socket)).toEqual([]);
    expect(pending(root).map((f) => pendingView(f).editable)).toEqual([undefined, undefined]);
    queue(socket, [westWind]);
    expect(pendingView(pending(root)[0]!).editable).toBe(true);
  });

  test("another account keeps none of it", () => {
    const { root, socket } = busy();
    hello(socket, { principalKey: "odysseus" });
    queue(socket, [westWind], { waiting: { id: winds.id, remainingMs: 1_000 } });
    edits(root).begin(S, winds.id, winds.text);
    edits(root).type(S, "Ask Aeolus twice");
    hello(socket, { principalKey: "penelope" });
    expect(store(root).edits).toEqual({});
    expect(store(root).waiting).toEqual({});
  });
});
