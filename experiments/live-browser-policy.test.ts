import { connect, createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { labelNeedsApproval, NetworkGate, WriteGate } from "./live-browser/policy.js";

const write = (id: string) => ({ method: "POST", url: "http://ithaca.example/", id });

function writeGate(answer: () => Promise<boolean> = async () => true) {
  const state = { now: 0, asked: [] as string[] };
  const gate = new WriteGate(
    (held) => {
      state.asked.push(held.id);
      return answer();
    },
    500,
    () => state.now,
  );
  gate.enter("agent");
  return { gate, state };
}

describe("writes in an agent turn", () => {
  test("asks for a write during and shortly after an action, then refuses quietly", async () => {
    const { gate, state } = writeGate();
    expect(await gate.decide(write("before"))).toBe(false);
    expect(await gate.act(() => gate.decide(write("during")))).toBe(true);
    state.now = 500;
    expect(await gate.decide(write("edge"))).toBe(true);
    state.now = 501;
    expect(await gate.decide(write("late"))).toBe(false);
    expect(state.asked).toEqual(["during", "edge"]);
    expect(gate.refused.map(({ id }) => id)).toEqual(["before", "late"]);
  });

  test("asks once for a request that pauses twice", async () => {
    const { gate, state } = writeGate();
    const answers = await gate.act(() =>
      Promise.all([gate.decide(write("same")), gate.decide(write("same"))]),
    );
    expect(answers).toEqual([true, true]);
    expect(state.asked).toEqual(["same"]);
  });

  test("ignores an approval that arrives after a takeover, and a failed question", async () => {
    let approve!: (allowed: boolean) => void;
    const { gate } = writeGate(() => new Promise((resolve) => (approve = resolve)));
    const pending = gate.act(() => {
      const decision = gate.decide(write("pending"));
      gate.enter("human");
      return decision;
    });
    approve(true);
    expect(await pending).toBe(false);
    const failing = writeGate(() => Promise.reject(new Error("no surface"))).gate;
    expect(await failing.act(() => failing.decide(write("x")))).toBe(false);
  });

  test("does not carry an action's window into the next turn", async () => {
    const { gate, state } = writeGate();
    await gate.act(async () => {});
    gate.enter("none");
    expect(await gate.decide(write("between"))).toBe(false);
    expect(await gate.act(() => gate.decide(write("action between")))).toBe(false);
    gate.enter("agent");
    expect(await gate.decide(write("next"))).toBe(false);
    gate.enter("human");
    expect(await gate.decide(write("person"))).toBe(true);
    expect(state.asked).toEqual([]);
  });
});

test("asks for consequential and unreadable labels only", () => {
  for (const label of ["Accept all", "Buy now", "SEND", "Delete record", null])
    expect(labelNeedsApproval(label)).toBe(true);
  for (const label of ["Next", "", "Sender details", "Border"])
    expect(labelNeedsApproval(label)).toBe(false);
});

describe("network gate", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  async function setup() {
    const directory = await mkdtemp(join(tmpdir(), "gate-"));
    cleanup.push(() => rm(directory, { recursive: true }));
    const upstream = async (name: string) => {
      const path = join(directory, name);
      const server: Server = createServer((socket) => {
        socket.on("error", () => {});
        socket.write(name);
      });
      await new Promise<void>((resolve) => server.listen(path, resolve));
      cleanup.push(() => server.close());
      return path;
    };
    const gate = new NetworkGate();
    const port = await gate.listen();
    cleanup.push(() => gate.close());
    const dial = () => {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      const closed = new Promise<string>((resolve) => socket.on("close", () => resolve("closed")));
      const first = new Promise<string>((resolve) => socket.on("data", (d) => resolve(String(d))));
      return { closed, answer: Promise.race([first, closed]) };
    };
    return { gate, dial, turn: await upstream("turn"), takeover: await upstream("takeover") };
  }

  test("reaches only the current proxy and nothing between turns", async () => {
    const { gate, dial, turn, takeover } = await setup();
    expect(await dial().answer).toBe("closed");
    gate.use(turn);
    expect(await dial().answer).toBe("turn");
    gate.use(null);
    expect(await dial().answer).toBe("closed");
    gate.use(takeover);
    expect(await dial().answer).toBe("takeover");
  });

  test("cuts a connection opened under the previous authority", async () => {
    const { gate, dial, turn, takeover } = await setup();
    gate.use(turn);
    const open = dial();
    expect(await open.answer).toBe("turn");
    gate.use(takeover);
    expect(await open.closed).toBe("closed");
  });
});
