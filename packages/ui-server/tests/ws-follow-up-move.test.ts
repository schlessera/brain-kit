/**
 * Moving a pending follow-up to another place in the queue (#6569), through the
 * real host, run loop and socket handlers. The queue is the run order: every
 * client sees the new one, and the next turns follow it. Every wait runs on a
 * controlled clock.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { FollowUpPosition } from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import {
  BAG,
  CAPABLE,
  closeFollowUps,
  CYCLOPES,
  SESSION,
  setup,
  settle,
  texts,
  until,
  WINDS,
} from "./helpers/pending-follow-ups";

afterEach(closeFollowUps);

type Setup = ReturnType<typeof setup>;
type Client = Awaited<ReturnType<Setup["connect"]>>;

/** The follow-ups' ids by the request each one was sent with. */
const idsOf = (s: Setup) =>
  Object.fromEntries(s.slot().queue.map((entry) => [entry.requestId, entry.followUpId!]));
const move = (
  client: Client,
  followUpId: string,
  to: FollowUpPosition,
  { sessionId = SESSION, moveId = "mv-1" } = {},
) => client.send({ type: "follow_up_move", sessionId, followUpId, moveId, to });
const refusals = (client: Client) =>
  client.frames("follow_up_refused").map((f) => [f.action, f.followUpId, f.code]);

/** Two clients of one chat, with three follow-ups pending behind its running turn. */
async function three() {
  const s = setup();
  const phone = await s.connect(CAPABLE);
  const desk = await s.connect(CAPABLE);
  await s.pending(phone, WINDS, BAG, CYCLOPES);
  const ids = idsOf(s);
  return {
    s,
    phone,
    desk,
    winds: ids["req-winds"]!,
    bag: ids["req-bag"]!,
    eye: ids["req-cyclopes"]!,
  };
}

/** Let every turn the queue still holds run, one after the other. */
async function runOut(s: Setup, turns: number) {
  while (s.prompts.length < turns) {
    const before = s.prompts.length;
    s.finish();
    await until(() => s.prompts.length > before, "the next turn");
  }
  s.finish();
  await until(() => !s.host.coordinator.bySession.has(SESSION), "the chat to be idle");
  return s.prompts.slice(1);
}

describe("moving a follow-up", () => {
  test("the last of three to the head: every client and a reload show it, and the turns follow it", async () => {
    const { s, phone, desk, eye } = await three();
    const before = desk.queue().followUps;
    await move(desk, eye, "first");
    const order = [CYCLOPES[1], WINDS[1], BAG[1]];
    for (const client of [phone, desk]) {
      const report = client.queue();
      expect(texts(report)).toEqual(order);
      expect(report.moved).toEqual({ id: eye, moveId: "mv-1" });
      expect(parseServerMessage(JSON.stringify(report)).ok).toBe(true);
      expect(client.frames("follow_up_refused")).toEqual([]);
    }
    expect(desk.queue().followUps, "nothing else about them changes").toEqual([
      before[2],
      before[0],
      before[1],
    ]);

    const reloaded = await s.connect(CAPABLE);
    await reloaded.send({ type: "session_resume", sessionId: SESSION });
    await until(() => reloaded.frames("session_queue").length > 0);
    expect(texts(reloaded.queue())).toEqual(order);
    expect(reloaded.queue().moved, "it was not moved again").toBeUndefined();

    expect(await runOut(s, 4)).toEqual(order);
  });

  test("before another one, to the end, and to where it already is", async () => {
    const { s, desk, winds, bag, eye } = await three();
    await move(desk, eye, { before: bag });
    expect(texts(desk.queue())).toEqual([WINDS[1], CYCLOPES[1], BAG[1]]);
    await move(desk, winds, "last");
    expect(texts(desk.queue())).toEqual([CYCLOPES[1], BAG[1], WINDS[1]]);
    const reports = desk.frames("session_queue").length;
    await move(desk, bag, { before: winds });
    expect(texts(desk.queue()), "it stays").toEqual([CYCLOPES[1], BAG[1], WINDS[1]]);
    expect(desk.queue().moved, "and its asker is told").toEqual({ id: bag, moveId: "mv-1" });
    expect(desk.frames("session_queue")).toHaveLength(reports + 1);
    expect(await runOut(s, 4)).toEqual([CYCLOPES[1], BAG[1], WINDS[1]]);
  });

  test("two clients that move the same one can each tell their own answer", async () => {
    const { phone, desk, bag, eye } = await three();
    await move(phone, eye, "first", { moveId: "mv-phone" });
    await move(desk, eye, { before: bag }, { moveId: "mv-desk" });
    await move(desk, eye, { before: "no-such-follow-up" }, { moveId: "mv-late" });
    for (const client of [phone, desk])
      expect(client.frames("session_queue").flatMap((f) => f.moved ?? [])).toEqual([
        { id: eye, moveId: "mv-phone" },
        { id: eye, moveId: "mv-desk" },
      ]);
    expect(texts(desk.queue())).toEqual([WINDS[1], CYCLOPES[1], BAG[1]]);
    expect(desk.frames("follow_up_refused").map((f) => f.moveId)).toEqual(["mv-late"]);
  });

  test("a message sent afterwards still goes to the end", async () => {
    const { s, phone, winds } = await three();
    await move(phone, winds, "last");
    await phone.send({
      type: "chat_message",
      text: "Then rest at Aeaea",
      sessionId: SESSION,
      requestId: "req-rest",
    });
    await until(() => s.slot().queue.length === 4);
    expect(texts(phone.queue())).toEqual([BAG[1], CYCLOPES[1], WINDS[1], "Then rest at Aeaea"]);
  });
});

describe("a move and the start of a turn", () => {
  /** Hold the next turn between its follow-up leaving the queue and the agent getting it. */
  function holdHandover(s: Setup) {
    const replay = s.host.failureReplay;
    const begin = replay.begin.bind(replay);
    let start!: () => void;
    const held = new Promise<void>((resolve) => (start = resolve));
    replay.begin = async (...args) => {
      await held;
      return begin(...args);
    };
    return start;
  }

  test("a move that arrives before the head is taken decides which one that is", async () => {
    const { s, desk, winds, eye } = await three();
    s.finish();
    await move(desk, eye, { before: winds });
    await until(() => s.prompts.length === 2);
    expect(refusals(desk)).toEqual([]);
    expect(await runOut(s, 4)).toEqual([CYCLOPES[1], WINDS[1], BAG[1]]);
  });

  test("once the head is taken, it neither moves nor marks a place, and each one runs once", async () => {
    const { s, phone, desk, winds, bag, eye } = await three();
    const start = holdHandover(s);
    s.finish();
    await until(() => s.slot().handingOver?.followUpId === winds);
    await move(desk, winds, "last");
    await move(desk, eye, { before: winds });
    expect(refusals(desk)).toEqual([
      ["move", winds, "started"],
      ["move", eye, "anchor_gone"],
    ]);
    expect(refusals(phone), "only the asker is told").toEqual([]);
    expect(s.slot().queue.map((entry) => entry.followUpId)).toEqual([bag, eye]);
    // The first place that is left is the head.
    await move(desk, eye, "first");
    expect(texts(desk.queue()), "the one being handed over stays first").toEqual([
      WINDS[1],
      CYCLOPES[1],
      BAG[1],
    ]);
    start();
    await until(() => s.prompts.length === 2);
    await move(desk, winds, "last");
    expect(refusals(desk).at(-1), "nor once it runs").toEqual(["move", winds, "started"]);
    expect(await runOut(s, 4)).toEqual([WINDS[1], CYCLOPES[1], BAG[1]]);
  });

  test("a refusal names its reason in words", async () => {
    const { desk, winds } = await three();
    await move(desk, winds, { before: "no-such-follow-up" });
    const [frame] = desk.frames("follow_up_refused");
    expect(frame).toEqual({
      type: "follow_up_refused",
      sessionId: SESSION,
      followUpId: winds,
      action: "move",
      moveId: "mv-1",
      code: "anchor_gone",
      message: "The follow-up it was to go before is no longer pending.",
    });
    expect(parseServerMessage(JSON.stringify(frame)).ok).toBe(true);
  });
});

describe("a move while the queue waits for an edit", () => {
  test("another one moved ahead of the edited one starts at once, and the edited one still waits", async () => {
    const { s, phone, desk, winds, eye } = await three();
    const edit = s.edit(desk, "req-winds");
    await edit.hold();
    await s.endTurnInto(winds);
    await move(phone, eye, "first");
    expect(desk.queue().waiting, "the chat is not waiting any more").toBeUndefined();
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1]).toBe(CYCLOPES[1]);
    await s.endTurnInto(winds);
    await settle();
    expect(s.prompts).toHaveLength(2);
    await edit.save("Ask Aeolus about the west wind only");
    expect(await runOut(s, 4)).toEqual([
      CYCLOPES[1],
      "Ask Aeolus about the west wind only",
      BAG[1],
    ]);
  });

  test("the edited one moved away keeps its hold for the time it is next", async () => {
    const { s, desk, winds } = await three();
    const edit = s.edit(desk, "req-winds");
    await edit.hold();
    await s.endTurnInto(winds);
    await move(desk, winds, "last");
    await until(() => s.prompts.length === 2);
    s.finish();
    await until(() => s.prompts.length === 3);
    expect(s.prompts.slice(1)).toEqual([BAG[1], CYCLOPES[1]]);
    await s.endTurnInto(winds);
    await edit.release();
    await until(() => s.prompts.length === 4);
    expect(s.prompts[3]).toBe(WINDS[1]);
  });
});

describe("who may move what", () => {
  test("a connection that did not declare the capability changes nothing and gets no answer", async () => {
    const { s, eye } = await three();
    const old = await s.connect({ followUpQueue: true });
    const before = old.sent.length;
    await move(old, eye, "first");
    await settle();
    expect(old.sent).toHaveLength(before);
    expect(s.slot().queue.at(-1)!.followUpId).toBe(eye);
  });

  test("a chat of another account is answered as an unknown one is", async () => {
    const { s, phone, eye } = await three();
    const stranger = await s.connect(CAPABLE, "principal-suitor");
    s.host.catalog.sessionOwnedBy = (_sessionId, principalId) => principalId !== "principal-suitor";
    const reports = phone.frames("session_queue").length;
    await move(stranger, eye, "first");
    await move(stranger, eye, "first", { sessionId: "no-such-voyage" });
    expect(refusals(stranger)).toEqual([
      ["move", eye, "not_pending"],
      ["move", eye, "not_pending"],
    ]);
    expect(phone.frames("session_queue"), "its owner sees nothing of it").toHaveLength(reports);
    expect(texts(phone.queue())).toEqual([WINDS[1], BAG[1], CYCLOPES[1]]);
    await move(phone, "no-such-follow-up", "first");
    expect(refusals(phone), "nor is one that never was pending").toEqual([
      ["move", "no-such-follow-up", "not_pending"],
    ]);
  });
});
