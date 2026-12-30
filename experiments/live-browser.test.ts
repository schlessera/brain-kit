/** Offline checks of the live view's ownership and pacing rules (#3121). No browser runs here. */
import { describe, expect, test } from "bun:test";
import type { CDPSession } from "puppeteer-core";
import { type Operation, InputLock } from "./live-browser/lock.js";
import { FULL, PageView, type ViewSettings } from "./live-browser/stream.js";

describe("input lock", () => {
  const agentReady = () => {
    const lock = new InputLock();
    expect(lock.observed(1)).toBeNull();
    return lock;
  };

  test("the agent must see the page before it acts", () => {
    const lock = new InputLock();
    expect(lock.begin(1)).toBe("observe-first");
    lock.observed(1);
    expect(lock.begin(1)).toBeObject();
  });

  test("takeover stops the rest of a running agent action and reports it unknown", async () => {
    const lock = agentReady();
    const operation = lock.begin(1) as Operation;
    expect(await operation.step(async () => {})).toBe(true);
    const taken = lock.takeOver("phone", 1000);
    let reached = false;
    expect(
      await operation.step(async () => {
        reached = true;
      }),
    ).toBe(false);
    expect(reached).toBe(false);
    operation.end(false);
    expect((await taken).outcomes).toEqual(["unknown"]);
  });

  test("an action with nothing dispatched is reported as not executed", async () => {
    const lock = agentReady();
    const operation = lock.begin(1) as Operation;
    const taken = lock.takeOver("phone", 1000);
    operation.end(false);
    expect((await taken).outcomes).toEqual(["not-executed"]);
  });

  test("a stalled action settles as unknown and stays unknown", async () => {
    const lock = agentReady();
    const operation = lock.begin(1) as Operation;
    void operation.step(() => new Promise(() => {}));
    expect((await lock.takeOver("phone", 1)).outcomes).toEqual(["unknown"]);
    expect(operation.end(true)).toBe("unknown");
  });

  test("disconnecting keeps human ownership and invalidates the old controller", async () => {
    const lock = agentReady();
    const { generation } = await lock.takeOver("phone", 0);
    lock.disconnect("phone");
    expect(lock.state).toMatchObject({ owner: "human", controllerConnected: false });
    expect(lock.handBack("phone", generation)).toBe("not-the-controller");
    expect(lock.begin(lock.state.generation)).toBe("human-holds-input");
  });

  test("hand-back needs the live generation, then a fresh observation", async () => {
    const lock = agentReady();
    const { generation } = await lock.takeOver("phone", 0);
    expect(lock.handBack("phone", generation - 1)).toBe("stale-generation");
    expect(lock.handBack("phone", generation)).toBeNull();
    expect(lock.begin(generation)).toBe("stale-generation");
    expect(lock.begin(lock.state.generation)).toBe("observe-first");
    expect(lock.observed(generation)).toBe("stale-generation");
    expect(lock.admitHuman("phone", lock.state.generation)).toBe("agent-holds-input");
  });
});

describe("frame pacing", () => {
  const view = (settings: Partial<ViewSettings>) => {
    let frame: ((event: object) => void) | undefined;
    const acks: number[] = [];
    const cdp = {
      on: (_: string, listener: typeof frame) => {
        frame = listener;
      },
      off() {},
      send: async (method: string, params: { sessionId: number }) => {
        if (method.endsWith("Ack")) acks.push(params.sessionId);
      },
    } as unknown as CDPSession;
    const drawn: string[] = [];
    const page = new PageView(cdp, { ...FULL, maxFps: Infinity, ...settings }, ({ jpeg }) =>
      drawn.push(jpeg.toString()),
    );
    void page.start();
    return {
      page,
      acks,
      drawn,
      show: (n: number) =>
        frame!({ data: Buffer.from(`f${n}`).toString("base64"), sessionId: n, metadata: {} }),
    };
  };

  test("a slow viewer gets the newest frame, never a backlog", () => {
    const { page, drawn, acks, show } = view({ window: 2 });
    for (let n = 1; n <= 6; n++) show(n);
    expect(drawn).toEqual(["f1", "f2"]);
    page.drawn();
    expect(drawn).toEqual(["f1", "f2", "f6"]);
    expect(acks).toEqual([1, 2, 3, 4, 5, 6]);
    expect(page.counts).toMatchObject({ captured: 6, sent: 3, dropped: 3 });
  });

  test("viewer pacing asks for the next frame only after a draw", () => {
    const { page, acks, show } = view({ pacing: "viewer", window: 1 });
    show(1);
    expect(acks).toEqual([]);
    page.drawn();
    expect(acks).toEqual([1]);
  });
});
