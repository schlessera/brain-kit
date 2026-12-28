/**
 * Moving a pending follow-up on the client (#6569): the list shows the new
 * order at once, the host's answers settle it, and no answer, and no missing
 * one, leaves it in an order the host does not have.
 */
import { afterEach, expect, test } from "bun:test";
import type { FollowUpPosition } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiRoot } from "../src/root.js";
import { S, Socket, bag, busy, closeRoots, pending, winds } from "./follow-up-root.js";

afterEach(closeRoots);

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
  expect(store(root).notice?.text).toBe(words);
  expect(said(root)).toBe(words);
  // The next one is a new try.
  move(root, oars, "first");
  expect(store(root).notice).toBeNull();
  // A refusal nobody here waits for says nothing.
  refuse(socket, theirs(winds), "not_pending", "This follow-up is no longer pending.");
  expect(store(root).notice).toBeNull();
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
  expect(store(root).notice?.text).toBe(words);
  // Nor does it take the words of a refusal back.
  queue(socket, [winds, oars], { moved: theirs(oars) });
  expect(store(root).notice?.text).toBe(words);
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
  expect(store(root).notice?.text).toBe(`“${oars.text}” was not moved. The app is not connected.`);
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
  expect(store(made.root).notice).toBeNull();

  const undone = lost("first");
  queue(undone.socket, [winds, bag, oars]);
  expect(order(undone.root)).toEqual([winds.id, bag.id, oars.id]);
  expect(store(undone.root).notice?.text).toBe(`“${oars.text}” may not have been moved. ${LOST}`);
  expect(store(undone.root).moving).toEqual({});

  // What it was to run before has left since: whether it was moved cannot be read off the list.
  const adrift = lost({ before: bag.id });
  queue(adrift.socket, [winds, oars]);
  expect(store(adrift.root).notice?.text).toBe(`“${oars.text}” may not have been moved. ${LOST}`);

  // The host made it, and another client's move came after: the list shows the same.
  const later = lost("first");
  queue(later.socket, [bag, oars, winds]);
  expect(order(later.root)).toEqual([bag.id, oars.id, winds.id]);
  expect(store(later.root).notice?.text).toBe(`“${oars.text}” may not have been moved. ${LOST}`);

  const started = lost("first");
  queue(started.socket, [winds, bag]);
  expect(store(started.root).notice, "it ran, wherever it was").toBeNull();
});

test("of several lost moves only the last is judged: it may hide the ones before it", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  move(root, winds, "first");
  hello(socket);
  queue(socket, [winds, oars, bag]);
  expect(store(root).notice).toBeNull();
  expect(store(root).moving).toEqual({});
  expect(order(root)).toEqual([winds.id, oars.id, bag.id]);
});

test("a refused frame that names nothing takes the move back, and a later answer takes the words back", () => {
  const { root, socket } = waiting();
  move(root, oars, "first");
  socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  expect(order(root)).toEqual([winds.id, bag.id, oars.id]);
  expect(store(root).moving).toEqual({});
  expect(store(root).notice?.text).toBe(
    `“${oars.text}” was not moved. Too many requests at once. Try again.`,
  );
  queue(socket, [oars, winds, bag], { moved: mine(socket, oars) });
  expect(store(root).notice, "the refused frame was another one").toBeNull();
});

test("the host's own reason replaces the guess, unless the reader asked again meanwhile", () => {
  const { root, socket } = waiting();
  const limited = () =>
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
  const because = "The follow-up it was to run before has already started.";
  move(root, oars, { before: winds.id });
  limited();
  refuse(socket, mine(socket, oars), "anchor_gone", because);
  expect(store(root).notice?.text).toBe(`“${oars.text}” was not moved. ${because}`);
  expect(said(root)).toBe(`“${oars.text}” was not moved. ${because}`);

  // One of several, too.
  move(root, oars, "first");
  move(root, bag, "first");
  limited();
  const early = mine(socket, bag);
  refuse(socket, early, "started", "The agent has started this follow-up.");
  expect(store(root).notice?.text).toBe(
    `“${bag.text}” was not moved. The agent has started this follow-up.`,
  );
  refuse(socket, early, "started", "It says so once.");
  expect(store(root).notice?.text).not.toContain("once");

  move(root, oars, "first");
  limited();
  const first = mine(socket, oars);
  move(root, oars, "first");
  refuse(socket, first, "anchor_gone", because);
  expect(store(root).notice, "the new try has no answer yet").toBeNull();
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
  expect(store(root).notice?.text).toBe(words);
  expect(said(root)).toBe(words);
  // The host got only the second one.
  queue(socket, [bag, winds, oars], { moved: mine(socket, bag) });
  expect(order(root)).toEqual([bag.id, winds.id, oars.id]);
  expect(said(root)).toBe("Follow-up moved");
  expect(store(root).notice?.text, "the other one was not made").toBe(words);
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
  expect(store(root).notice?.text).toContain("was not deleted");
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
  expect(store(root).notice).toBeNull();
});
