/**
 * Moving a pending follow-up on the client (#6569): the list shows the new
 * order at once, the host's answers settle it, and no answer, and no missing
 * one, leaves it in an order the host does not have.
 */
import { afterEach, expect, test, vi } from "bun:test";
import type { FollowUpPosition } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiRoot } from "../src/root.js";
import { noticeText } from "../src/stores/follow-up-notice.js";
import { S, Socket, bag, busy, closeRoots, pending, winds } from "./follow-up-root.js";

afterEach(() => {
  vi.useRealTimers();
  closeRoots();
});

const oars = {
  id: "fu-oars",
  requestId: "req-oars",
  text: "Count the oars once more",
  queuedAt: 3,
};
const actions = { chatRequestAck: true, followUpQueue: true, followUpActions: true };
const LOST = "The connection closed before the host answered.";

const hello = (socket: Socket, extra: Record<string, unknown> = {}) =>
  socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: actions, ...extra });
const queue = (socket: Socket, followUps: object[], change: object = {}) =>
  socket.deliver({ type: "session_queue", sessionId: S, followUps, ...change });
const store = (root: BrainUiRoot) => root.stores.followUp.getState();
const notice = (root: BrainUiRoot, session = S) => noticeText(store(root).notices[session]);
const asked = (socket: Socket) =>
  socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "follow_up_move");
/** What the host calls this client's last move of `entry`. */
const mine = (socket: Socket, entry: { id: string }) => ({
  id: entry.id,
  moveId: asked(socket).findLast((f) => f.followUpId === entry.id)!.moveId as string,
});
/** Another client's move of it. */
const theirs = (entry: { id: string }) => ({ id: entry.id, moveId: "mv-another-client" });
const refuse = (
  socket: Socket,
  { id, moveId }: { id: string; moveId: string },
  code: string,
  message: string,
) =>
  socket.deliver({
    type: "follow_up_refused",
    sessionId: S,
    followUpId: id,
    action: "move",
    moveId,
    code,
    message,
  });
const move = (root: BrainUiRoot, entry: { id: string; text: string }, to: FollowUpPosition) =>
  root.connection.moveFollowUp(S, entry.id, to, entry.text);
const order = (root: BrainUiRoot) => pending(root).map((f) => f.id);
const said = (root: BrainUiRoot) => store(root).announcement?.text;

/** The busy session with three follow-ups pending on a host that lets them be moved. */
function waiting() {
  const { root, socket } = busy();
  hello(socket);
  queue(socket, [winds, bag, oars]);
  return { root, socket };
}

test("the list shows the new order at once, and the host's report settles it", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  expect(asked(socket)).toEqual([
    {
      type: "follow_up_move",
      sessionId: S,
      followUpId: oars.id,
      moveId: expect.any(String),
      to: "first",
    },
  ]);
  expect(order(root)).toEqual([oars.id, winds.id, bag.id]);
  queue(socket, [{ ...winds, label: "West wind" }, bag, oars]);
  expect(order(root), "a report from before the move").toEqual([oars.id, winds.id, bag.id]);
  queue(socket, [oars, winds, bag], { moved: mine(socket, oars) });
  expect(order(root)).toEqual([oars.id, winds.id, bag.id]);
  expect(store(root).moving).toEqual({});
  expect(said(root), "it was said where it was moved").toBeUndefined();
  // Settled: from here on the host's order is the list's.
  queue(socket, [winds, bag, oars], { moved: theirs(oars) });
  expect(order(root)).toEqual([winds.id, bag.id, oars.id]);
  expect(said(root), "another client's").toBe("Follow-up moved");
});

test("a move the host put at another place than the list showed says which", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  expect(order(root)).toEqual([oars.id, winds.id, bag.id]);
  // The first one had just been taken for the agent, so nothing goes before it.
  queue(socket, [winds, oars, bag], { moved: mine(socket, oars) });
  expect(order(root)).toEqual([winds.id, oars.id, bag.id]);
  expect(said(root)).toBe("Follow-up moved to position 2");
});

test("moves made before the first is answered add up, and each answer settles one", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  move(root, winds, "last");
  move(root, bag, { before: oars.id });
  expect(order(root)).toEqual([bag.id, oars.id, winds.id]);
  queue(socket, [oars, winds, bag], { moved: mine(socket, oars) });
  expect(order(root)).toEqual([bag.id, oars.id, winds.id]);
  queue(socket, [oars, bag, winds], { moved: mine(socket, winds) });
  expect(order(root)).toEqual([bag.id, oars.id, winds.id]);
  queue(socket, [bag, oars, winds], { moved: mine(socket, bag) });
  expect(order(root)).toEqual([bag.id, oars.id, winds.id]);
  expect(store(root).moving).toEqual({});
  expect(said(root), "each one is where it was said to be").toBeUndefined();
});

test("a message the host does not have yet stays last", () => {
  const { root } = waiting();
  store(root).addLocal(S, {
    requestId: "req-sail",
    text: "Mend the sail",
    source: "typed",
    queuedAt: 4,
  });
  move(root, winds, "last");
  expect(order(root)).toEqual([bag.id, oars.id, winds.id, "local:req-sail"]);
});

test("a refused move puts the list back in the host's order, and says why", () => {
  const { root, socket } = waiting();
  move(root, oars, { before: bag.id });
  expect(order(root)).toEqual([winds.id, oars.id, bag.id]);
  refuse(
    socket,
    mine(socket, oars),
    "anchor_gone",
    "The follow-up it was to run before has already started.",
  );
  expect(order(root)).toEqual([winds.id, bag.id, oars.id]);
  const words = `“${oars.text}” was not moved. The follow-up it was to run before has already started.`;
  expect(notice(root)).toBe(words);
  expect(said(root)).toBe(words);
  // The next one is a new try.
  move(root, oars, "first");
  expect(notice(root)).toBeUndefined();
  // A refusal nobody here waits for says nothing.
  refuse(socket, theirs(winds), "not_pending", "This follow-up is no longer pending.");
  expect(notice(root)).toBeUndefined();
  expect(order(root)).toEqual([oars.id, winds.id, bag.id]);
});

test("another client's move of the same one does not answer this client's", () => {
  const { root, socket } = waiting();
  move(root, oars, { before: bag.id });
  queue(socket, [oars, winds, bag], { moved: theirs(oars) });
  expect(order(root), "this one is still to come").toEqual([winds.id, oars.id, bag.id]);
  expect(said(root)).toBe("Follow-up moved");
  queue(socket, [oars, winds], { started: { ...bag, turnId: "turn-2" } });
  refuse(socket, mine(socket, oars), "anchor_gone", "The follow-up it was to go before has gone.");
  expect(order(root)).toEqual([oars.id, winds.id]);
  const words = `“${oars.text}” was not moved. The follow-up it was to go before has gone.`;
  expect(notice(root)).toBe(words);
  // Nor does it take the words of a refusal back.
  queue(socket, [winds, oars], { moved: theirs(oars) });
  expect(notice(root)).toBe(words);
});

test("nothing is asked that the host could not do or would not change", () => {
  const { root, socket } = busy();
  queue(socket, [winds, bag, oars]);
  move(root, oars, "first");
  expect(order(root), "a host that has not said it can").toEqual([winds.id, bag.id, oars.id]);
  hello(socket);
  move(root, winds, "first");
  move(root, winds, { before: bag.id });
  move(root, oars, "last");
  move(root, winds, { before: "fu-gone" });
  move(root, { id: "local:req-sail", text: "Mend the sail" }, "first");
  root.connection.withdrawFollowUp(S, bag.id, bag.text);
  move(root, bag, "first");
  expect(asked(socket)).toEqual([]);
  expect(store(root).moving).toEqual({});
  move(root, winds, "last");
  expect(asked(socket)).toHaveLength(1);
});

test("without a connection the row goes back, and the reader is told at once", () => {
  const { root, socket } = waiting();
  socket.close();
  move(root, oars, "first");
  expect(asked(socket)).toEqual([]);
  expect(order(root)).toEqual([winds.id, bag.id, oars.id]);
  expect(notice(root)).toBe(`“${oars.text}” was not moved. The app is not connected.`);
});

test("after a lost connection the next report says what became of a move", () => {
  const lost = (to: FollowUpPosition) => {
    const { root, socket } = waiting();
    move(root, oars, to);
    hello(socket);
    expect(order(root)[2], "not known yet").not.toBe(oars.id);
    return { root, socket };
  };
  const made = lost("first");
  queue(made.socket, [oars, winds, bag]);
  expect(order(made.root)).toEqual([oars.id, winds.id, bag.id]);
  expect(notice(made.root)).toBeUndefined();

  const undone = lost("first");
  queue(undone.socket, [winds, bag, oars]);
  expect(order(undone.root)).toEqual([winds.id, bag.id, oars.id]);
  expect(notice(undone.root)).toBe(`“${oars.text}” may not have been moved. ${LOST}`);
  expect(store(undone.root).moving).toEqual({});

  // What it was to run before has left since: whether it was moved cannot be read off the list.
  const adrift = lost({ before: bag.id });
  queue(adrift.socket, [winds, oars]);
  expect(notice(adrift.root)).toBe(`“${oars.text}” may not have been moved. ${LOST}`);

  // The host made it, and another client's move came after: the list shows the same.
  const later = lost("first");
  queue(later.socket, [bag, oars, winds]);
  expect(order(later.root)).toEqual([bag.id, oars.id, winds.id]);
  expect(notice(later.root)).toBe(`“${oars.text}” may not have been moved. ${LOST}`);

  const started = lost("first");
  queue(started.socket, [winds, bag]);
  expect(notice(started.root), "it ran, wherever it was").toBeUndefined();
});

test("of several lost moves only the last is judged: it may hide the ones before it", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  move(root, winds, "first");
  hello(socket);
  queue(socket, [winds, oars, bag]);
  expect(notice(root)).toBeUndefined();
  expect(store(root).moving).toEqual({});
  expect(order(root)).toEqual([winds.id, oars.id, bag.id]);
});

test("a refused frame that names nothing takes the move back, and a later answer takes the words back", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  expect(order(root)).toEqual([winds.id, bag.id, oars.id]);
  expect(store(root).moving).toEqual({});
  expect(notice(root)).toBe(`“${oars.text}” was not moved. Too many requests at once. Try again.`);
  queue(socket, [oars, winds, bag], { moved: mine(socket, oars) });
  expect(notice(root), "the refused frame was another one").toBeUndefined();
});

test("the host's own reason replaces the guess, unless the reader asked again meanwhile", () => {
  const { root, socket } = waiting();
  const limited = () =>
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  const because = "The follow-up it was to run before has already started.";
  move(root, oars, { before: winds.id });
  limited();
  refuse(socket, mine(socket, oars), "anchor_gone", because);
  expect(notice(root)).toBe(`“${oars.text}” was not moved. ${because}`);
  expect(said(root)).toBe(`“${oars.text}” was not moved. ${because}`);

  // One of several, too.
  move(root, oars, "first");
  move(root, bag, "first");
  limited();
  const early = mine(socket, bag);
  refuse(socket, early, "started", "The agent has started this follow-up.");
  const known = `“${bag.text}” was not moved. The agent has started this follow-up.`;
  const open = `“${oars.text}” may not have been moved. Too many requests at once. Try again.`;
  expect(notice(root), "the other one has no answer yet").toBe(`${open} ${known}`);
  expect(said(root), "only what is new is said").toBe(known);
  refuse(socket, early, "started", "It says so once.");
  expect(notice(root)).toBe(`${open} ${known}`);
  // The follow-up that was refused is gone. What is said about the other one stays.
  queue(socket, [winds, oars], {
    dropped: [{ id: bag.id, requestId: bag.requestId, reason: "withdrawn" }],
  });
  expect(notice(root)).toBe(open);
  queue(socket, [oars, winds], { moved: mine(socket, oars) });
  expect(notice(root)).toBeUndefined();
  queue(socket, [winds, bag, oars]);

  move(root, oars, "first");
  limited();
  const first = mine(socket, oars);
  move(root, oars, "first");
  refuse(socket, first, "anchor_gone", because);
  expect(notice(root), "the new try has no answer yet").toBeUndefined();
  expect(order(root)).toEqual([oars.id, winds.id, bag.id]);
});

test("of several moves it blames none, and the ones that are made after all do not hide it", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  move(root, bag, "first");
  socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  expect(order(root)).toEqual([winds.id, bag.id, oars.id]);
  expect(store(root).moving).toEqual({});
  const words = "Some follow-ups may not have been moved. Too many requests at once. Try again.";
  expect(notice(root)).toBe(words);
  expect(said(root)).toBe(words);
  // The host got only the second one.
  queue(socket, [bag, winds, oars], { moved: mine(socket, bag) });
  expect(order(root)).toEqual([bag.id, winds.id, oars.id]);
  expect(said(root)).toBe("Follow-up moved");
  expect(notice(root), "the other one was not made").toBe(
    `“${oars.text}” may not have been moved. Too many requests at once. Try again.`,
  );
});

test("with one move in each of two chats it blames neither, and each chat keeps its own words", () => {
  const { root, socket } = waiting();
  const other = "sess-aeaea";
  const [herbs, pigs] = [
    { id: "fu-herbs", text: "Ask Circe about the herbs", queuedAt: 4 },
    { id: "fu-pigs", text: "Count the crew again", queuedAt: 5 },
  ];
  socket.deliver({ type: "session_queue", sessionId: other, followUps: [herbs, pigs] });
  const limited = () =>
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  move(root, oars, "first");
  root.connection.moveFollowUp(other, pigs.id, "first", pigs.text);
  limited();
  const words = (entry: { text: string }) =>
    `“${entry.text}” may not have been moved. Too many requests at once. Try again.`;
  expect(store(root).moving).toEqual({});
  expect(notice(root)).toBe(words(oars));
  expect(notice(root, other)).toBe(words(pigs));
  expect(store(root).announcement, "only the open chat's is heard").toMatchObject({
    sessionId: S,
    text: words(oars),
  });

  // The host made the other chat's move after all: this one's words stay.
  socket.deliver({
    type: "session_queue",
    sessionId: other,
    followUps: [pigs, herbs],
    moved: mine(socket, pigs),
  });
  expect(notice(root, other)).toBeUndefined();
  expect(notice(root)).toBe(words(oars));

  // Moving on in one chat leaves the other's words and answers alone, too.
  root.connection.moveFollowUp(other, herbs.id, "first", herbs.text);
  expect(notice(root)).toBe(words(oars));
  refuse(socket, mine(socket, oars), "started", "The agent has started this follow-up.");
  expect(notice(root)).toBe(`“${oars.text}” was not moved. The agent has started this follow-up.`);
});

test("of a move and a deletion it blames neither, and the words go when both are answered", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  root.connection.withdrawFollowUp(S, bag.id, bag.text);
  socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  const words =
    "Some follow-ups may not have been deleted or moved. Too many requests at once. Try again.";
  expect(notice(root)).toBe(words);
  expect(said(root)).toBe(words);
  queue(socket, [oars, winds, bag], { moved: mine(socket, oars) });
  expect(notice(root), "the deletion has no answer yet").toBe(
    `“${bag.text}” may not have been deleted. Too many requests at once. Try again.`,
  );
  queue(socket, [oars, winds], {
    dropped: [{ id: bag.id, requestId: bag.requestId, reason: "withdrawn" }],
  });
  expect(notice(root)).toBeUndefined();
});

test("a move is not blamed while an editor waits for the host's text, only once that has come", () => {
  const { root, socket } = busy();
  hello(socket);
  const editable = { ...winds, editable: true };
  queue(socket, [editable, bag, oars]);
  const limited = () =>
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  const words = (sure: boolean) =>
    `“${oars.text}” ${sure ? "was not" : "may not have been"} moved. Too many requests at once. Try again.`;
  const text = () =>
    socket.deliver({
      type: "follow_up_text",
      sessionId: S,
      followUpId: winds.id,
      editId: store(root).edits[S]!.editId,
      text: winds.text,
      textVersion: 0,
    });
  root.connection.followUpEdits.begin(S, winds.id, winds.text);
  expect(store(root).edits[S]?.state, "its whole text is known, so it can be typed in").toBe(
    "editing",
  );
  move(root, oars, "first");
  limited();
  expect(notice(root), "the editor's frame may have been the refused one").toBe(words(false));
  text();
  move(root, oars, "first");
  limited();
  expect(notice(root), "the move was the only thing asked for").toBe(words(true));
});

test("an opening that was refused while the reader types is asked again, and its answer ends the doubt", () => {
  vi.useFakeTimers();
  const { root, socket } = busy();
  hello(socket);
  queue(socket, [{ ...winds, editable: true }, bag, oars]);
  const limited = () =>
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  const holds = () =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "follow_up_hold");
  root.connection.followUpEdits.begin(S, winds.id, winds.text);
  root.connection.followUpEdits.type(S, "Ask Aeolus twice");
  limited();
  vi.advanceTimersByTime(1_000);
  expect(holds(), "a renewal would get no answer").toHaveLength(2);
  expect(holds()[1]).toEqual(holds()[0]);
  const { editId } = store(root).edits[S]!;
  socket.deliver({
    type: "follow_up_text",
    sessionId: S,
    followUpId: winds.id,
    editId,
    text: winds.text,
    textVersion: 0,
  });
  expect(store(root).edits[S]?.draft).toBe("Ask Aeolus twice");
  move(root, oars, "first");
  limited();
  expect(notice(root)).toBe(`“${oars.text}” was not moved. Too many requests at once. Try again.`);
});

test("an opening that was refused and then saved over is no longer waited for once the save is answered", () => {
  vi.useFakeTimers();
  const { root, socket } = busy();
  hello(socket);
  queue(socket, [{ ...winds, editable: true }, bag, oars]);
  const limited = () =>
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  root.connection.followUpEdits.begin(S, winds.id, winds.text);
  root.connection.followUpEdits.type(S, "Ask Aeolus twice");
  limited();
  root.connection.followUpEdits.save(S);
  socket.deliver({
    type: "follow_up_refused",
    sessionId: S,
    followUpId: winds.id,
    action: "replace",
    editId: store(root).edits[S]!.editId,
    code: "queue_full",
    message: "The queue has no room for a text this long.",
  });
  expect(store(root).edits[S]).toMatchObject({ state: "editing", draft: "Ask Aeolus twice" });
  move(root, oars, "first");
  limited();
  expect(notice(root)).toBe(`“${oars.text}” was not moved. Too many requests at once. Try again.`);
});

test("a follow-up that was moved and then deleted is named: both requests are about that one", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  root.connection.withdrawFollowUp(S, oars.id, oars.text);
  socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  expect(notice(root)).toBe(
    `“${oars.text}” may not have been deleted or moved. Too many requests at once. Try again.`,
  );
});

test("a refusal on a new connection is not about what an earlier one left open", () => {
  const { root, socket } = waiting();
  const other = "sess-aeaea";
  const [herbs, pigs] = [
    { id: "fu-herbs", text: "Ask Circe about the herbs", queuedAt: 4 },
    { id: "fu-pigs", text: "Count the crew again", queuedAt: 5 },
  ];
  const theirQueue = (followUps: object[]) =>
    socket.deliver({ type: "session_queue", sessionId: other, followUps });
  theirQueue([herbs, pigs]);
  move(root, oars, "first");
  root.connection.withdrawFollowUp(S, bag.id, bag.text);
  hello(socket);
  // This chat has had no report since.
  theirQueue([herbs, pigs]);
  root.connection.moveFollowUp(other, pigs.id, "first", pigs.text);
  socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  expect(notice(root, other)).toBe(
    `“${pigs.text}” was not moved. Too many requests at once. Try again.`,
  );
  expect(notice(root)).toBeUndefined();
  expect(Object.keys(store(root).removing), "its next report still says").toEqual([bag.id]);
  queue(socket, [winds, bag, oars]);
  expect(notice(root)).toBe(
    `“${bag.text}” was not deleted. ${LOST} “${oars.text}” may not have been moved. ${LOST}`,
  );
});

test("a move is numbered as in the list, which leaves out a follow-up the agent took from its editor", () => {
  const { root, socket } = busy();
  hello(socket);
  const editable = { ...winds, editable: true };
  queue(socket, [editable, bag, oars]);
  root.connection.followUpEdits.begin(S, winds.id, winds.text);
  root.connection.followUpEdits.type(S, "Ask Aeolus twice");
  const { editId } = store(root).edits[S]!;
  socket.deliver({
    type: "follow_up_refused",
    sessionId: S,
    followUpId: winds.id,
    editId,
    action: "hold",
    code: "started",
    message: "Its turn has already started.",
  });
  const before = said(root);
  expect(before, "the draft is all that is left of it").toContain("Your change was not saved.");
  move(root, oars, "first");
  // The host has it until its turn starts, and nothing goes before it.
  queue(socket, [editable, oars, bag], { moved: mine(socket, oars) });
  expect(said(root), "it is the first row, as it was").toBe(before);
  // Another client was faster with a move of its own.
  move(root, bag, "first");
  queue(socket, [editable, oars, bag], { moved: mine(socket, bag) });
  expect(said(root), "the third entry is the second row").toBe("Follow-up moved to position 2");
});

test("a move does not take back why a deletion was refused", () => {
  const { root, socket } = waiting();
  root.connection.withdrawFollowUp(S, oars.id, oars.text);
  socket.deliver({
    type: "follow_up_refused",
    sessionId: S,
    followUpId: oars.id,
    action: "withdraw",
    code: "not_pending",
    message: "This follow-up is no longer pending.",
  });
  queue(socket, [oars, winds, bag], { moved: theirs(oars) });
  expect(notice(root)).toContain("was not deleted");
});

test("another account keeps none of it", () => {
  const { root, socket } = busy();
  hello(socket, { principalKey: "odysseus" });
  queue(socket, [winds, bag, oars]);
  move(root, oars, "first");
  hello(socket, { principalKey: "penelope" });
  expect(store(root).moving).toEqual({});
  queue(socket, [winds, bag, oars]);
  expect(order(root)).toEqual([winds.id, bag.id, oars.id]);
  expect(notice(root)).toBeUndefined();
});
