/** Streamed fragments joined per socket, and repeated journals dropped (#6279). */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { ClientSet, EVERY_CONNECTION, sendTo, type WSContext } from "../src/ws/clients";
import { sendSessionHistory } from "../src/ws/history";

const FRAME_BUDGET_BYTES = 512_000;
type Sent = { at: number; bytes: number; frame: Record<string, unknown> & { type: string } };

/** A socket as Bun gives it: every callback sees another wrapper of one raw socket. */
function peer(clients: ClientSet, principalId = "odysseus") {
  const sent: Sent[] = [];
  const state = { status: 1 as number };
  const raw = {
    send(data: string) {
      if (state.status !== 0)
        sent.push({ at: Date.now(), bytes: Buffer.byteLength(data), frame: JSON.parse(data) });
      return state.status;
    },
  };
  const wrapper = (): WSContext => ({ raw, send: (data) => void raw.send(data) });
  clients.add(wrapper(), principalId);
  return { sent, state, wrapper, types: () => sent.map(({ frame }) => frame.type) };
}

const scope = { sessionId: "raft", turnId: "t1" };
const text = (fragment: string, extra: object = {}) =>
  ({ type: "text_delta", ...scope, text: fragment, ...extra }) as ServerMessage;
const thinking = (fragment: string) =>
  ({ type: "thinking_delta", ...scope, text: fragment }) as ServerMessage;
const input = (toolUseId: string, partialJson: string) =>
  ({ type: "tool_input_delta", ...scope, toolUseId, partialJson }) as ServerMessage;
const journal = (changes: number, extra: object = {}) =>
  ({ type: "turn_journal", ...scope, journal: { changes }, ...extra }) as unknown as ServerMessage;

let clients: ClientSet;
const say = (msg: ServerMessage) => clients.broadcast(msg, EVERY_CONNECTION);
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  clients = new ClientSet();
});
afterEach(() => {
  clients.closeAll(1000, "done");
  vi.useRealTimers();
});

describe("streamed fragments", () => {
  test("the first leaves at once, and the rest once per 25 ms however fast they come", () => {
    const a = peer(clients);
    for (let at = 0; at < 60; at += 5) {
      say(text(`${at} `));
      vi.advanceTimersByTime(5);
    }
    vi.advanceTimersByTime(25);
    expect(a.sent.map(({ at, frame }) => [at, frame.text])).toEqual([
      [0, "0 "],
      [25, "5 10 15 20 "],
      [50, "25 30 35 40 45 "],
      [75, "50 55 "],
    ]);
    // The window closed on a quiet stream: the next fragment waits for nothing.
    vi.advanceTimersByTime(25);
    say(text("again"));
    expect(a.sent.at(-1)).toMatchObject({ at: 110, frame: { text: "again" } });
  });

  test("each kind joins only its own text, tool and frame, in order", () => {
    const a = peer(clients);
    const stream = [
      thinking("Wax"),
      thinking(" first."),
      text("Bind"),
      text(" me"),
      input("rope", '{"kn'),
      input("rope", 'ot":'),
      input("wax", '{"ea'),
      input("rope", '"bowline"}'),
      input("wax", 'rs":2}'),
      text(" there", { sessionId: "ship" }),
      text(" here"),
      text(" now", { turnId: "t2" }),
      text(" noted", { note: "wind" }),
      text(" calm", { note: "calm" }),
    ];
    for (const msg of stream) say(msg);
    vi.advanceTimersByTime(25);
    const join = (frames: Record<string, unknown>[]) => {
      const out: Record<string, string> = {};
      for (const { text: words, partialJson, ...rest } of frames) {
        const key = JSON.stringify(rest);
        out[key] = (out[key] ?? "") + String(words ?? partialJson);
      }
      return out;
    };
    expect(join(a.sent.map(({ frame }) => frame))).toEqual(
      join(stream as unknown as Record<string, unknown>[]),
    );
    expect(a.sent.length).toBe(stream.length);
    // Frames whose scope returns keep the order they were said in.
    expect(a.sent.map(({ frame }) => frame.text ?? frame.partialJson)).toEqual(
      stream.map((msg) =>
        "text" in msg ? msg.text : (msg as { partialJson: string }).partialJson,
      ),
    );
  });

  test("a frame without a session, turn or tool passes as it is", () => {
    const a = peer(clients);
    let count = 0;
    const atOnce = (msg: ServerMessage) => {
      say(msg);
      expect(a.sent).toHaveLength(++count);
    };
    for (const extra of [{ sessionId: undefined }, { turnId: undefined }])
      for (const word of ["a", "b"]) atOnce(text(word, extra));
    for (const partialJson of ["1", "2"])
      atOnce({ type: "tool_input_delta", ...scope, partialJson } as never);
  });

  test("a joined frame stays under the byte cap, escapes and wide characters included", () => {
    const a = peer(clients);
    const said = Array.from({ length: 40 }, (_, i) => `${i}"\n\u0001π🛶`.repeat(2_500));
    for (const words of said) say(text(words));
    vi.advanceTimersByTime(25);
    expect(a.sent.length).toBeGreaterThan(2);
    expect(a.sent.length).toBeLessThan(10);
    for (const { bytes } of a.sent) expect(bytes).toBeLessThanOrEqual(FRAME_BUDGET_BYTES);
    expect(a.sent.map(({ frame }) => frame.text).join("")).toBe(said.join(""));
  });

  test("a character split over two fragments arrives whole", () => {
    const a = peer(clients);
    for (const half of ["x", "\ud83d", "\udef6"]) say(text(half));
    vi.advanceTimersByTime(25);
    expect(a.sent.map(({ frame }) => frame.text)).toEqual(["x", "🛶"]);
  });

  test("nothing written to the socket overtakes waiting text", () => {
    const writes: Record<string, (ws: WSContext) => void> = {
      "another broadcast": () => say({ type: "result", ...scope } as never),
      "a direct send": (ws) => clients.send(ws, { type: "pong", probeId: "p" } as never),
      "a send past the set": (ws) => sendTo(ws, { type: "status", status: "thinking" }),
      "a history": (ws) => sendSessionHistory(ws, "raft", []),
      "a journal": () => say(journal(1)),
    };
    for (const [name, write] of Object.entries(writes)) {
      clients = new ClientSet();
      const a = peer(clients);
      say(text("one"));
      say(text(" two"));
      write(a.wrapper());
      expect(a.types().slice(0, 2), name).toEqual(["text_delta", "text_delta"]);
      expect(a.sent[1]!.frame.text, name).toBe(" two");
      expect(a.sent, name).toHaveLength(3);
      say(text(" three"));
      expect(a.sent.at(-1)!.frame.text, name).toBe(" three");
      vi.advanceTimersByTime(100);
      expect(a.sent, name).toHaveLength(4);
      clients.closeAll(1000, "next");
    }
  });

  test("a direct send to one socket leaves another's window alone", () => {
    const [a, b] = [peer(clients), peer(clients)];
    say(text("one"));
    say(text(" two"));
    clients.send(a.wrapper(), { type: "pong", probeId: "p" } as never);
    expect(a.sent).toHaveLength(3);
    expect(b.sent).toHaveLength(1);
    vi.advanceTimersByTime(25);
    expect(b.sent.map(({ frame }) => frame.text)).toEqual(["one", " two"]);
  });

  test("text the socket would not take is reported like any dropped frame", () => {
    const a = peer(clients);
    const dropped: unknown[] = [];
    const lossy = (msg: ServerMessage) =>
      clients.broadcast(msg, EVERY_CONNECTION, { onSendError: (err) => dropped.push(err) });
    lossy(text("one"));
    lossy(text(" two"));
    a.state.status = 0;
    vi.advanceTimersByTime(25);
    expect(dropped).toHaveLength(1);
    // Backpressure queues the frame; it is not a loss.
    a.state.status = -1;
    lossy(text(" three"));
    vi.advanceTimersByTime(50);
    lossy(text(" four"));
    expect(dropped).toHaveLength(1);
  });

  for (const [name, leave] of Object.entries({
    leaves: (ws: WSContext) => clients.remove(ws),
    "is revoked": () => clients.closeFor("odysseus", 4001, "revoked"),
    "ends with the host": () => clients.closeAll(1001, "bye"),
  }))
    test(`a socket that ${name} is not written to again`, () => {
      const a = peer(clients);
      say(text("one"));
      say(text(" two"));
      leave(a.wrapper());
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(100);
      expect(a.sent).toHaveLength(1);
    });
});

describe("journal frames", () => {
  test("only a copy of the last one is dropped: changes, reverts and late progress all arrive", () => {
    const a = peer(clients);
    for (const changes of [1, 1, 2, 2, 1]) say(journal(changes));
    say(journal(1, { turnId: "t2" }));
    say(journal(1));
    say({ type: "result", ...scope } as never);
    say(journal(1));
    say(journal(3));
    expect(
      a.sent
        .filter(({ frame }) => frame.type === "turn_journal")
        .map(({ frame }) => [frame.turnId, (frame.journal as { changes: number }).changes]),
    ).toEqual([
      ["t1", 1],
      ["t1", 2],
      ["t1", 1],
      ["t2", 1],
      ["t1", 1],
      ["t1", 3],
    ]);
  });

  test("a session's idle or replaced history forgets its own last journal, and no other's", () => {
    const resets: ((ws: WSContext) => void)[] = [
      () => say({ type: "status", status: "idle", sessionId: "raft" }),
      (ws) => clients.send(ws, { type: "status", status: "idle", sessionId: "raft" }),
      (ws) => sendSessionHistory(ws, "raft", []),
    ];
    for (const reset of resets) {
      clients = new ClientSet();
      const a = peer(clients);
      const ship = journal(1, { sessionId: "ship" });
      say(journal(1));
      say(ship);
      reset(a.wrapper());
      a.sent.length = 0;
      say(ship);
      expect(a.sent).toHaveLength(0);
      say(journal(1));
      expect(a.sent).toHaveLength(1);
    }
  });

  test("a socket that missed the last one gets the copy", () => {
    const a = peer(clients);
    a.state.status = 0;
    say(journal(1));
    a.state.status = 1;
    say(journal(1));
    expect(a.sent).toHaveLength(1);
    const late = peer(clients);
    say(journal(1));
    expect([a.sent.length, late.sent.length]).toEqual([1, 1]);
  });
});
