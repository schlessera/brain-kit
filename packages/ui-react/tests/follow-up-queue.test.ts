/**
 * Pending follow-ups on the client (#1002): the host's `session_queue`
 * reports become pills, a started follow-up enters the transcript once, at
 * the point its turn starts, and nothing is drawn twice when history replays.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { BrainUiRoot } from "../src/root.js";
import { sendReask } from "../src/components/chat/reask-send.js";
import { pendingView } from "../src/components/chat/composer-row.js";
import { noticeText } from "../src/stores/follow-up-notice.js";
import {
  S,
  Socket,
  bag,
  busy,
  closeRoots,
  messages,
  pending,
  users,
  winds,
} from "./follow-up-root.js";
import { permitImage, photoSetFile } from "./photo-set-fixtures.js";

afterEach(closeRoots);

test("the host's report is the pending stack, and none of it is in the chat", () => {
  const { root, socket } = busy();
  expect(root.stores.connection.getState().followUpQueue).toBe(true);
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
  expect(pending(root).map((f) => f.text)).toEqual([winds.text, bag.text]);
  expect(pending(root).every((f) => f.confirmed)).toBe(true);
  expect(users(root)).toEqual(["Chart the way home"]);
});

test("the host's label reaches the pill once it arrives, and the start of the text stands in until then (#1004)", () => {
  const { root, socket } = busy();
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
  expect(pending(root).map(pendingView)).toEqual([
    { id: winds.id, text: winds.text },
    { id: bag.id, text: bag.text },
  ]);
  // The label arrives as a change to the queue, with no announcement.
  const announced = root.stores.followUp.getState().announcement;
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [{ ...winds, label: "West wind" }, bag],
  });
  expect(pending(root).map(pendingView)).toEqual([
    { id: winds.id, text: winds.text, label: "West wind" },
    { id: bag.id, text: bag.text },
  ]);
  expect(root.stores.followUp.getState().announcement).toBe(announced);
});

test("a photo set sent while the agent works is named as one, and enters the chat as one (#6586)", () => {
  const { root, socket } = busy();
  const set = photoSetFile(37);
  const attachmentFiles = [permitImage, set];
  const attachments = [{ previewUrl: "data:,", mediaType: "image/png" }];
  const sent = { requestId: "req-labels", text: "", queuedAt: 3 };
  root.stores.followUp.getState().addLocal(S, {
    ...sent,
    source: "typed",
    attachments,
    attachmentFiles,
  });
  const named = () => pending(root).map((f) => pendingView(f).text);
  expect(named(), "before the host's report").toEqual(["37 photos, 1 image, 1 file"]);
  // The host counts the user's image, and none of the set's contact sheets (#6584).
  const reported = { ...sent, id: "fu-labels", attachmentCount: 1, fileCount: 2 };
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [reported] });
  expect(named(), "as the host reports it").toEqual(["37 photos, 1 image, 1 file"]);
  socket.sent.length = 0;
  const started = { ...reported, turnId: "turn-2" };
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [], started });
  const placed = messages(root).findLast((m) => m.role === "user")!;
  expect(placed.requestId).toBe("req-labels");
  expect(placed.attachmentFiles).toEqual(attachmentFiles);
  expect(placed.attachments).toEqual(attachments);
});

test("a started follow-up leaves the stack and enters the chat once, after the turn it waited for", () => {
  const { root, socket } = busy();
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [bag],
    started: { ...winds, turnId: "turn-2" },
  });

  expect(pending(root).map((f) => f.id)).toEqual(["fu-bag"]);
  expect(messages(root).map((m) => [m.role, m.content])).toEqual([
    ["user", "Chart the way home"],
    ["assistant", "Plotting the course"],
    ["user", winds.text],
    ["assistant", ""],
  ]);
  expect(messages(root)[2]!.requestId).toBe("req-winds");
  expect(root.stores.followUp.getState().announcement?.text).toBe("Follow-up sent to the agent");

  // The turn's own frames land in the message opened for it, not in a second one.
  socket.deliver({
    type: "session_info",
    sessionId: S,
    isNew: false,
    turnId: "turn-2",
    requestId: "req-winds",
  });
  socket.deliver({
    type: "text_delta",
    sessionId: S,
    turnId: "turn-2",
    text: "The west wind holds",
  });
  expect(users(root)).toEqual(["Chart the way home", winds.text]);
  expect(messages(root).at(-1)!.content).toBe("The west wind holds");

  // A repeated report and a history replay that already holds it draw nothing twice.
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [bag],
    started: { ...winds, turnId: "turn-2" },
  });
  expect(users(root)).toEqual(["Chart the way home", winds.text]);
  socket.deliver({
    type: "session_history",
    sessionId: S,
    messages: [
      { role: "user", content: "Chart the way home", toolCalls: [] },
      { role: "assistant", content: "Plotting the course", toolCalls: [] },
      { role: "user", content: winds.text, toolCalls: [] },
    ],
  });
  expect(users(root)).toEqual(["Chart the way home", winds.text]);
  expect(pending(root).map((f) => f.id)).toEqual(["fu-bag"]);
});

test("a message sent while busy shows at once, then becomes the host's entry without doubling", () => {
  const { root, socket } = busy();
  const followUps = root.stores.followUp.getState();
  followUps.addLocal(S, { requestId: "req-bag", text: bag.text, source: "typed", queuedAt: 3 });
  expect(pending(root)).toEqual([
    expect.objectContaining({ id: "local:req-bag", confirmed: false }),
  ]);
  expect(root.stores.followUp.getState().announcement?.text).toBe("Follow-up queued");
  socket.deliver({ type: "status", sessionId: S, status: "queued", requestId: "req-bag" });
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [bag] });
  expect(pending(root)).toEqual([expect.objectContaining({ id: "fu-bag", confirmed: true })]);
  expect(users(root)).toEqual(["Chart the way home"]);
});

test("a message drawn as an ordinary send that the host queued moves out of the chat, and back in when it starts", () => {
  const { root, socket } = busy();
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds] });
  // The turn's result arrives, so the transcript stops streaming, but the
  // host still holds `winds` and has not handed it over yet.
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  const chat = root.stores.chat.getState();
  expect(chat.buffers[S]!.isStreaming).toBe(false);
  // The composer's ordinary path: the message and an empty reply for it.
  chat.addUserMessage(S, bag.text, "typed", undefined, { requestId: "req-bag" });
  chat.startAssistantMessage(S, undefined, "req-bag");
  socket.deliver({ type: "status", sessionId: S, status: "queued", requestId: "req-bag" });
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });

  expect(users(root)).toEqual(["Chart the way home"]);
  expect(messages(root).map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(root.stores.chat.getState().buffers[S]!.isStreaming).toBe(false);
  expect(pending(root).map((f) => f.id)).toEqual(["fu-winds", "fu-bag"]);

  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [bag],
    started: { ...winds, turnId: "turn-2" },
  });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-2",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    started: { ...bag, turnId: "turn-3" },
  });
  // In the order the agent received them, each once.
  expect(users(root)).toEqual(["Chart the way home", winds.text, bag.text]);
  expect(pending(root)).toEqual([]);
});

test("a re-asked answer sent behind a queued follow-up moves to the stack, then enters the chat once, in order", () => {
  const { root, socket } = busy();
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds] });
  const sent: Array<{ requestId?: string; text: string }> = [];
  sendReask(root.stores, S, "Yes: keep the bag shut", (msg) => {
    sent.push(msg as never);
  });
  const requestId = sent[0]!.requestId!;
  expect(requestId, "correlated like a composer send").toBeTruthy();
  socket.deliver({ type: "status", sessionId: S, status: "queued", requestId });
  const answer = { id: "fu-answer", requestId, text: "Yes: keep the bag shut", queuedAt: 5 };
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, answer] });
  expect(users(root)).toEqual(["Chart the way home"]);
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [answer],
    started: { ...winds, turnId: "turn-2" },
  });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-2",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    started: { ...answer, turnId: "turn-3" },
  });
  expect(users(root)).toEqual(["Chart the way home", winds.text, "Yes: keep the bag shut"]);
});

test("moving one of two drawn sends out of the chat keeps the running reply streaming", () => {
  const { root, socket } = busy();
  const sent: Array<{ requestId?: string }> = [];
  sendReask(root.stores, S, "Yes: keep the bag shut", (msg) => {
    sent.push(msg as never);
  });
  sendReask(root.stores, S, "And count the oars", (msg) => {
    sent.push(msg as never);
  });
  const [first] = sent.map((m) => m.requestId!);
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [{ id: "fu-1", requestId: first, text: "Yes: keep the bag shut", queuedAt: 5 }],
  });
  expect(root.stores.chat.getState().buffers[S]!.isStreaming, "turn-1 is still writing").toBe(true);
  socket.deliver({ type: "text_delta", sessionId: S, turnId: "turn-1", text: " and the Sirens" });
  expect(messages(root).filter((m) => m.role === "assistant")).toHaveLength(1);
});

test("a refused follow-up was never pending", () => {
  const { root, socket } = busy();
  root.stores.followUp
    .getState()
    .addLocal(S, { requestId: "req-bag", text: bag.text, source: "typed", queuedAt: 3 });
  socket.deliver({
    type: "error",
    sessionId: S,
    code: "SESSION_QUEUE_FULL",
    requestId: "req-bag",
    message: "This session's queue is full.",
  });
  expect(pending(root)).toEqual([]);
  expect(users(root)).toEqual(["Chart the way home"]);
});

test("a follow-up that ran at once because the session had just gone idle enters the chat when its turn starts", () => {
  const { root, socket } = busy();
  root.stores.followUp
    .getState()
    .addLocal(S, { requestId: "req-bag", text: bag.text, source: "typed", queuedAt: 3 });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_info",
    sessionId: S,
    isNew: false,
    turnId: "turn-2",
    requestId: "req-bag",
  });
  expect(pending(root)).toEqual([]);
  expect(users(root)).toEqual(["Chart the way home", bag.text]);
});

test("a follow-up whose turn fails before naming itself still enters the chat above the failure", () => {
  const { root, socket } = busy();
  root.stores.followUp
    .getState()
    .addLocal(S, { requestId: "req-bag", text: bag.text, source: "typed", queuedAt: 3 });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  // The session had gone idle, so it ran at once, and failed at start-up.
  socket.deliver({
    type: "error",
    sessionId: S,
    turnId: "turn-2",
    requestId: "req-bag",
    code: "BACKEND_ERROR",
    message: "The runtime did not start.",
  });
  expect(pending(root)).toEqual([]);
  expect(users(root)).toEqual(["Chart the way home", bag.text]);
});

test("a dropped follow-up leaves with its reason", () => {
  const { root, socket } = busy();
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    dropped: [
      { id: "fu-winds", requestId: "req-winds", reason: "Cancelled by user" },
      { id: "fu-bag", requestId: "req-bag", reason: "Cancelled by user" },
    ],
  });
  expect(pending(root)).toEqual([]);
  expect(root.stores.followUp.getState().announcement?.text).toBe(
    "Follow-up dropped: Cancelled by user",
  );
  expect(users(root)).toEqual(["Chart the way home"]);
});

test("a new connection retains the old stack until the host reports its current queue", () => {
  const { root, socket } = busy();
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
  // A hello opens every connection, so it is the reload's first frame.
  socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: { followUpQueue: true } });
  expect(
    pending(root).map((f) => f.id),
    "hello cannot erase pending pills before a queue report",
  ).toEqual(["fu-winds", "fu-bag"]);
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [bag] });
  expect(pending(root).map((f) => f.id)).toEqual(["fu-bag"]);
});

test("accepted follow-up previews survive reconnect and are released when a fresh report excludes them", () => {
  const revoked: string[] = [];
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  try {
    const { root, socket } = busy();
    const image = (name: string) => [{ previewUrl: `blob:ithaca/${name}`, mediaType: "image/png" }];
    const followUps = root.stores.followUp.getState();
    followUps.addLocal(S, {
      requestId: "req-winds",
      text: winds.text,
      source: "typed",
      attachments: image("chart"),
      queuedAt: 1,
    });
    followUps.addLocal(S, {
      requestId: "req-bag",
      text: bag.text,
      source: "typed",
      attachments: image("bag"),
      queuedAt: 2,
    });
    followUps.addLocal(S, {
      requestId: "req-oars",
      text: "Count the oars",
      source: "typed",
      attachments: image("oars"),
      queuedAt: 3,
    });
    socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
    socket.deliver({
      type: "session_queue",
      sessionId: S,
      followUps: [bag],
      dropped: [{ id: "fu-winds", requestId: "req-winds", reason: "Cancelled by user" }],
    });
    expect(revoked).toEqual(["blob:ithaca/chart"]);
    // A new connection: `bag` was accepted, `oars` was never confirmed and is
    // still the composer's draft.
    socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: { followUpQueue: true } });
    expect(revoked, "hello preserves accepted previews until the queue is known").toEqual([
      "blob:ithaca/chart",
    ]);
    socket.deliver({ type: "session_queue", sessionId: S, followUps: [] });
    expect(revoked).toEqual(["blob:ithaca/chart", "blob:ithaca/bag"]);
    expect(pending(root).map((f) => f.requestId)).toEqual(["req-oars"]);
  } finally {
    URL.revokeObjectURL = original;
  }
});

test("a remote follow-up has its originals at turn start and still recovers unreported tracks (#6626)", () => {
  const { root, socket } = busy();
  const attachmentFiles = [photoSetFile(29)];
  const entry = { ...winds, fileCount: 2, attachmentFiles };
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [entry] });
  expect(pending(root)[0]?.attachmentFiles).toEqual(attachmentFiles);
  socket.sent.length = 0;
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    started: { ...entry, turnId: "turn-2" },
  });
  expect(messages(root).findLast((m) => m.role === "user")?.attachmentFiles).toEqual(
    attachmentFiles,
  );
  const resumes = () =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "session_resume");
  expect(resumes()).toEqual([]);
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-2",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  expect(resumes()).toEqual([{ type: "session_resume", sessionId: S }]);
});

test("another client's follow-up with files is read again from history once its turn ends", () => {
  const { root, socket } = busy();
  const resumes = () =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "session_resume");
  const shared = { id: "fu-log", requestId: "req-log", text: "", fileCount: 1, queuedAt: 3 };
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [shared] });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    started: { ...shared, turnId: "turn-2" },
  });
  expect(resumes()).toEqual([]);
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-2",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  expect(resumes()).toEqual([{ type: "session_resume", sessionId: S }]);
  expect(root.stores.followUp.getState().pending[S]).toBeUndefined();
});

test("the history refresh waits until nothing else is queued in the session", () => {
  const { socket } = busy();
  const resumes = () =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "session_resume");
  const files = { id: "fu-log", requestId: "req-log", text: "", fileCount: 1, queuedAt: 3 };
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [bag],
    started: { ...files, turnId: "turn-2" },
  });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-2",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  // `bag` is about to start: a replay now could land over its live frames.
  expect(resumes()).toEqual([]);
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    started: { ...bag, turnId: "turn-3" },
  });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-3",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  expect(resumes()).toEqual([{ type: "session_resume", sessionId: S }]);
});

test("a deferred refresh runs when the last pending entry is dropped instead of run", () => {
  const { socket } = busy();
  const resumes = () =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "session_resume");
  const files = { id: "fu-log", requestId: "req-log", text: "", fileCount: 1, queuedAt: 3 };
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-1",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [bag],
    started: { ...files, turnId: "turn-2" },
  });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-2",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  expect(resumes()).toEqual([]);
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    dropped: [{ id: "fu-bag", requestId: "req-bag", reason: "Its sender was signed out." }],
  });
  expect(resumes()).toEqual([{ type: "session_resume", sessionId: S }]);
});

test("a long text this client sent shows whole, though the host reports only its head", () => {
  const { root, socket } = busy();
  const whole = `Sing of the raft: ${"the timber, the sail, the stars. ".repeat(400)}`;
  root.stores.followUp
    .getState()
    .addLocal(S, { requestId: "req-song", text: whole, source: "typed", queuedAt: 3 });
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [
      {
        id: "fu-song",
        requestId: "req-song",
        text: `${whole.slice(0, 7_900)}\n…[${whole.length - 7_900} chars elided]`,
        textTruncated: true,
        queuedAt: 3,
      },
    ],
  });
  expect(pending(root)).toEqual([
    expect.objectContaining({ id: "fu-song", text: whole, confirmed: true }),
  ]);
  expect(pending(root)[0]!).not.toHaveProperty("textTruncated");
});

test("each session whose started follow-up arrived incomplete reads its own history again", () => {
  const { root, socket } = busy();
  const S2 = "sess-scheria";
  socket.deliver({
    type: "session_history",
    sessionId: S2,
    messages: [{ role: "user", content: "Plan the feast at Scheria", toolCalls: [] }],
  });
  const resumes = () =>
    socket.sent
      .map((raw) => JSON.parse(raw))
      .filter((f) => f.type === "session_resume")
      .map((f) => f.sessionId);
  const files = { id: "fu-log", requestId: "req-log", text: "", fileCount: 1, queuedAt: 3 };
  const long = {
    id: "fu-song",
    requestId: "req-song",
    text: "Sing of the raft\n…[190000 chars elided]",
    textTruncated: true,
    queuedAt: 4,
  };
  socket.deliver({
    type: "session_queue",
    sessionId: S,
    followUps: [],
    started: { ...files, turnId: "turn-2" },
  });
  socket.deliver({
    type: "session_queue",
    sessionId: S2,
    followUps: [],
    started: { ...long, turnId: "turn-9" },
  });
  expect(root.stores.chat.getState().buffers[S2]!.messages.at(-2)!.content).toBe(long.text);
  socket.deliver({
    type: "result",
    sessionId: S2,
    turnId: "turn-9",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  socket.deliver({
    type: "result",
    sessionId: S,
    turnId: "turn-2",
    outcome: "success",
    isError: false,
    durationMs: 1,
    numTurns: 1,
  });
  expect(resumes()).toEqual([S2, S]);
});

test("a different principal or unsupported host discards the previous pending queue", () => {
  const { root, socket } = busy();
  const hello = (principalKey: string, supported = true) =>
    socket.deliver({
      type: "server_hello",
      protocolRev: 5,
      principalKey,
      capabilities: { followUpQueue: supported },
    });
  hello("odysseus");
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds] });
  hello("odysseus");
  expect(pending(root).map((f) => f.id)).toEqual([winds.id]);
  hello("penelope");
  expect(pending(root)).toEqual([]);
  socket.deliver({ type: "session_queue", sessionId: S, followUps: [bag] });
  hello("penelope", false);
  expect(pending(root)).toEqual([]);
});

test("accepted follow-ups whose first report was lost settle on an empty recovery queue", () => {
  const { root, socket } = busy();
  const revoked: string[] = [];
  const original = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  try {
    root.stores.followUp.getState().addLocal(S, {
      requestId: winds.requestId,
      text: winds.text,
      source: "typed",
      queuedAt: 1,
      attachments: [{ previewUrl: "blob:ithaca/winds", mediaType: "image/png" }],
    });
    socket.deliver({ type: "status", sessionId: S, status: "queued", requestId: winds.requestId });
    expect(
      pending(root).map((f) => f.requestId),
      "a nonempty accepted local pill is guarded",
    ).toEqual([winds.requestId]);
    expect(root.stores.followUp.getState().reported[S]).toBeUndefined();
    socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: { followUpQueue: true } });
    expect(pending(root)).toHaveLength(1);
    socket.deliver({ type: "session_queue", sessionId: S, followUps: [] });
    expect(pending(root), "an accepted but unreported follow-up is no longer pending").toEqual([]);
    expect(revoked, "settled accepted previews are released").toEqual(["blob:ithaca/winds"]);
  } finally {
    URL.revokeObjectURL = original;
  }
});

describe("deleting a pending follow-up (#6568)", () => {
  const actions = { chatRequestAck: true, followUpQueue: true, followUpActions: true };
  const hello = (socket: Socket, extra: Record<string, unknown> = {}) =>
    socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: actions, ...extra });
  const queue = (socket: Socket, followUps: object[], change: object = {}) =>
    socket.deliver({ type: "session_queue", sessionId: S, followUps, ...change });
  const refuse = (socket: Socket, id: string, code: string, message: string) =>
    socket.deliver({
      type: "follow_up_refused",
      sessionId: S,
      followUpId: id,
      action: "withdraw",
      code,
      message,
    });
  const store = (root: BrainUiRoot) => root.stores.followUp.getState();
  const notice = (root: BrainUiRoot, session = S) => noticeText(store(root).notices[session]);
  const asked = (socket: Socket) =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "follow_up_withdraw");
  const del = (root: BrainUiRoot, entry: { id: string; text: string }) =>
    root.connection.withdrawFollowUp(S, entry.id, entry.text);
  /** The busy session with both follow-ups pending on a host that can delete them. */
  function waiting() {
    const { root, socket } = busy();
    hello(socket);
    queue(socket, [winds, bag]);
    return { root, socket };
  }

  test("the host is asked once, and the follow-up stays listed until the host says it is gone", () => {
    const { root, socket } = waiting();
    del(root, winds);
    del(root, winds);
    expect(asked(socket)).toEqual([
      { type: "follow_up_withdraw", sessionId: S, followUpId: winds.id },
    ]);
    expect(pending(root).map((f) => f.id)).toEqual([winds.id, bag.id]);
    expect(Object.keys(store(root).removing)).toEqual([winds.id]);
    queue(socket, [bag], {
      dropped: [{ id: winds.id, requestId: winds.requestId, reason: "withdrawn" }],
    });
    expect(pending(root).map((f) => f.id)).toEqual([bag.id]);
    expect(store(root).removing).toEqual({});
    expect(store(root).announcement?.text).toBe("Follow-up deleted");
    expect(users(root), "it never entered the chat").toEqual(["Chart the way home"]);
  });

  test("another client's deletion leaves the list here too, and says so", () => {
    const { root, socket } = waiting();
    queue(socket, [winds], {
      dropped: [{ id: bag.id, requestId: bag.requestId, reason: "withdrawn" }],
    });
    expect(pending(root).map((f) => f.id)).toEqual([winds.id]);
    expect(store(root).announcement?.text).toBe("Follow-up deleted");
  });

  test("a deletion the agent was faster than is refused in the host's words, and the message is in the chat once", () => {
    const { root, socket } = waiting();
    del(root, winds);
    queue(socket, [bag], {
      started: { ...winds, turnId: "turn-2" },
    });
    expect(notice(root), "the host has not answered the deletion yet").toBeUndefined();
    refuse(socket, winds.id, "started", "Its turn has already started.");
    const words = `“${winds.text}” was not deleted. Its turn has already started.`;
    expect(notice(root)).toBe(words);
    expect(Object.keys(store(root).notices)).toEqual([S]);
    expect(store(root).announcement?.text).toBe(words);
    expect(store(root).removing).toEqual({});
    expect(users(root)).toEqual(["Chart the way home", winds.text]);
  });

  test("two refused deletions are both named, also when the reason is the same", () => {
    const { root, socket } = waiting();
    const because = "Its turn has already started.";
    del(root, winds);
    del(root, bag);
    refuse(socket, winds.id, "started", because);
    refuse(socket, bag.id, "started", because);
    expect(notice(root)).toBe(
      `“${winds.text}” was not deleted. ${because} “${bag.text}” was not deleted. ${because}`,
    );
  });

  test("a refusal nobody here is waiting for says nothing", () => {
    const { root, socket } = waiting();
    del(root, winds);
    queue(socket, [bag], {
      dropped: [{ id: winds.id, requestId: winds.requestId, reason: "withdrawn" }],
    });
    refuse(socket, winds.id, "not_pending", "This follow-up is no longer pending.");
    expect(notice(root)).toBeUndefined();
    expect(store(root).announcement?.text).toBe("Follow-up deleted");
  });

  test("a host without the capability, and a follow-up it has not reported, are never asked", () => {
    const { root, socket } = busy();
    queue(socket, [winds]);
    del(root, winds);
    expect(asked(socket)).toEqual([]);
    hello(socket);
    store(root).addLocal(S, {
      requestId: bag.requestId,
      text: bag.text,
      source: "typed",
      queuedAt: 2,
    });
    expect(pending(root).map(pendingView)).toEqual([
      { id: winds.id, text: winds.text },
      { id: `local:${bag.requestId}`, text: bag.text, busy: "sending" },
    ]);
    del(root, { id: `local:${bag.requestId}`, text: bag.text });
    expect(asked(socket)).toEqual([]);
    del(root, winds);
    expect(asked(socket)).toHaveLength(1);
  });

  test("without a connection the reader is told at once", () => {
    const { root, socket } = waiting();
    socket.close();
    del(root, bag);
    expect(asked(socket)).toEqual([]);
    expect(notice(root)).toBe(`“${bag.text}” was not deleted. The app is not connected.`);
    expect(store(root).removing).toEqual({});
  });

  test("a new connection's host is not asked before it has said that it can", () => {
    const { root, socket } = waiting();
    socket.close();
    root.connection.reconnectNow();
    const next = Socket.instances.at(-1)!;
    next.open();
    expect(next, "a second socket").not.toBe(socket);
    del(root, bag);
    expect(asked(next)).toEqual([]);
    expect(notice(root)).toBe(`“${bag.text}” was not deleted. The app is not connected.`);
    hello(next);
    del(root, bag);
    expect(asked(next)).toHaveLength(1);
  });

  test("after a lost connection the next report says what became of it", () => {
    const { root, socket } = waiting();
    del(root, winds);
    del(root, bag);
    hello(socket);
    expect(Object.keys(store(root).removing), "not known yet").toEqual([winds.id, bag.id]);
    queue(socket, [bag]);
    expect(pending(root).map((f) => f.id)).toEqual([bag.id]);
    expect(store(root).removing).toEqual({});
    expect(notice(root)).toBe(
      `“${bag.text}” was not deleted. The connection closed before the host answered.`,
    );
  });

  test("a refused frame that names nothing frees every deletion, and a later answer takes the words back", () => {
    const { root, socket } = waiting();
    del(root, winds);
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
    expect(store(root).removing).toEqual({});
    expect(notice(root)).toBe(
      `“${winds.text}” was not deleted. Too many requests at once. Try again.`,
    );
    queue(socket, [bag], {
      dropped: [{ id: winds.id, requestId: winds.requestId, reason: "withdrawn" }],
    });
    expect(notice(root), "the refused frame was another one").toBeUndefined();
  });

  test("with one deletion in each of two chats it blames neither, and each chat keeps its own words", () => {
    const { root, socket } = waiting();
    const other = "sess-aeaea";
    const herbs = { id: "fu-herbs", text: "Ask Circe about the herbs", queuedAt: 4 };
    socket.deliver({ type: "session_queue", sessionId: other, followUps: [herbs] });
    // The open chat's first, so that its words are not the last ones by accident.
    del(root, winds);
    root.connection.withdrawFollowUp(other, herbs.id, herbs.text);
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
    const words = (entry: { text: string }) =>
      `“${entry.text}” may not have been deleted. Too many requests at once. Try again.`;
    expect(store(root).removing).toEqual({});
    expect(notice(root)).toBe(words(winds));
    expect(notice(root, other)).toBe(words(herbs));
    expect(store(root).announcement, "only the open chat's is heard").toMatchObject({
      sessionId: S,
      text: words(winds),
    });
    socket.deliver({
      type: "session_queue",
      sessionId: other,
      followUps: [],
      dropped: [{ id: herbs.id, reason: "withdrawn" }],
    });
    expect(notice(root, other), "it was deleted after all").toBeUndefined();
    expect(notice(root)).toBe(words(winds));
    store(root).dismissNotice(S);
    expect(notice(root)).toBeUndefined();
  });

  test("after a refused frame that named nothing, the host's own refusal replaces the guess", () => {
    const { root, socket } = waiting();
    del(root, winds);
    del(root, bag);
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many messages" });
    queue(socket, [bag], { started: { ...winds, turnId: "turn-2" } });
    refuse(socket, winds.id, "started", "Its turn has already started.");
    const words = `“${winds.text}” was not deleted. Its turn has already started.`;
    const open = `“${bag.text}” may not have been deleted. Too many requests at once. Try again.`;
    expect(notice(root), "the other one has no answer yet").toBe(`${open} ${words}`);
    expect(store(root).announcement?.text).toBe(words);
    refuse(socket, winds.id, "not_pending", "This follow-up is no longer pending.");
    expect(notice(root), "each is answered once").toBe(`${open} ${words}`);
  });

  test("a notice goes when it is dismissed, when another is deleted, and when a message is queued", () => {
    const { root, socket } = waiting();
    const refused = () => {
      del(root, winds);
      refuse(socket, winds.id, "started", "Its turn has already started.");
      expect(notice(root)).toBeDefined();
    };
    refused();
    store(root).dismissNotice(S);
    expect(notice(root)).toBeUndefined();
    refused();
    del(root, bag);
    expect(notice(root)).toBeUndefined();
    refused();
    store(root).addLocal(S, {
      requestId: "req-oars",
      text: "Ship the oars",
      source: "typed",
      queuedAt: 3,
    });
    expect(notice(root)).toBeUndefined();
  });

  test("another account keeps none of it", () => {
    const { root, socket } = busy();
    hello(socket, { principalKey: "odysseus" });
    queue(socket, [winds, bag]);
    del(root, winds);
    refuse(socket, winds.id, "started", "Its turn has already started.");
    del(root, bag);
    hello(socket, { principalKey: "penelope" });
    expect(store(root).removing).toEqual({});
    expect(notice(root)).toBeUndefined();
  });
});
