/// <reference types="@vitest/browser-playwright" />
/**
 * The offline fault harness proves itself against today's app (#1016).
 *
 * Every primitive in `./offline/` is exercised here against behaviour that
 * exists now, so a feature test that uses one can trust it does what it says:
 * the fake microphone feeds today's dictation client, a drop produces today's
 * reconnect pill, an auth expiry today's login screen, and so on. Each test
 * fails when its primitive is made a no-op; the mutations are recorded in the
 * PR that added them.
 *
 * Runs in the `ui-react-layout` project: real Chromium in the pinned image,
 * no network beyond the in-container Vite server, no provider key. Every test
 * owns its root, its mount and its fixtures, and removes them when it ends.
 */
import { expect, test, type TestContext } from "vitest";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { ConnectionGate } from "../../src/components/connectivity/connection-gate.js";
import { DeepgramClient } from "../../src/voice/asr-deepgram.js";
import { createIndexedDbAnswerStorage } from "../../src/lib/answer-delivery/storage.js";
import type { QueuedAnswer } from "../../src/lib/answer-delivery/types.js";
import { AUDIO_FIXTURES, FIXTURE_TONE_HZ, generateWav } from "./offline/audio-fixtures.ts";
import {
  installFaultNetwork,
  type FaultNetwork,
  type FaultNetworkOptions,
} from "./offline/fault-network.ts";
import {
  dominantFrequency,
  hidePage,
  installWavMicrophone,
  watchMicrophone,
} from "./offline/fake-microphone.ts";
import { failIndexedDbWrites } from "./offline/indexeddb-faults.ts";
import { openScene } from "./offline/scene.ts";

const HELLO = { type: "server_hello", protocolRev: 5, capabilities: {} };
/** The FFT resolution at 48 kHz is about 12 Hz. */
const TONE_TOLERANCE_HZ = 25;
const RAW_AUDIO = {
  audio: {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 1,
  },
};

function network(ctx: TestContext, options: FaultNetworkOptions = {}): FaultNetwork {
  const net = installFaultNetwork(options);
  ctx.onTestFinished(() => net.restore());
  return net;
}

interface ReplacedGlobal {
  name: string;
  target: object;
  key: PropertyKey;
}

const FAULT_NETWORK_GLOBALS: readonly ReplacedGlobal[] = [
  { name: "globalThis.WebSocket", target: globalThis, key: "WebSocket" },
  { name: "globalThis.fetch", target: globalThis, key: "fetch" },
  { name: "XMLHttpRequest.prototype.open", target: XMLHttpRequest.prototype, key: "open" },
  { name: "XMLHttpRequest.prototype.send", target: XMLHttpRequest.prototype, key: "send" },
  { name: "navigator.sendBeacon", target: navigator, key: "sendBeacon" },
  { name: "navigator.onLine", target: navigator, key: "onLine" },
];

function snapshotNetworkGlobals() {
  return FAULT_NETWORK_GLOBALS.map(({ name, target, key }) => ({
    name,
    hasOwn: Object.hasOwn(target, key),
    descriptor: Object.getOwnPropertyDescriptor(target, key),
    value: Reflect.get(target, key),
  }));
}

function restoreNetworkGlobal(
  { target, key }: ReplacedGlobal,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else Reflect.deleteProperty(target, key);
}

async function runWithNetworkCleanup<T>(
  fn: (net: FaultNetwork) => Promise<T> | T,
  options?: FaultNetworkOptions,
): Promise<T> {
  const cleanups: Array<() => void> = [];
  const scopedCtx = {
    onTestFinished(cb: () => void) {
      cleanups.push(cb);
    },
  } as TestContext;
  try {
    return await fn(network(scopedCtx, options));
  } finally {
    for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]!();
  }
}

test("the fault network restores every replaced global descriptor or its absence on success, throw, and reinstall", async (ctx) => {
  const initialDescriptors = FAULT_NETWORK_GLOBALS.map((entry) => ({
    entry,
    descriptor: Object.getOwnPropertyDescriptor(entry.target, entry.key),
  }));
  const restoreInitialGlobals = () => {
    for (const { entry, descriptor } of initialDescriptors) {
      restoreNetworkGlobal(entry, descriptor);
    }
  };
  ctx.onTestFinished(restoreInitialGlobals);

  expect(Object.hasOwn(navigator, "sendBeacon"), "Chromium inherits navigator.sendBeacon").toBe(
    false,
  );
  expect(Object.hasOwn(navigator, "onLine"), "Chromium inherits navigator.onLine").toBe(false);
  const before = snapshotNetworkGlobals();
  const nativeFetch = globalThis.fetch;
  const nativeWebSocket = globalThis.WebSocket;
  const nativeXhrOpen = XMLHttpRequest.prototype.open;
  const nativeXhrSend = XMLHttpRequest.prototype.send;
  const nativeSendBeacon = navigator.sendBeacon;

  // 1. Success path with inherited sendBeacon/onLine and default own globals.
  const firstRequests = await runWithNetworkCleanup(async (net) => {
    expect(globalThis.WebSocket).not.toBe(nativeWebSocket);
    expect(globalThis.fetch).not.toBe(nativeFetch);
    expect(XMLHttpRequest.prototype.open).not.toBe(nativeXhrOpen);
    expect(XMLHttpRequest.prototype.send).not.toBe(nativeXhrSend);
    expect(navigator.sendBeacon).not.toBe(nativeSendBeacon);
    expect(Object.hasOwn(navigator, "onLine")).toBe(true);

    await fetch("/odysseus/descriptor-fetch").catch(() => {});
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/odysseus/descriptor-xhr");
    xhr.send("hull");
    xhr.abort();
    navigator.sendBeacon("/odysseus/descriptor-beacon", "oar");
    const socket = new WebSocket("wss://ithaca.invalid/descriptor");
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send("chart");
    expect(net.frames.map((f) => [f.url, f.data])).toEqual([
      ["wss://ithaca.invalid/descriptor", "chart"],
    ]);
    return net.requests.map((r) => [r.via, r.method, new URL(r.url).pathname]);
  });
  expect(firstRequests).toEqual([
    ["fetch", "GET", "/odysseus/descriptor-fetch"],
    ["xhr", "POST", "/odysseus/descriptor-xhr"],
    ["beacon", "POST", "/odysseus/descriptor-beacon"],
  ]);
  expect(snapshotNetworkGlobals(), "restored after successful case").toEqual(before);

  // 2. Cleanup on a thrown case with inherited globals.
  let thrownNet: FaultNetwork | undefined;
  await expect(
    runWithNetworkCleanup((net) => {
      thrownNet = net;
      navigator.sendBeacon("/odysseus/thrown-beacon", "storm");
      throw new Error("odysseus-aborted-case");
    }),
  ).rejects.toThrow("odysseus-aborted-case");
  expect(thrownNet!.requests.map((r) => [r.via, r.method, new URL(r.url).pathname])).toEqual([
    ["beacon", "POST", "/odysseus/thrown-beacon"],
  ]);
  expect(snapshotNetworkGlobals(), "restored after thrown case").toEqual(before);

  // 3. Second install and restore in the same page with inherited globals.
  const secondRequests = await runWithNetworkCleanup(async (net) => {
    navigator.sendBeacon("/odysseus/reinstall-beacon", "rudder");
    const socket = new WebSocket("wss://ithaca.invalid/reinstall");
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send("compass");
    expect(net.frames.map((f) => [f.url, f.data])).toEqual([
      ["wss://ithaca.invalid/reinstall", "compass"],
    ]);
    return net.requests.map((r) => [r.via, r.method, new URL(r.url).pathname]);
  });
  expect(secondRequests).toEqual([["beacon", "POST", "/odysseus/reinstall-beacon"]]);
  expect(snapshotNetworkGlobals(), "restored after second install").toEqual(before);

  // 4. Existing non-default own descriptors across success, throw, and reinstall.
  try {
    const delegatedFetches: string[] = [];
    const delegatedBeacons: string[] = [];
    const delegatedXhrOpens: string[] = [];
    const delegatedXhrSends: number[] = [];

    const customFetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      delegatedFetches.push(new URL(url, location.href).pathname);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const customSendBeacon: Navigator["sendBeacon"] = (url) => {
      delegatedBeacons.push(new URL(String(url), location.href).pathname);
      return true;
    };
    const customXhrOpen = function (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      delegatedXhrOpens.push(
        `${method.toUpperCase()}:${new URL(String(url), location.href).pathname}`,
      );
      return (nativeXhrOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
    } as typeof XMLHttpRequest.prototype.open;
    const customXhrSend = function (
      this: XMLHttpRequest,
      body?: Document | XMLHttpRequestBodyInit | null,
    ) {
      delegatedXhrSends.push(delegatedXhrSends.length + 1);
      return Reflect.apply(nativeXhrSend, this, [body]);
    };
    const customOnLineGet = () => false;

    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      enumerable: false,
      writable: false,
      value: nativeWebSocket,
    });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      enumerable: false,
      writable: false,
      value: customFetch,
    });
    Object.defineProperty(XMLHttpRequest.prototype, "open", {
      configurable: true,
      enumerable: false,
      writable: false,
      value: customXhrOpen,
    });
    Object.defineProperty(XMLHttpRequest.prototype, "send", {
      configurable: true,
      enumerable: false,
      writable: false,
      value: customXhrSend,
    });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      enumerable: false,
      writable: false,
      value: customSendBeacon,
    });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      enumerable: true,
      get: customOnLineGet,
      set: undefined,
    });

    const customBefore = snapshotNetworkGlobals();

    // 4a. Success path with non-default own descriptors.
    const ownFirstRequests = await runWithNetworkCleanup(async (net) => {
      const response = await fetch("/odysseus/nondefault-fetch");
      expect(response.status).toBe(200);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/odysseus/nondefault-xhr");
      xhr.send("mast");
      xhr.abort();
      expect(navigator.sendBeacon("/odysseus/nondefault-beacon", "sail")).toBe(true);
      const socket = new WebSocket("wss://ithaca.invalid/nondefault");
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send("stars");
      expect(net.frames.map((f) => [f.url, f.data])).toEqual([
        ["wss://ithaca.invalid/nondefault", "stars"],
      ]);
      return net.requests.map((r) => [r.via, r.method, new URL(r.url).pathname]);
    });
    expect(ownFirstRequests).toEqual([
      ["fetch", "GET", "/odysseus/nondefault-fetch"],
      ["xhr", "POST", "/odysseus/nondefault-xhr"],
      ["beacon", "POST", "/odysseus/nondefault-beacon"],
    ]);
    expect(delegatedFetches).toEqual(["/odysseus/nondefault-fetch"]);
    expect(delegatedXhrOpens).toEqual(["POST:/odysseus/nondefault-xhr"]);
    expect(delegatedXhrSends).toEqual([1]);
    expect(delegatedBeacons).toEqual(["/odysseus/nondefault-beacon"]);
    expect(snapshotNetworkGlobals(), "non-default own descriptors restored after success").toEqual(
      customBefore,
    );

    // 4b. Cleanup on a thrown case with non-default own descriptors.
    await expect(
      runWithNetworkCleanup(() => {
        navigator.sendBeacon("/odysseus/nondefault-throw", "keel");
        throw new Error("odysseus-nondefault-abort");
      }),
    ).rejects.toThrow("odysseus-nondefault-abort");
    expect(delegatedBeacons).toEqual(["/odysseus/nondefault-beacon", "/odysseus/nondefault-throw"]);
    expect(snapshotNetworkGlobals(), "non-default own descriptors restored after throw").toEqual(
      customBefore,
    );

    // 4c. Second install and restore with non-default own descriptors.
    const ownSecondRequests = await runWithNetworkCleanup((net) => {
      expect(navigator.sendBeacon("/odysseus/nondefault-reinstall", "helm")).toBe(true);
      return net.requests.map((r) => [r.via, r.method, new URL(r.url).pathname]);
    });
    expect(ownSecondRequests).toEqual([["beacon", "POST", "/odysseus/nondefault-reinstall"]]);
    expect(delegatedBeacons).toEqual([
      "/odysseus/nondefault-beacon",
      "/odysseus/nondefault-throw",
      "/odysseus/nondefault-reinstall",
    ]);
    expect(
      snapshotNetworkGlobals(),
      "non-default own descriptors restored after reinstall",
    ).toEqual(customBefore);
  } finally {
    restoreInitialGlobals();
  }

  expect(snapshotNetworkGlobals(), "native descriptors restored at end").toEqual(before);
});

const stopAll = (stream: MediaStream) => {
  for (const track of stream.getTracks()) track.stop();
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const probes = (net: FaultNetwork) =>
  net.requests.filter((r) => r.url.endsWith("/api/vpn-check")).length;

/** The real gate over a stand-in for the app, connected through the fault network. */
async function mountGate(ctx: TestContext, net: FaultNetwork) {
  const host = document.createElement("div");
  document.body.append(host);
  const ui = createBrainUiRoot({ storage: null, request: net.request });
  const renderer = createRoot(host);
  ctx.onTestFinished(() => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    host.remove();
    localStorage.removeItem("brain-ui:notice-client");
  });
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <ConnectionGate>
          <main>The way home to Ithaca</main>
        </ConnectionGate>
      </BrainUiProvider>,
    ),
  );
  ui.connection.connect();
  await expect.poll(() => host.querySelector("main"), { timeout: 5_000 }).toBeTruthy();
  await expect.poll(() => net.socket()?.readyState, { timeout: 5_000 }).toBe(1);
  return { host, ui, transcript: host.querySelector("main")! };
}

const pill = (host: HTMLElement) => host.querySelector('[role="status"]')?.textContent ?? null;
const loginField = (host: HTMLElement) => host.querySelector('input[type="password"]');

test("the fake microphone plays the fixture: its tone, encoded by today's dictation client", async (ctx) => {
  // Chromium's own fake device, fed the generated file by the project's launch flags.
  const raw = await navigator.mediaDevices.getUserMedia(RAW_AUDIO);
  ctx.onTestFinished(() => stopAll(raw));
  expect(Math.abs((await dominantFrequency(raw)) - FIXTURE_TONE_HZ)).toBeLessThan(
    TONE_TOLERANCE_HZ,
  );

  const net = network(ctx);
  const client = new DeepgramClient({
    url: "wss://speech.invalid/v1/listen",
    token: "odysseus",
    onEvent: () => {},
  });
  ctx.onTestFinished(() => client.stop());
  await client.start();
  const speech = () =>
    net.frames.filter((f) => f.url.startsWith("wss://speech.invalid/") && f.data instanceof Blob);
  await expect.poll(() => speech().length, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
  const bytes = speech().reduce((sum, f) => sum + f.bytes, 0);
  expect(bytes).toBeGreaterThan(0);
  // The recorder's container: WebM starts with the EBML magic.
  const head = new Uint8Array(await (speech()[0]!.data as Blob).slice(0, 4).arrayBuffer());
  expect([...head]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
});

test("the injected microphone plays a WAV through AudioContext, for engines without the fake-file flag", async (ctx) => {
  // Another tone than the launch fixture's, so the device cannot pass for it.
  const injected = installWavMicrophone(generateWav({ ...AUDIO_FIXTURES.note10s, toneHz: 750 }));
  ctx.onTestFinished(() => injected.restore());
  const stream = await navigator.mediaDevices.getUserMedia(RAW_AUDIO);
  ctx.onTestFinished(() => stopAll(stream));
  expect(Math.abs((await dominantFrequency(stream)) - 750)).toBeLessThan(TONE_TOLERANCE_HZ);
});

test("the network spy catches a fetch, an XHR, a beacon and a socket frame that bypass the root", async (ctx) => {
  const net = network(ctx);
  await fetch("/odysseus/raft-lashing.json").catch(() => {});
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/odysseus/xhr");
  xhr.send("oar");
  xhr.abort();
  navigator.sendBeacon("/odysseus/beacon", "sail");
  const socket = new WebSocket("wss://ithaca.invalid/ws");
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  socket.send(JSON.stringify({ type: "chat_message", text: "Which way is home?" }));

  expect(net.requests.map((r) => [r.via, r.method, new URL(r.url).pathname])).toEqual([
    ["fetch", "GET", "/odysseus/raft-lashing.json"],
    ["xhr", "POST", "/odysseus/xhr"],
    ["beacon", "POST", "/odysseus/beacon"],
  ]);
  expect(net.frames.map((f) => [f.url, f.data])).toEqual([
    [
      "wss://ithaca.invalid/ws",
      JSON.stringify({ type: "chat_message", text: "Which way is home?" }),
    ],
  ]);
});

test(
  "a transport drop produces today's reconnect pill, and recovery clears it",
  { timeout: 30_000 },
  async (ctx) => {
    const net = network(ctx, { onOpen: (s) => s.deliver(HELLO) });
    const { host, transcript } = await mountGate(ctx, net);
    expect(pill(host)).toBeNull();
    const opened = net.sockets.length;

    net.drop({ announce: true });
    // Three failed handshakes (1 s, 2 s, 4 s) ask the probe, which fails too.
    await expect
      .poll(() => pill(host), { timeout: 12_000, interval: 100 })
      .toBe("Connection lost — reconnecting…");
    expect(host.querySelector("main"), "the app stays mounted through a drop").toBe(transcript);

    net.recover();
    await expect.poll(() => pill(host), { timeout: 8_000, interval: 100 }).toBeNull();
    expect(net.socket()!.readyState).toBe(1);
    expect(net.sockets.length).toBeGreaterThan(opened);
    expect(host.querySelector("main")).toBe(transcript);
  },
);

test(
  "a reconnected socket clears the pill while the browser still reports itself offline",
  { timeout: 30_000 },
  async (ctx) => {
    const net = network(ctx, { onOpen: (s) => s.deliver(HELLO), browserOnline: false });
    const { host, ui } = await mountGate(ctx, net);
    const opened = net.sockets.length;

    net.drop();
    await expect
      .poll(() => pill(host), { timeout: 12_000, interval: 100 })
      .toBe("Connection lost — reconnecting…");
    const before = probes(net);
    expect(before, "no probe runs while the browser is offline and no socket is open").toBe(1);

    net.recover();
    await expect.poll(() => net.socket()!.readyState, { timeout: 10_000 }).toBe(1);
    await expect.poll(() => pill(host), { timeout: 2_000, interval: 100 }).toBeNull();
    expect(net.sockets.length).toBeGreaterThan(opened);
    expect(navigator.onLine).toBe(false);
    expect(ui.stores.connection.getState().vpnStatus).toBe("connected");
    expect(probes(net), "one probe settles it").toBe(before + 1);
  },
);

test("the fault network answers navigator.onLine and gives back what it found", (ctx) => {
  const native = Object.getOwnPropertyDescriptor(navigator, "onLine");
  ctx.onTestFinished(() => {
    if (native) Object.defineProperty(navigator, "onLine", native);
    else delete (navigator as { onLine?: boolean }).onLine;
  });
  const events: string[] = [];
  const observe = (event: Event) => events.push(`${event.type}:${navigator.onLine}`);
  for (const type of ["online", "offline"]) {
    window.addEventListener(type, observe);
    ctx.onTestFinished(() => window.removeEventListener(type, observe));
  }
  const inherited = navigator.onLine;
  const first = network(ctx);
  first.drop({ announce: true });
  first.recover();
  first.drop();
  expect(navigator.onLine, "an unannounced drop leaves the browser online").toBe(true);
  expect(events).toEqual(["offline:false", "online:true"]);
  first.restore();
  expect(Object.getOwnPropertyDescriptor(navigator, "onLine")).toEqual(native);
  expect(navigator.onLine).toBe(inherited);

  const own = { configurable: true, enumerable: true, get: () => false, set: undefined };
  Object.defineProperty(navigator, "onLine", own);
  network(ctx, {}).restore();
  expect(Object.getOwnPropertyDescriptor(navigator, "onLine")).toEqual(own);
});

test("an auth expiry produces today's login screen", { timeout: 30_000 }, async (ctx) => {
  const net = network(ctx, { onOpen: (s) => s.deliver(HELLO) });
  const { host } = await mountGate(ctx, net);
  expect(loginField(host)).toBeNull();
  const socket = net.socket()!;
  const closes: number[] = [];
  socket.addEventListener("close", (e) => closes.push((e as CloseEvent).code));

  net.expireAuth();
  // The 1008 close starts reconnects that fail their handshake; after three,
  // the gate asks the probe, which answers 401. The probe's own 15 s poll
  // would come too late for this window.
  await expect.poll(() => loginField(host), { timeout: 10_000, interval: 100 }).toBeTruthy();
  expect(host.querySelector("main"), "protected content is unmounted").toBeNull();
  expect(closes).toEqual([1008]);
});

test("a hidden page shown again asks the probe at once, as today's poller does", async (ctx) => {
  const net = network(ctx, { onOpen: (s) => s.deliver(HELLO) });
  await mountGate(ctx, net);
  await expect.poll(() => probes(net)).toBeGreaterThanOrEqual(1);
  await wait(200);
  const before = probes(net);
  const seen: string[] = [];
  const observe = () => seen.push(document.visibilityState);
  document.addEventListener("visibilitychange", observe);
  ctx.onTestFinished(() => document.removeEventListener("visibilitychange", observe));

  const hidden = hidePage();
  ctx.onTestFinished(() => hidden.show());
  hidden.show();
  await expect.poll(() => probes(net), { timeout: 2_000 }).toBe(before + 1);
  // What every handler in the app read, in order.
  expect(seen).toEqual(["hidden", "visible"]);
});

test("a microphone interruption ends the track and today's recorder stops sending", async (ctx) => {
  const mic = watchMicrophone();
  ctx.onTestFinished(() => mic.restore());
  const net = network(ctx);
  const client = new DeepgramClient({
    url: "wss://speech.invalid/v1/listen",
    token: "odysseus",
    onEvent: () => {},
  });
  ctx.onTestFinished(() => client.stop());
  await client.start();
  const speech = () =>
    net.frames.filter((f) => f.url.startsWith("wss://speech.invalid/") && f.data instanceof Blob)
      .length;
  await expect.poll(speech, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
  const [track] = mic.streams[0]!.getAudioTracks();
  const ended: string[] = [];
  track!.addEventListener("ended", () => ended.push(track!.readyState));

  mic.interrupt();
  // The recorder flushes its last chunk, then nothing more arrives.
  await wait(500);
  const settled = speech();
  await wait(1_000);
  expect(speech()).toBe(settled);
  expect(ended).toEqual(["ended"]);
});

const answer = (submissionId: string, note = "Sail west") =>
  ({
    v: 1,
    submissionId,
    principalKey: "odysseus",
    requestId: `ask-${submissionId}`,
    sessionId: "odysseus-ithaca",
    turnId: null,
    submittedAt: Date.UTC(2026, 6, 12, 9, 41),
    sent: false,
    payload: { kind: "ask_user", answer: note },
  }) as unknown as QueuedAnswer;

async function answerStore(ctx: TestContext) {
  const name = `odysseus-answers-${crypto.randomUUID()}`;
  ctx.onTestFinished(() => void indexedDB.deleteDatabase(name));
  return createIndexedDbAnswerStorage(name);
}
const ids = async (store: Awaited<ReturnType<typeof answerStore>>) =>
  ((await store.load()) as QueuedAnswer[]).map((a) => a.submissionId).sort();

test("a quota failure on the next write fails today's answer store, and keeps what committed", async (ctx) => {
  const store = await answerStore(ctx);
  await store.put(answer("troy"));
  const quota = failIndexedDbWrites({ next: true });
  ctx.onTestFinished(() => quota.restore());

  await expect(store.put(answer("aeolia"))).rejects.toMatchObject({ name: "QuotaExceededError" });
  expect(await ids(store)).toEqual(["troy"]);
  // Only the next write: the one after it commits.
  await store.put(answer("ithaca"));
  expect(await ids(store)).toEqual(["ithaca", "troy"]);
});

test("a quota failure after a byte threshold fails every later write", async (ctx) => {
  const store = await answerStore(ctx);
  const quota = failIndexedDbWrites({ afterBytes: 600 });
  ctx.onTestFinished(() => quota.restore());

  await store.put(answer("troy"));
  await expect(store.put(answer("aeolia", "x".repeat(400)))).rejects.toMatchObject({
    name: "QuotaExceededError",
  });
  // Smaller than the write that crossed it, and still refused: the origin is full.
  await expect(store.put(answer("ithaca", ""))).rejects.toMatchObject({
    name: "QuotaExceededError",
  });
  expect(await ids(store)).toEqual(["troy"]);
  expect(quota.failures).toBe(2);
  expect(quota.bytesWritten).toBeGreaterThan(0);
});

/** A raw database with one `notes` store keyed by `id`, removed when the test ends. */
async function notesDb(ctx: TestContext): Promise<IDBDatabase> {
  const name = `odysseus-notes-${crypto.randomUUID()}`;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("notes", { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  ctx.onTestFinished(() => {
    db.close();
    void indexedDB.deleteDatabase(name);
  });
  return db;
}
/** One readwrite transaction; resolves with how it ended. */
function transact(db: IDBDatabase, op: (store: IDBObjectStore) => void): Promise<string> {
  return new Promise((resolve) => {
    const tx = db.transaction("notes", "readwrite");
    tx.oncomplete = () => resolve("complete");
    tx.onabort = () => resolve(`abort:${tx.error?.name}`);
    op(tx.objectStore("notes"));
  });
}
const notes = (db: IDBDatabase) =>
  new Promise<string[]>((resolve) => {
    const req = db.transaction("notes").objectStore("notes").getAllKeys();
    req.onsuccess = () => resolve((req.result as string[]).sort());
  });

test("a quota failure lets a transaction queue all its writes, then aborts it whole", async (ctx) => {
  const db = await notesDb(ctx);
  const quota = failIndexedDbWrites({ next: true });
  ctx.onTestFinished(() => quota.restore());
  const thrown: string[] = [];

  const ended = await transact(db, (store) => {
    for (const id of ["chunk-1", "chunk-2", "index"]) {
      try {
        store.put({ id });
      } catch (error) {
        thrown.push((error as DOMException).name);
      }
    }
  });
  expect(ended).toBe("abort:QuotaExceededError");
  expect(thrown, "a real full disk refuses at commit, not at the second put").toEqual([]);
  expect(await notes(db)).toEqual([]);
});

test("a write that never commits gives its bytes back to the threshold", async (ctx) => {
  const db = await notesDb(ctx);
  // About 214 estimated bytes each: two fit under 500, three do not.
  const note = (id: string) => ({ id, text: "x".repeat(100) });
  const quota = failIndexedDbWrites({ afterBytes: 500 });
  ctx.onTestFinished(() => quota.restore());

  expect(await transact(db, (s) => s.add(note("a")))).toBe("complete");
  // A duplicate key: the transaction aborts and stores nothing.
  expect(await transact(db, (s) => s.add(note("a")))).toBe("abort:ConstraintError");
  // A duplicate key whose error is handled: the transaction completes without it.
  expect(
    await transact(db, (s) => {
      s.add(note("a")).onerror = (e) => e.preventDefault();
    }),
  ).toBe("complete");
  // A write the store refuses outright, larger than the whole budget: no key.
  expect(
    await transact(db, (s) => {
      expect(() => s.add({ text: "x".repeat(400) })).toThrow();
    }),
  ).toBe("complete");
  // The caller aborts, and writes again before any abort event.
  const aborted = db.transaction("notes", "readwrite");
  aborted.objectStore("notes").add(note("c"));
  aborted.abort();
  const retry = transact(db, (s) => s.add(note("b")));
  expect(await retry).toBe("complete");
  expect(await notes(db)).toEqual(["a", "b"]);
  expect(quota.failures).toBe(0);
});

const scene = new URL("./offline/scenes/answer-store.scene.ts", import.meta.url);

test(
  "a reload relaunches the page after its unload handlers ran, and committed storage survives",
  { timeout: 30_000 },
  async (ctx) => {
    const s = await openScene(scene);
    ctx.onTestFinished(() => s.close());
    await s.call("save", "troy");
    await s.call("keepSaving", "sea");

    await s.reload();
    expect(await s.call("launches")).toBe(2);
    expect(await s.call("pagehides")).toEqual([1]);
    expect(await s.call<string[]>("saved")).toContain("troy");
  },
);

test(
  "a termination relaunches the page with no unload handler run, mid-write, and committed storage survives",
  { timeout: 30_000 },
  async (ctx) => {
    const s = await openScene(scene);
    ctx.onTestFinished(() => s.close());
    await s.call("save", "troy");
    await s.call("keepSaving", "sea");

    await s.terminate();
    expect(await s.call("launches")).toBe(2);
    expect(await s.call("pagehides"), "no pagehide ran").toEqual([]);
    expect(await s.call<string[]>("saved")).toContain("troy");
  },
);
