// Render test for the shared clock (#5264): one timer serves every `useNow`
// consumer, each at the cadence it asked for, so a once-a-minute row mounted
// first never slows a once-a-second label, a label that comes and goes never
// delays the row, and a beat that fires late is followed by the next on
// schedule. Timers and `Date.now` are a clock the test moves. Queries come
// from `render()`, never `screen` (tests/render/dom.ts says why).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, renderHook } from "@testing-library/react";

import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { handleSocketClose } from "../../src/ws-client/account.js";
import { useGoogleUndo } from "../../src/lib/google-undo.js";
import { DigestCardGate } from "../../src/components/activity/digest-card-gate.js";
import { useVpnStatus } from "../../src/hooks/use-vpn-status.js";
import { useStorageGuidance } from "../../src/components/settings/storage/use-storage-guidance.js";
import { TurnStatus } from "../../src/components/chat/turn-status.js";
import { RunLanes } from "../../src/components/activity/run-lanes.js";
import type { ChatMessage } from "../../src/stores/chat-store.js";
import type { ActivityIntent, ActivitySpan } from "@schlessera/brain-ui-sdk/protocol";
import { useNow } from "../../src/hooks/use-now.js";
import { visibleTimeout } from "../../src/lib/visible-timeout.js";
import { verifiedLogin } from "../../src/ws-client/startup.js";
import { PROTOCOL_REV } from "@schlessera/brain-ui-sdk/protocol";

beforeAll(registerDom);
afterAll(unregisterDom);

const saved = (["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const).map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
);
const savedMonotonic = Object.getOwnPropertyDescriptor(performance, "now");
const savedNow = Object.getOwnPropertyDescriptor(Date, "now")!;
afterEach(() => {
  cleanup();
  for (const [key, descriptor] of saved) Object.defineProperty(globalThis, key, descriptor);
  Object.defineProperty(Date, "now", savedNow);
  if (savedMonotonic) Object.defineProperty(performance, "now", savedMonotonic);
  else Reflect.deleteProperty(performance, "now");
});

// A whole multiple of every cadence used here: beats fall on each cadence's multiples.
const START = 60_000_000;
function controlledClock() {
  // Timers run on elapsed time; `Date.now` reads it plus a wall offset that a step moves.
  let now = START;
  let wall = 0;
  let seq = 0;
  // Intervals too: whatever timer the clock is built on, it runs on this clock.
  const timers = new Map<number, { at: number; every?: number; run: () => void }>();
  Object.defineProperty(globalThis, "setTimeout", {
    ...saved[0]![1],
    value: (run: () => void, delay = 0) => {
      timers.set(++seq, { at: now + delay, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...saved[1]![1],
    value: (id: number) => {
      timers.delete(id);
    },
  });
  Object.defineProperty(globalThis, "setInterval", {
    ...saved[2]![1],
    value: (run: () => void, every = 0) => {
      timers.set(++seq, { at: now + every, every, run });
      return seq;
    },
  });
  Object.defineProperty(globalThis, "clearInterval", {
    ...saved[3]![1],
    value: (id: number) => {
      timers.delete(id);
    },
  });
  Object.defineProperty(Date, "now", { ...savedNow, value: () => now + wall });
  Object.defineProperty(performance, "now", { configurable: true, value: () => now });
  const fireDue = () => {
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) return;
      if (due[1].every) due[1].at += due[1].every;
      else timers.delete(due[0]);
      act(() => {
        due[1].run();
      });
    }
  };
  return {
    pending: () => timers.size,
    /** Time passes and every timer fires when it is due. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.values()].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        now = Math.max(now, next.at);
        fireDue();
      }
      now = end;
    },
    /** The main thread is busy: time passes and nothing fires until it is free again. */
    stall(ms: number) {
      now += ms;
      fireDue();
    },
    /** The wall clock steps (a manual change, a time sync); pending timers keep their own time. */
    stepWall(ms: number) {
      wall += ms;
    },
  };
}

function Label({ every, name }: { every: number; name: string }) {
  const now = useNow(every);
  return <span data-label={name}>{now}</span>;
}
const read = (container: HTMLElement, name: string) =>
  Number(container.querySelector(`[data-label="${name}"]`)!.textContent) - START;

test("a one-second label ticks every second even when a one-minute row mounted first, and the row still ticks once a minute", () => {
  const clock = controlledClock();
  const view = render(<Label every={60_000} name="row" />);
  view.rerender(
    <>
      <Label every={60_000} name="row" />
      <Label every={1000} name="label" />
    </>,
  );
  expect(clock.pending(), "one shared timer").toBe(1);
  clock.advance(1000);
  expect(read(view.container, "label"), "the label ticks after one second").toBe(1000);
  expect(read(view.container, "row"), "the row waits for its minute").toBe(0);
  clock.advance(59_000);
  expect(read(view.container, "label")).toBe(60_000);
  expect(read(view.container, "row"), "the row ticks once its minute passed").toBe(60_000);
  view.rerender(<Label every={60_000} name="row" />);
  expect(clock.pending()).toBe(1);
  view.unmount();
  expect(clock.pending(), "the last consumer takes the timer with it").toBe(0);
});

test("a finer label that comes and goes never delays a coarser row's own schedule (#5264)", () => {
  const clock = controlledClock();
  const view = render(<Label every={30_000} name="row" />);
  // A one-second label mounts and unmounts every half second for a minute.
  for (let i = 0; i < 120; i++) {
    view.rerender(
      <>
        <Label every={30_000} name="row" />
        {i % 2 === 0 ? <Label every={1000} name="label" /> : null}
      </>,
    );
    clock.advance(500);
    if (i === 59)
      expect(read(view.container, "row"), "the row ticks at its first half minute").toBe(30_000);
  }
  expect(read(view.container, "row"), "and at its second").toBe(60_000);
  view.rerender(<Label every={30_000} name="row" />);
  clock.advance(30_000);
  expect(read(view.container, "row"), "after the label is gone the row keeps its own beat").toBe(
    90_000,
  );
});

test("a beat that fires late is followed by the next on schedule: a one-second label skips none (#5264)", () => {
  const clock = controlledClock();
  const view = render(<Label every={1000} name="label" />);
  clock.advance(1000);
  expect(read(view.container, "label")).toBe(1000);
  // The second beat is due at 2000 but the main thread is busy until 2600.
  clock.stall(1600);
  expect(read(view.container, "label"), "the late beat shows the time it fired").toBe(2600);
  clock.advance(400);
  expect(read(view.container, "label"), "the next beat is on schedule, not skipped").toBe(3000);
  clock.advance(1000);
  expect(read(view.container, "label")).toBe(4000);
});

test("labels of one cadence mounted at different moments tick together, in one wake-up (#5264)", () => {
  const clock = controlledClock();
  const view = render(<Label every={1000} name="first" />);
  clock.advance(300);
  view.rerender(
    <>
      <Label every={1000} name="first" />
      <Label every={1000} name="second" />
    </>,
  );
  expect(clock.pending(), "one shared timer").toBe(1);
  clock.advance(700);
  expect(read(view.container, "first"), "both tick on the shared beat").toBe(1000);
  expect(read(view.container, "second")).toBe(1000);
  clock.advance(1000);
  expect([read(view.container, "first"), read(view.container, "second")]).toEqual([2000, 2000]);
});

test("after the wall clock steps back, labels tick again within one cadence, not after the step (#5475)", () => {
  const clock = controlledClock();
  const view = render(
    <>
      <Label every={1000} name="label" />
      <Label every={30_000} name="row" />
    </>,
  );
  clock.advance(500);
  // The clock steps back ten minutes, more than either cadence.
  clock.stepWall(-600_000);
  clock.advance(500);
  expect(
    read(view.container, "label"),
    "the one-second label ticks within a second of the step",
  ).toBe(-599_000);
  clock.advance(1000);
  expect(read(view.container, "label"), "and keeps its beat on the cadence's grid").toBe(-598_000);
  clock.advance(28_000);
  expect(
    read(view.container, "row"),
    "the thirty-second row ticks within thirty seconds of the step",
  ).toBe(-570_000);
  clock.advance(30_000);
  expect(read(view.container, "row"), "and then once every thirty seconds").toBe(-540_000);
  expect(clock.pending(), "still one shared timer").toBe(1);
});

test("a step back of exactly one cadence is recovered on the next wake-up (#5475)", () => {
  const clock = controlledClock();
  clock.advance(500);
  const view = render(<Label every={1000} name="label" />);
  expect(read(view.container, "label")).toBe(500);
  clock.advance(200);
  clock.stepWall(-1000);
  clock.advance(300);
  expect(read(view.container, "label"), "the beat after the step shows the stepped clock").toBe(0);
  clock.advance(1000);
  expect(read(view.container, "label"), "one second later the label ticks on the grid").toBe(1000);
});

test("a label that leaves between a backward step and the next wake-up never re-arms the shared timer for the whole step (#5475)", () => {
  const clock = controlledClock();
  const view = render(
    <>
      <Label every={1000} name="label" />
      <Label every={1000} name="other" />
    </>,
  );
  clock.advance(500);
  clock.stepWall(-600_000);
  clock.advance(100);
  view.rerender(<Label every={1000} name="label" />);
  clock.advance(400);
  expect(
    read(view.container, "label"),
    "the remaining label ticks within a second of the step",
  ).toBe(-599_000);
  clock.advance(1000);
  expect(read(view.container, "label")).toBe(-598_000);
});

test("a coarser row that mounts between a backward step and the next wake-up never delays a finer label (#5475)", () => {
  const clock = controlledClock();
  const view = render(<Label every={1000} name="label" />);
  clock.advance(500);
  clock.stepWall(-600_000);
  clock.advance(100);
  view.rerender(
    <>
      <Label every={1000} name="label" />
      <Label every={60_000} name="row" />
    </>,
  );
  clock.advance(400);
  expect(read(view.container, "label"), "the label ticks within a second of the step").toBe(
    -599_000,
  );
  expect(clock.pending(), "still one shared timer").toBe(1);
});

function pageState() {
  const saved = [
    [document, "visibilityState"],
    [navigator, "onLine"],
  ] as const;
  const restore = saved.map(([target, key]) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    return () =>
      descriptor
        ? Object.defineProperty(target, key, descriptor)
        : Reflect.deleteProperty(target, key);
  });
  return {
    visible(value: boolean) {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: value ? "visible" : "hidden",
      });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    },
    online(value: boolean) {
      Object.defineProperty(navigator, "onLine", { configurable: true, value });
      act(() => {
        window.dispatchEvent(new Event(value ? "online" : "offline"));
      });
    },
    restore() {
      for (const reset of restore) reset();
    },
  };
}

test("hidden clocks stop and both elapsed labels resume with their own cadence", () => {
  const root = createBrainUiRoot({ storage: null });
  const page = pageState();
  const clock = controlledClock();
  const view = render(
    <BrainUiProvider root={root}>
      <Label every={30_000} name="row" />
      <Label every={1000} name="label" />
      <TurnStatus message={{ id: "ithaca", timestamp: START } as ChatMessage} mode="thinking" />
      <RunLanes
        liveRun
        spans={[
          {
            spanId: "oars",
            name: "oars",
            parentSpanId: "ithaca",
            startedAt: START,
          } as ActivitySpan,
        ]}
      />
    </BrainUiProvider>,
  );
  try {
    clock.advance(1000);
    expect(view.getByText("1s")).toBeTruthy();
    expect(view.container.querySelector("[data-lane-record]")?.textContent).toContain("1.0s");
    page.visible(false);
    expect(clock.pending()).toBe(0);
    clock.advance(40000);
    expect(read(view.container, "label")).toBe(1000);
    page.visible(true);
    expect(read(view.container, "row")).toBe(41000);
    expect(read(view.container, "label")).toBe(41000);
    clock.advance(1000);
    expect(view.getByText("42s")).toBeTruthy();
    expect(view.container.querySelector("[data-lane-record]")?.textContent).toContain("42.0s");
    expect(read(view.container, "row")).toBe(41000);
    expect(clock.pending()).toBe(1);
    view.unmount();
    expect(clock.pending()).toBe(0);
  } finally {
    page.restore();
    root.dispose();
  }
});

test("inbox pauses on hide or freeze and refreshes on return until disposal", async () => {
  let reads = 0;
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      reads++;
      return Response.json({ intents: [] });
    },
  });
  const page = pageState();
  const clock = controlledClock();
  try {
    root.stores.activity.getState().setSupported(true);
    expect(reads).toBe(1);
    page.visible(false);
    clock.advance(60000);
    expect(reads).toBe(1);
    page.visible(true);
    expect(reads).toBe(2);
    clock.advance(60000);
    expect(reads).toBe(3);
    document.dispatchEvent(new Event("freeze"));
    clock.advance(60000);
    expect(reads).toBe(3);
    document.dispatchEvent(new Event("resume"));
    expect(reads).toBe(4);
    window.dispatchEvent(new Event("pageshow"));
    expect(reads).toBe(5);
    await settle();
    root.dispose();
    page.visible(true);
    window.dispatchEvent(new Event("pageshow"));
    expect(clock.pending()).toBe(0);
    expect(reads).toBe(5);
  } finally {
    page.restore();
    root.dispose();
  }
});

test("only the newest inbox read counts, and an acknowledged item never comes back", async () => {
  const intent = (id: number) => ({ id, title: "Course " + id }) as ActivityIntent;
  const reads: PromiseWithResolvers<Response>[] = [];
  const acks: PromiseWithResolvers<Response>[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: (_url, init) => {
      const reply = Promise.withResolvers<Response>();
      (init?.method === "POST" ? acks : reads).push(reply);
      return reply.promise;
    },
  });
  const page = pageState();
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  const answer = async (at: number, ...ids: number[]) => {
    reads[at]!.resolve(Response.json({ intents: ids.map(intent) }));
    await settle();
  };
  const activity = root.stores.activity;
  const badge = () => activity.getState().inbox.map(({ id }) => id);
  try {
    activity.getState().setSupported(true);
    page.visible(false);
    page.visible(true);
    expect(reads).toHaveLength(2);
    await answer(1, 1);
    await answer(0);
    expect(badge(), "the read from before the hide is stale").toEqual([1]);

    // A late failure is as stale as a late answer, and an older answer still
    // counts when every newer read has failed.
    page.visible(true);
    page.visible(true);
    page.visible(true);
    await answer(3, 1, 2);
    reads[2]!.reject(new Error("offline"));
    await settle();
    expect(warnings).not.toHaveBeenCalled();
    reads[4]!.reject(new Error("offline"));
    await settle();
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(badge()).toEqual([1, 2]);

    page.visible(true);
    page.visible(true);
    reads[6]!.reject(new Error("offline"));
    await answer(5, 1, 2, 3);
    expect(badge()).toEqual([1, 2, 3]);

    // One read overlaps the acknowledgement. Its item is gone, and a fresh
    // read then finds what that overtaken one would have shown.
    page.visible(true);
    const acknowledged = activity.getState().acknowledgeIntent(1);
    await answer(7, 1, 2, 3, 4);
    expect(badge()).toEqual([2, 3]);
    page.visible(true);
    acks[0]!.resolve(Response.json({ ok: true }));
    await acknowledged;
    await answer(8, 1, 2, 3, 4);
    expect(badge()).toEqual([2, 3]);
    await answer(9, 2, 3, 4);
    expect(badge()).toEqual([2, 3, 4]);

    page.visible(true);
    const cleared = activity.getState().acknowledgeAllIntents();
    await answer(10, 2, 3, 4);
    expect(badge()).toEqual([]);
    acks[1]!.resolve(Response.json({ ok: true }));
    await cleared;
    await answer(11, 5, 6);
    expect(badge()).toEqual([5, 6]);

    // Two at once share the read that follows the last of them.
    const first = activity.getState().acknowledgeIntent(5);
    const second = activity.getState().acknowledgeIntent(6);
    acks[2]!.reject(new Error("offline"));
    await first;
    expect(reads).toHaveLength(12);
    acks[3]!.resolve(Response.json({ ok: true }));
    await second;
    await answer(12, 5);
    expect(badge()).toEqual([5]);
    expect(reads).toHaveLength(13);
  } finally {
    warnings.mockRestore();
    page.restore();
    root.dispose();
  }
});

const settle = () => act(() => new Promise<void>((resolve) => setImmediate(resolve)));

test("reachability skips hidden and offline polls, with one immediate probe on return", async () => {
  let reads = 0;
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      reads++;
      return Response.json({});
    },
  });
  const page = pageState();
  const clock = controlledClock();
  const view = render(
    <BrainUiProvider root={root}>
      <Probe />
    </BrainUiProvider>,
  );
  function Probe() {
    useVpnStatus();
    return null;
  }
  try {
    page.visible(false);
    await settle();
    clock.advance(30000);
    expect(reads).toBe(1);
    page.visible(true);
    await settle();
    expect(reads).toBe(2);
    page.online(false);
    clock.advance(30000);
    expect(reads).toBe(2);
    page.online(true);
    await settle();
    expect(reads).toBe(3);
    clock.advance(15000);
    await settle();
    expect(reads).toBe(4);
    view.unmount();
    page.online(true);
    expect(reads).toBe(4);
    expect(clock.pending()).toBe(0);
  } finally {
    page.restore();
    root.dispose();
  }
});

test("a socket that opens while the browser reports offline settles a lost connection", async () => {
  let reads = 0;
  let up = true;
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      if (!url.endsWith("/api/vpn-check")) return Response.json({});
      reads++;
      if (!up) throw new TypeError("Failed to fetch");
      return Response.json({ vpn: true, accountKey: "odysseus-ithaca" });
    },
  });
  const page = pageState();
  const clock = controlledClock();
  const view = renderHook(() => useVpnStatus(), {
    wrapper: ({ children }) => <BrainUiProvider root={root}>{children}</BrainUiProvider>,
  });
  const connection = root.stores.connection;
  const status = () => [connection.getState().vpnStatus, connection.getState().accountKey, reads];
  const later = async (ms: number) => {
    act(() => clock.advance(ms));
    await settle();
  };
  // The order the connection reports them in.
  const open = async () => {
    act(() => {
      connection.getState().setWsStatus("connected");
      connection.getState().noteSocketOpen();
    });
    await settle();
  };
  const lose = () =>
    act(() => {
      connection.getState().setWsStatus("disconnected");
      connection.getState().setVpnStatus("unreachable");
    });
  try {
    await settle();
    page.online(false);
    await open();
    await later(30_000);
    expect(status(), "a good connection is not checked offline").toEqual([
      "connected",
      "odysseus-ithaca",
      1,
    ]);

    lose();
    await later(30_000);
    expect(reads, "nor a lost one with no socket").toBe(1);
    await open();
    await later(30_000);
    expect(status(), "the open socket gets one check").toEqual(["connected", "odysseus-ithaca", 2]);

    // The first check fails, so the contradiction stands until the next one.
    lose();
    up = false;
    await open();
    expect(status()).toEqual(["unreachable", "odysseus-ithaca", 3]);
    page.online(false);
    up = true;
    await later(3_000);
    expect(status()).toEqual(["connected", "odysseus-ithaca", 4]);

    // Hidden, it waits for the return.
    lose();
    page.visible(false);
    await open();
    await later(30_000);
    expect(reads, "a hidden page does not check").toBe(4);
    page.visible(true);
    await settle();
    expect(status()).toEqual(["connected", "odysseus-ithaca", 5]);

    // The socket goes again before the retry: checks stop with it.
    lose();
    up = false;
    await open();
    lose();
    await later(30_000);
    expect(reads).toBe(6);

    view.unmount();
    await open();
    expect(reads, "nothing listens after unmount").toBe(6);
    expect(clock.pending()).toBe(0);
  } finally {
    page.restore();
    root.dispose();
  }
});

// The real root, socket client and hook. A verified login counts its socket at
// `open` but reports `connected` only at the first frame, so the two arrive
// apart; without one they arrive together (#6276).
for (const verified of [true, false])
  test(`a socket that returns after a long offline outage gets one check, ${verified ? "with" : "without"} a verified login`, async () => {
    const ACCOUNT = "odysseus-ithaca";
    const sockets: StubSocket[] = [];
    class StubSocket {
      readyState = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      onerror = null;
      constructor() {
        sockets.push(this);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
      open() {
        this.readyState = 1;
        this.onopen?.(new Event("open"));
      }
      hello() {
        const frame = {
          type: "server_hello",
          protocolRev: PROTOCOL_REV,
          capabilities: {},
          ...(verified ? { principalKey: "odysseus-login" } : {}),
        };
        this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
      }
      drop() {
        this.readyState = 3;
        this.onclose?.({ code: 1006, reason: "", wasClean: false } as CloseEvent);
      }
    }
    let reads = 0;
    let up = true;
    const replaced = (["fetch", "WebSocket"] as const).map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
    );
    const address = window.location.href;
    const { happyDOM } = window as unknown as { happyDOM: { setURL(url: string): void } };
    happyDOM.setURL("http://ithaca.test/");
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: StubSocket });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async (input: string | URL | Request) => {
        const path = new URL(
          input instanceof Request ? input.url : String(input),
          "http://ithaca.test/",
        ).pathname;
        if (path === "/api/vpn-check") reads++;
        if (!up) throw new TypeError("Failed to fetch");
        const headers = verified ? { "X-Brain-Principal": "odysseus-login" } : undefined;
        return path === "/api/vpn-check"
          ? Response.json({ vpn: true, accountKey: ACCOUNT }, { headers })
          : Response.json({ sessions: [], retainedConversations: [] }, { headers });
      },
    });
    const page = pageState();
    page.online(true);
    const clock = controlledClock();
    const root = createBrainUiRoot({ storage: null });
    const view = renderHook(() => useVpnStatus(), {
      wrapper: ({ children }) => <BrainUiProvider root={root}>{children}</BrainUiProvider>,
    });
    const state = () => {
      const { wsStatus, vpnStatus, accountKey } = root.stores.connection.getState();
      return [wsStatus, vpnStatus, accountKey, reads];
    };
    const later = async (ms: number) => {
      act(() => clock.advance(ms));
      await settle();
    };
    /** The client's next attempt, which the test then opens or refuses. */
    const attempt = async () => {
      for (let i = 0; i < 40 && sockets.at(-1)!.readyState !== 0; i++) await later(1_000);
      expect(sockets.at(-1)!.readyState, "a new attempt").toBe(0);
      return sockets.at(-1)!;
    };
    const on = async (event: () => void) => {
      act(event);
      await settle();
    };
    /** Every attempt is refused, until no check is due any more. */
    const outage = async () => {
      up = false;
      await on(() => sockets.at(-1)!.drop());
      for (let i = 0; i < 4; i++) {
        const socket = await attempt();
        await on(() => socket.drop());
      }
      await later(3_500);
      expect(state()).toEqual([expect.any(String), "unreachable", ACCOUNT, reads]);
    };
    try {
      await settle();
      act(() => void root.connection.connect());
      await settle();
      await on(() => sockets.at(-1)!.open());
      await on(() => sockets.at(-1)!.hello());
      expect(state()).toEqual(["connected", "connected", ACCOUNT, reads]);
      expect(!!verifiedLogin(root)).toBe(verified);
      page.online(false);

      await outage();
      let before = reads;
      let socket = await attempt();
      up = true;
      await on(() => socket.open());
      expect(reads, "a login waits for its first frame").toBe(before + (verified ? 0 : 1));
      await on(() => socket.hello());
      expect(state()).toEqual(["connected", "connected", ACCOUNT, before + 1]);
      await later(10_000);
      expect(reads, "one check settles it").toBe(before + 1);

      // The socket is back before the rest of the host: checks go on until one is answered.
      await outage();
      before = reads;
      socket = await attempt();
      await on(() => socket.open());
      await on(() => socket.hello());
      expect(state()).toEqual(["connected", "unreachable", ACCOUNT, before + 1]);
      up = true;
      await later(3_000);
      expect(state()).toEqual(["connected", "connected", ACCOUNT, before + 2]);

      // Hidden, the check waits for the page to be shown.
      await outage();
      before = reads;
      page.visible(false);
      up = true;
      socket = await attempt();
      await on(() => socket.open());
      await on(() => socket.hello());
      await later(5_000);
      expect(reads, "a hidden page does not check").toBe(before);
      page.visible(true);
      await settle();
      expect(state()).toEqual(["connected", "connected", ACCOUNT, before + 1]);

      // A socket that closes before its first frame has proved nothing.
      await outage();
      before = reads;
      socket = await attempt();
      if (verified) {
        await on(() => socket.open());
        await on(() => socket.drop());
        await later(10_000);
        expect(reads, "no first frame, no check").toBe(before);
        socket = await attempt();
      }
      view.unmount();
      up = true;
      await on(() => socket.open());
      await on(() => socket.hello());
      expect(reads, "nothing listens after unmount").toBe(before);
    } finally {
      page.restore();
      view.unmount();
      root.dispose();
      for (const [key, descriptor] of replaced) Object.defineProperty(globalThis, key, descriptor);
      happyDOM.setURL(address);
    }
  });

test("native deadlines still fail reachability and guidance, and disposal aborts a pending read", async () => {
  const signals: AbortSignal[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: (_url, init) =>
      new Promise<Response>((_, reject) => {
        const signal = init!.signal!;
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const deadlines = new Map<number, AbortController>();
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    deadlines.set(ms, controller);
    return controller.signal;
  });
  root.stores.connection.setState({ vpnStatus: "connected" });
  const view = renderHook(
    () => {
      useVpnStatus();
      return useStorageGuidance(root);
    },
    { wrapper: ({ children }) => <BrainUiProvider root={root}>{children}</BrainUiProvider> },
  );
  try {
    expect([...deadlines.keys()].sort((a, b) => a - b)).toEqual([5000, 10000]);
    for (const controller of deadlines.values()) controller.abort();
    await settle();
    expect(root.stores.connection.getState().vpnStatus).toBe("unreachable");
    expect(view.result.current.error).toBe("unavailable");
    act(() => {
      void view.result.current.refresh();
    });
    expect(signals.at(-1)?.aborted).toBe(false);
    view.unmount();
    expect(signals.at(-1)?.aborted).toBe(true);
  } finally {
    timeout.mockRestore();
    root.dispose();
  }
});

test("a probe whose body never completes is no success and keeps the account", async () => {
  const cut = '{"vpn":true,"accountKey":"odys';
  let answer: (signal: AbortSignal) => Response = () =>
    Response.json({ vpn: true, accountKey: "odysseus-ithaca" });
  const root = createBrainUiRoot({
    storage: null,
    request: async (_url, init) => answer(init!.signal!),
  });
  let expire = () => {};
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    expire = () => controller.abort(new DOMException("Timed out", "TimeoutError"));
    return controller.signal;
  });
  const view = renderHook(() => useVpnStatus(), {
    wrapper: ({ children }) => <BrainUiProvider root={root}>{children}</BrainUiProvider>,
  });
  const connection = () => {
    const { vpnStatus, accountKey } = root.stores.connection.getState();
    return [vpnStatus, accountKey, view.result.current.successfulProbeCount];
  };
  // Each of these is an explicit retry.
  const retry = async (next: typeof answer) => {
    answer = next;
    root.recheckVpn();
    await settle();
  };
  try {
    await settle();
    expect(connection()).toEqual(["connected", "odysseus-ithaca", 1]);

    // The headers and part of the body arrive, then the native deadline passes.
    await retry(
      (signal) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(cut));
              signal.addEventListener("abort", () => controller.error(signal.reason));
            },
          }),
        ),
    );
    expect(connection()).toEqual(["connected", "odysseus-ithaca", 1]);
    expire();
    await settle();
    expect(connection()).toEqual(["unreachable", "odysseus-ithaca", 1]);

    for (const [index, body] of [cut, "", "<!doctype html>", "null"].entries()) {
      await retry(() => new Response(body));
      expect(connection(), JSON.stringify(body)).toEqual([
        "unreachable",
        "odysseus-ithaca",
        1 + index,
      ]);
      await retry(() => Response.json({ vpn: true, accountKey: "odysseus-ithaca" }));
      expect(connection()).toEqual(["connected", "odysseus-ithaca", 2 + index]);
    }

    // A complete answer that names nobody still says so.
    await retry(() => Response.json({ vpn: true }));
    expect(connection()).toEqual(["connected", null, 6]);
    await retry(() => new Response(cut, { status: 403 }));
    expect(connection()).toEqual(["forbidden", null, 6]);
  } finally {
    view.unmount();
    timeout.mockRestore();
    root.dispose();
  }
});

test("chained polls pause without replaying missed attempts or shortening a backoff", () => {
  const page = pageState();
  const clock = controlledClock();
  let calls = 0;
  let stop = () => {};
  const poll = () => {
    calls++;
    stop = visibleTimeout(poll, 500);
  };
  try {
    page.visible(false);
    stop = visibleTimeout(poll, 500);
    expect(clock.pending()).toBe(0);
    clock.advance(100);
    clock.stepWall(60_000);
    page.visible(true);
    clock.advance(399);
    expect(calls).toBe(0);
    clock.advance(1);
    expect(calls).toBe(1);
    page.visible(false);
    expect(clock.pending()).toBe(0);
    clock.advance(60_000);
    page.visible(true);
    clock.advance(0);
    expect(calls).toBe(2);
    page.visible(false);
    stop();
    page.visible(true);
    expect(clock.pending()).toBe(0);
  } finally {
    stop();
    page.restore();
  }
});

test("failed handshakes pause automatic probes while explicit retries still work", async () => {
  let reads = 0;
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      if (String(url).endsWith("/api/vpn-check")) reads++;
      return Response.json({ accountKey: "odysseus-ithaca" });
    },
  });
  const page = pageState();
  const clock = controlledClock();
  const view = renderHook(() => useVpnStatus(), {
    wrapper: ({ children }) => <BrainUiProvider root={root}>{children}</BrainUiProvider>,
  });
  const refused = async () => {
    handleSocketClose(root, { opened: false, code: 1006, reason: "" }, { revoked() {} });
    await settle();
  };
  try {
    await settle();
    page.visible(false);
    for (let i = 0; i < 5; i++) await refused();
    expect(reads).toBe(1);
    expect(root.stores.connection.getState().vpnStatus).toBe("connected");
    page.online(false);
    page.visible(true);
    await refused();
    expect(reads).toBe(1);
    expect(root.stores.connection.getState()).toMatchObject({
      vpnStatus: "unreachable",
      accountKey: "odysseus-ithaca",
    });
    root.recheckVpn();
    await settle();
    expect(reads).toBe(2);
    expect(root.stores.connection.getState().vpnStatus).toBe("connected");
    for (const status of ["unauthorized", "forbidden"] as const) {
      root.stores.connection.getState().setVpnStatus(status);
      await refused();
      expect(root.stores.connection.getState().vpnStatus).toBe(status);
    }
    expect(clock.pending()).toBe(0);
    page.online(true);
    await settle();
    expect(reads).toBe(3);
    await refused();
    expect(reads).toBe(4);
  } finally {
    view.unmount();
    page.restore();
    root.dispose();
  }
});

test("a failed undo listing resumes one overdue read and retains its backoff", async () => {
  let reads = 0;
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      reads++;
      return new Response(null, { status: 503 });
    },
  });
  const page = pageState();
  const clock = controlledClock();
  const view = renderHook(() => useGoogleUndo("odysseus-ithaca", true), {
    wrapper: ({ children }) => <BrainUiProvider root={root}>{children}</BrainUiProvider>,
  });
  try {
    await settle();
    expect(reads).toBe(1);
    page.visible(false);
    clock.advance(60_000);
    await settle();
    expect(reads).toBe(1);
    expect(clock.pending()).toBe(0);
    page.visible(true);
    clock.advance(0);
    await settle();
    expect(reads).toBe(2);
    clock.advance(1_999);
    expect(reads).toBe(2);
    clock.advance(1);
    await settle();
    expect(reads).toBe(3);
    view.unmount();
    expect(clock.pending()).toBe(0);
  } finally {
    view.unmount();
    page.restore();
    root.dispose();
  }
});

test("digest slots missed while hidden produce one read on return", async () => {
  let reads = 0;
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      reads++;
      return Response.json({ digest: null, dismissedAt: 0 });
    },
  });
  const page = pageState();
  const clock = controlledClock();
  const view = render(
    <BrainUiProvider root={root}>
      <DigestCardGate Body={() => null} />
    </BrainUiProvider>,
  );
  try {
    await settle();
    expect(reads).toBe(1);
    page.visible(false);
    clock.advance(24 * 60 * 60 * 1000);
    await settle();
    expect(reads).toBe(1);
    expect(clock.pending()).toBe(0);
    page.visible(true);
    clock.advance(0);
    await settle();
    expect(reads).toBe(2);
    expect(clock.pending()).toBe(1);
    view.unmount();
    expect(clock.pending()).toBe(0);
  } finally {
    view.unmount();
    page.restore();
    root.dispose();
  }
});
