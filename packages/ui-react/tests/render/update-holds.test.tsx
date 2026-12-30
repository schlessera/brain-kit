// The service-worker update reload waits for a root's update holds (#1015):
// a live dictation, dictated text under review, a text field's draft, and
// any hold registered through `registerUpdateHold`. Each test drives a real
// `controllerchange` sequence through `useServiceWorkerUpdates` and counts
// reloads through its `reload` test hook, rather than asking the predicate.
// The dictation is the real `useDictation` over a fake ASR client and a
// deferred session request: no microphone and no network.
import { registerUpdateHoldsDom, unregisterUpdateHoldsDom } from "./update-holds-dom.js";
registerUpdateHoldsDom();

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import type { AsrClient } from "@schlessera/brain-ui-sdk/client";
import type { AsrEvent, VoiceSessionResponse } from "@schlessera/brain-ui-sdk/protocol";

import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import type { BrainApi } from "../../src/lib/api-client.js";
import { LocalWorkDialog } from "../../src/components/voice/local-work-dialog.js";
import { useDictation } from "../../src/voice/use-dictation.js";
import { registerUpdateHold, useServiceWorkerUpdates } from "../../src/index.js";
import { primeDictation } from "../fixtures/dictation-discovery.js";

const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  document.body.innerHTML = "";
});
afterAll(unregisterUpdateHoldsDom);

class FakeServiceWorker extends EventTarget {
  postMessage() {}
  state: ServiceWorkerState = "installing";
  install(): void {
    this.state = "installed";
    this.dispatchEvent(new Event("statechange"));
  }
}

class FakeServiceWorkerContainer extends EventTarget {
  controller: ServiceWorker | null = null;
  readonly worker = new FakeServiceWorker();
  readonly registration = Object.assign(new EventTarget(), {
    installing: this.worker as unknown as ServiceWorker,
  });
  async register(): Promise<ServiceWorkerRegistration> {
    return this.registration as unknown as ServiceWorkerRegistration;
  }
  takeControl(): void {
    this.controller = this.worker as unknown as ServiceWorker;
    this.dispatchEvent(new Event("controllerchange"));
  }
}

let serviceWorker: FakeServiceWorkerContainer;
beforeEach(() => {
  serviceWorker = new FakeServiceWorkerContainer();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: serviceWorker });
});

/** An update installed over an existing controller, then taking over. */
function takeOver() {
  act(() => {
    serviceWorker.worker.install();
    serviceWorker.takeControl();
  });
}

const session: VoiceSessionResponse = {
  providerId: "fake",
  url: "",
  expiresAt: Date.now() + 60_000,
  capabilities: { streaming: true, interimResults: true, keyterms: false, endpointing: false },
};

class FakeClient implements AsrClient {
  constructor(readonly emit: (event: AsrEvent) => void) {}
  drain: (() => void) | null = null;
  fail: ((error: Error) => void) | null = null;
  async start() {}
  stop() {}
  drainAndStop() {
    return new Promise<void>((resolve, reject) => {
      this.drain = resolve;
      this.fail = reject;
    });
  }
}

/** A root whose voice session stays pending until the test resolves it. */
function voiceRoot() {
  const sessions: ((s: VoiceSessionResponse) => void)[] = [];
  const clients: FakeClient[] = [];
  const api = {
    voiceSession: () =>
      new Promise<VoiceSessionResponse>((resolve) => {
        sessions.push(resolve);
      }),
    voiceOverrides: async () => ({ overrides: [] }),
  } as unknown as BrainApi;
  const root = createBrainUiRoot({ storage: null, api });
  primeDictation(root, "fake");
  root.asr.register("fake", (opts) => {
    const client = new FakeClient(opts.onEvent);
    clients.push(client);
    return client;
  });
  roots.push(root);
  return { root, sessions, clients };
}

/**
 * The reload guard as a shell mounts it, with the default DOM probe, and
 * dictation beside it under the same root. An existing controller makes the
 * next install an update rather than a first install.
 */
async function mountGuard(
  root: BrainUiRoot,
  controller: ServiceWorker | null = {} as ServiceWorker,
) {
  serviceWorker.controller = controller;
  let reloads = 0;
  const hook = renderHook(
    () => {
      useServiceWorkerUpdates({ isBusy: false, reload: () => reloads++ });
      return useDictation();
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={root}>{children}</BrainUiProvider>
      ),
    },
  );
  await act(async () => Promise.resolve());
  return { hook, reloads: () => reloads };
}

/** The composer's empty text field: the DOM probe sees nothing in it. */
function emptyComposer() {
  const textarea = document.createElement("textarea");
  document.body.append(textarea);
  return textarea;
}

test("a live dictation holds an update reload until it stops; then it reloads once", async () => {
  const { root, sessions } = voiceRoot();
  emptyComposer();
  const { hook, reloads } = await mountGuard(root);

  let started!: Promise<void>;
  act(() => {
    started = hook.result.current.start();
  });
  expect(root.stores.voice.getState().connecting, "the session is still connecting").toBe(true);
  takeOver();
  expect(reloads(), "no reload while busy: the dictation connects").toBe(0);

  await act(async () => {
    sessions[0]!(session);
    await started;
  });
  expect(root.stores.voice.getState().mode, "the mic is listening").toBe("dictate");
  expect(root.stores.voice.getState().connecting).toBe(false);
  act(() => root.stores.voice.getState().setAudioLevel(0.4));
  expect(reloads(), "no reload while busy: the dictation is live").toBe(0);

  await act(async () => {
    hook.result.current.cancel();
    await Promise.resolve();
  });
  expect(root.stores.voice.getState().mode).toBe("idle");
  expect(reloads(), "the dictation stopped: one reload").toBe(1);

  takeOver();
  expect(reloads(), "never a second").toBe(1);
});

test("a dictation draining its transcript after Done holds the reload until it settles", async () => {
  const { root, sessions, clients } = voiceRoot();
  const { hook, reloads } = await mountGuard(root);
  let started!: Promise<void>;
  act(() => {
    started = hook.result.current.start();
  });
  await act(async () => {
    sessions[0]!(session);
    await started;
  });

  let stopped!: Promise<void>;
  act(() => {
    stopped = hook.result.current.stop();
  });
  expect(root.stores.voice.getState().draining, "the transcript is draining").toBe(true);
  takeOver();
  expect(reloads(), "no reload while busy: the transcript drains").toBe(0);

  // Nothing was heard, so nothing waits for review afterwards.
  await act(async () => {
    clients[0]!.drain!();
    await stopped;
  });
  expect(root.stores.voice.getState().reviewText).toBe("");
  expect(reloads(), "drained and idle: one reload").toBe(1);
});

for (const phase of ["connecting", "listening"] as const)
  test(`a dictation torn down while ${phase} stops holding the reload; review text stays`, async () => {
    const { root, sessions } = voiceRoot();
    const { reloads } = await mountGuard(root);
    // The dictation is mounted apart from the guard, as a composer is.
    const dictation = renderHook(() => useDictation(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={root}>{children}</BrainUiProvider>
      ),
    });
    let started!: Promise<void>;
    act(() => {
      started = dictation.result.current.start();
    });
    if (phase === "listening")
      await act(async () => {
        sessions[0]!(session);
        await started;
      });
    takeOver();
    expect(reloads(), `no reload while busy: the dictation is ${phase}`).toBe(0);

    act(() => root.stores.voice.getState().setReviewText("Earlier take"));
    dictation.unmount();
    expect(root.stores.voice.getState().mode, "the dictation ended with its hook").toBe("idle");
    expect(reloads(), "review text still holds it").toBe(0);
    act(() => root.stores.voice.getState().clearReview());
    expect(reloads(), "nothing holds it any more: one reload").toBe(1);
  });

/** A dictation mounted apart from the guard, as a composer is. */
function mountDictation(initial: BrainUiRoot) {
  let current = initial;
  const hook = renderHook(() => useDictation(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <BrainUiProvider root={current}>{children}</BrainUiProvider>
    ),
  });
  return Object.assign(hook, {
    switchRoot(next: BrainUiRoot) {
      current = next;
      hook.rerender();
    },
  });
}

for (const torn of [false, true])
  test(`Done hands the transcript to review, words heard while it drains included, without a moment in which nothing holds the reload${torn ? ", even when the dictation is torn down mid-drain" : ""}`, async () => {
    const { root, sessions, clients } = voiceRoot();
    emptyComposer();
    const { reloads } = await mountGuard(root);
    const dictation = mountDictation(root);
    let started!: Promise<void>;
    act(() => {
      started = dictation.result.current.start();
    });
    await act(async () => {
      sessions[0]!(session);
      await started;
    });
    act(() => clients[0]!.emit({ type: "final", text: "Ask Nestor", endsTurn: false }));
    takeOver();
    expect(reloads()).toBe(0);

    let stopped!: Promise<void>;
    act(() => {
      stopped = dictation.result.current.stop();
    });
    // Torn down first, the last words arrive after the hook is gone.
    if (torn) dictation.unmount();
    act(() => clients[0]!.emit({ type: "final", text: "about the ships", endsTurn: false }));
    expect(reloads(), "no reload while busy: the transcript still drains").toBe(0);
    await act(async () => {
      clients[0]!.drain!();
      await stopped;
    });
    expect(root.stores.voice.getState().reviewText, "the whole transcript waits for review").toBe(
      "Ask Nestor about the ships",
    );
    expect(root.stores.voice.getState().mode).toBe("idle");
    expect(reloads(), "no reload while busy: the transcript moved from capture to review").toBe(0);

    act(() => root.stores.voice.getState().clearReview());
    expect(reloads(), "the review card closed: one reload").toBe(1);
  });

test("a field's text holds the reload while a replaced root's dictation is torn down", async () => {
  const ithaca = voiceRoot();
  const pylos = voiceRoot();
  const field = emptyComposer();
  field.value = "Twenty trees for the raft";
  serviceWorker.controller = {} as ServiceWorker;
  let reloads = 0;
  let current = ithaca.root;
  // Dictation first, as a composer that also hosts the guard would: its
  // teardown runs before the guard rebinds to the new root.
  const hook = renderHook(
    () => {
      const dictation = useDictation();
      useServiceWorkerUpdates({ isBusy: false, reload: () => reloads++ });
      return dictation;
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={current}>{children}</BrainUiProvider>
      ),
    },
  );
  await act(async () => Promise.resolve());
  act(() => {
    void hook.result.current.start();
  });
  takeOver();
  expect(reloads).toBe(0);

  current = pylos.root;
  act(() => hook.rerender());
  expect(ithaca.root.stores.voice.getState().mode, "Ithaca's dictation ended with the switch").toBe(
    "idle",
  );
  expect(reloads, "no reload while busy: the field still holds text").toBe(0);
  act(() => {
    field.value = "";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(reloads, "the field emptied: one reload").toBe(1);
});

test("a drain that fails still hands what was heard to review and ends the dictation", async () => {
  const { root, sessions, clients } = voiceRoot();
  const { reloads } = await mountGuard(root);
  const dictation = mountDictation(root);
  let started!: Promise<void>;
  act(() => {
    started = dictation.result.current.start();
  });
  await act(async () => {
    sessions[0]!(session);
    await started;
  });
  act(() =>
    clients[0]!.emit({ type: "final", text: "Ask Nestor about the ships", endsTurn: false }),
  );
  takeOver();
  let stopped!: Promise<void>;
  act(() => {
    stopped = dictation.result.current.stop();
  });
  dictation.unmount();
  let failure: unknown = null;
  await act(async () => {
    clients[0]!.fail!(new Error("socket closed"));
    await stopped.catch((error) => {
      failure = error;
    });
  });
  expect((failure as Error | null)?.message, "the failure is not swallowed").toBe("socket closed");
  expect(root.stores.voice.getState().mode, "the dictation ended").toBe("idle");
  expect(root.stores.voice.getState().reviewText, "what was heard waits for review").toBe(
    "Ask Nestor about the ships",
  );
  expect(reloads(), "no reload while busy: the transcript waits for review").toBe(0);
  act(() => root.stores.voice.getState().clearReview());
  expect(reloads(), "nothing holds it: one reload").toBe(1);
});

test("tearing down one dictation hook leaves a dictation another hook started on the same root live", async () => {
  const { root, sessions } = voiceRoot();
  const { reloads } = await mountGuard(root);
  const first = mountDictation(root);
  const second = mountDictation(root);
  let started!: Promise<void>;
  act(() => {
    started = first.result.current.start();
  });
  await act(async () => {
    sessions[0]!(session);
    await started;
  });
  act(() => {
    started = second.result.current.start();
  });
  await act(async () => {
    sessions[1]!(session);
    await started;
  });
  takeOver();

  first.unmount();
  expect(root.stores.voice.getState().mode, "the second dictation is still live").toBe("dictate");
  expect(reloads(), "no reload while busy: the second dictation is live").toBe(0);
  await act(async () => {
    second.result.current.cancel();
    await Promise.resolve();
  });
  expect(reloads(), "the second dictation stopped: one reload").toBe(1);
});

test("an old root's drain settling does not leave a newer root's dictation unable to end", async () => {
  const ithaca = voiceRoot();
  const pylos = voiceRoot();
  const { reloads } = await mountGuard(pylos.root);
  const dictation = mountDictation(ithaca.root);
  let started!: Promise<void>;
  act(() => {
    started = dictation.result.current.start();
  });
  await act(async () => {
    ithaca.sessions[0]!(session);
    await started;
  });
  let stopped!: Promise<void>;
  act(() => {
    stopped = dictation.result.current.stop();
  });

  dictation.switchRoot(pylos.root);
  act(() => {
    started = dictation.result.current.start();
  });
  await act(async () => {
    pylos.sessions[0]!(session);
    await started;
  });
  takeOver();
  await act(async () => {
    ithaca.clients[0]!.drain!();
    await stopped;
  });
  expect(reloads(), "no reload while busy: Pylos is dictating").toBe(0);

  dictation.unmount();
  expect(pylos.root.stores.voice.getState().mode, "Pylos's dictation ended with its hook").toBe(
    "idle",
  );
  expect(reloads(), "nothing holds it: one reload").toBe(1);
});

test("dictated text waiting for review holds the reload with the composer's field empty; accepting it releases one reload", async () => {
  const { root } = voiceRoot();
  const field = emptyComposer();
  const { reloads } = await mountGuard(root);
  act(() => root.stores.voice.getState().setReviewText("Ask Nestor about the ships"));
  expect(field.value, "the DOM probe has nothing to see").toBe("");

  takeOver();
  expect(reloads(), "no reload while busy: the transcript is unaccepted").toBe(0);

  act(() => root.stores.voice.getState().clearReview());
  expect(reloads(), "the review card closed: one reload").toBe(1);
});

test("a recording on the device holds the reload while it opens, records and hands over its last chunk; then it reloads once", async () => {
  const { root } = voiceRoot();
  emptyComposer();
  const { reloads } = await mountGuard(root);
  const voice = () => root.stores.voice.getState();
  act(() => voice().setLocal("opening"));
  takeOver();
  expect(reloads(), "no reload while busy: the microphone is opening").toBe(0);
  act(() => voice().setLocal("recording"));
  expect(reloads(), "no reload while busy: recording").toBe(0);
  act(() => voice().setLocal("stopping"));
  expect(reloads(), "no reload while busy: the final chunk is on its way").toBe(0);
  act(() => voice().setLocal("idle"));
  expect(reloads(), "the recording ended: one reload").toBe(1);
});

test("a nonempty text field holds the reload until it is emptied", async () => {
  const { root } = voiceRoot();
  const field = emptyComposer();
  field.value = "Twenty trees for the raft";
  const { reloads } = await mountGuard(root);

  takeOver();
  expect(reloads(), "no reload while busy: the draft is in the field").toBe(0);

  act(() => {
    field.value = "";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(reloads(), "the field emptied: one reload").toBe(1);
});

test("a hold registered through registerUpdateHold holds the reload while busy and releases it when idle", async () => {
  const { root } = voiceRoot();
  // A stand-in for a running local recording.
  let recording = true;
  const listeners = new Set<() => void>();
  const release = registerUpdateHold(root, {
    busy: () => recording,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  });
  const { reloads } = await mountGuard(root);

  takeOver();
  expect(reloads(), "no reload while the recording runs").toBe(0);
  act(() => {
    for (const l of listeners) l();
  });
  expect(reloads(), "a change that leaves it busy is no release").toBe(0);

  act(() => {
    recording = false;
    for (const l of listeners) l();
  });
  expect(reloads(), "the recording stopped: one reload").toBe(1);
  release();
  expect(listeners.size, "releasing the hold unsubscribes it").toBe(0);
});

test("a hold written as a class keeps its own state when the guard asks it", async () => {
  const { root } = voiceRoot();
  class Recording {
    running = true;
    listeners = new Set<() => void>();
    busy() {
      return this.running;
    }
    subscribe(onChange: () => void) {
      this.listeners.add(onChange);
      return () => {
        this.listeners.delete(onChange);
      };
    }
  }
  const recording = new Recording();
  registerUpdateHold(root, recording);
  const { reloads } = await mountGuard(root);
  takeOver();
  expect(reloads(), "no reload while busy: the recording runs").toBe(0);
  act(() => {
    recording.running = false;
    for (const l of recording.listeners) l();
  });
  expect(reloads(), "the recording stopped: one reload").toBe(1);
});

test("releasing a busy registered hold is itself the transition to idle", async () => {
  const { root } = voiceRoot();
  const release = registerUpdateHold(root, { busy: () => true, subscribe: () => () => {} });
  const { reloads } = await mountGuard(root);
  takeOver();
  expect(reloads()).toBe(0);
  act(() => release());
  expect(reloads(), "the hold is gone: one reload").toBe(1);
});

test("with nothing busy an update takeover reloads once, and a first install never reloads", async () => {
  const { root } = voiceRoot();
  emptyComposer();
  const { reloads } = await mountGuard(root);
  takeOver();
  expect(reloads(), "idle: the update reloads at once").toBe(1);
  takeOver();
  expect(reloads(), "and only once").toBe(1);

  cleanup();
  serviceWorker = new FakeServiceWorkerContainer();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: serviceWorker });
  let firstInstallReloads = 0;
  renderHook(
    () => useServiceWorkerUpdates({ isBusy: false, reload: () => firstInstallReloads++ }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={root}>{children}</BrainUiProvider>
      ),
    },
  );
  await act(async () => Promise.resolve());
  // No controller yet: this is the first install.
  takeOver();
  expect(firstInstallReloads, "a first install never reloads").toBe(0);
});

test("update already installed or waiting before register() resolves still holds while busy and reloads once when released (#4477)", async () => {
  // Case 1: after a first install (so hadControllerOnMount is false), an updatefound
  // worker is already "installed" before trackInstalling attaches its statechange listener.
  {
    const { root } = voiceRoot();
    emptyComposer();
    let held = true;
    const listeners = new Set<() => void>();
    const release = registerUpdateHold(root, {
      busy: () => held,
      subscribe: (onChange) => {
        listeners.add(onChange);
        return () => listeners.delete(onChange);
      },
    });
    const container = new FakeServiceWorkerContainer();
    const reg = Object.assign(new EventTarget(), {
      installing: container.worker as unknown as ServiceWorker | null,
      waiting: null as ServiceWorker | null,
    });
    container.register = async () => reg as unknown as ServiceWorkerRegistration;
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });

    let reloads = 0;
    renderHook(() => useServiceWorkerUpdates({ isBusy: false, reload: () => reloads++ }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={root}>{children}</BrainUiProvider>
      ),
    });
    await act(async () => Promise.resolve());

    // First install establishes the controller without reloading.
    act(() => {
      container.worker.install();
      container.takeControl();
    });
    expect(reloads, "SW_ALREADY_INSTALLED_FIRST_INSTALL_NO_RELOAD").toBe(0);

    // Second worker is already "installed" when updatefound exposes it.
    const nextWorker = new FakeServiceWorker();
    nextWorker.state = "installed";
    reg.installing = nextWorker as unknown as ServiceWorker;
    act(() => {
      reg.dispatchEvent(new Event("updatefound"));
      container.controller = nextWorker as unknown as ServiceWorker;
      container.dispatchEvent(new Event("controllerchange"));
    });
    expect(reloads, "SW_ALREADY_INSTALLED_HOLDS_WHILE_BUSY").toBe(0);

    act(() => {
      held = false;
      for (const listener of listeners) listener();
      release();
    });
    expect(reloads, "SW_ALREADY_INSTALLED_RELOADS_ONCE").toBe(1);
    cleanup();
  }

  // Case 2: after a first install (so hadControllerOnMount is false), register()
  // resolves when the next worker has already moved to registration.waiting.
  {
    const { root } = voiceRoot();
    emptyComposer();
    const release = registerUpdateHold(root, { busy: () => true, subscribe: () => () => {} });
    const waitingContainer = new FakeServiceWorkerContainer();
    let resolveRegister!: (reg: ServiceWorkerRegistration) => void;
    waitingContainer.register = () =>
      new Promise<ServiceWorkerRegistration>((resolve) => {
        resolveRegister = resolve;
      });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: waitingContainer,
    });

    let reloads = 0;
    renderHook(() => useServiceWorkerUpdates({ isBusy: false, reload: () => reloads++ }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={root}>{children}</BrainUiProvider>
      ),
    });

    // First install sets controller before register() resolves; no reload.
    act(() => {
      waitingContainer.worker.install();
      waitingContainer.takeControl();
    });
    expect(reloads, "SW_WAITING_FIRST_INSTALL_NO_RELOAD").toBe(0);

    const nextWorker = new FakeServiceWorker();
    nextWorker.state = "installed";
    const reg = Object.assign(new EventTarget(), {
      installing: null,
      waiting: nextWorker as unknown as ServiceWorker,
    });
    await act(async () => {
      resolveRegister(reg as unknown as ServiceWorkerRegistration);
      await Promise.resolve();
    });
    act(() => {
      waitingContainer.controller = nextWorker as unknown as ServiceWorker;
      waitingContainer.dispatchEvent(new Event("controllerchange"));
    });
    expect(reloads, "SW_WAITING_HOLDS_WHILE_BUSY").toBe(0);
    act(() => release());
    expect(reloads, "SW_WAITING_RELOADS_ONCE").toBe(1);
    cleanup();
  }

  // Case 3: controllerchange fires before register() resolves over an existing controller.
  {
    const { root } = voiceRoot();
    emptyComposer();
    const release = registerUpdateHold(root, { busy: () => true, subscribe: () => () => {} });
    const early = new FakeServiceWorkerContainer();
    early.controller = {} as ServiceWorker;
    early.register = () => new Promise<ServiceWorkerRegistration>(() => {});
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: early });

    let reloads = 0;
    renderHook(() => useServiceWorkerUpdates({ isBusy: false, reload: () => reloads++ }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={root}>{children}</BrainUiProvider>
      ),
    });
    act(() => {
      early.worker.install();
      early.takeControl();
    });
    expect(reloads, "SW_EARLY_TAKEOVER_HOLDS_WHILE_BUSY").toBe(0);
    act(() => release());
    expect(reloads, "SW_EARLY_TAKEOVER_RELOADS_ONCE").toBe(1);
    cleanup();
  }

  // Control: first install with controllerchange before register() resolves still never reloads.
  {
    const { root } = voiceRoot();
    emptyComposer();
    const firstInstall = new FakeServiceWorkerContainer();
    firstInstall.register = () => new Promise<ServiceWorkerRegistration>(() => {});
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: firstInstall });

    let reloads = 0;
    renderHook(() => useServiceWorkerUpdates({ isBusy: false, reload: () => reloads++ }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <BrainUiProvider root={root}>{children}</BrainUiProvider>
      ),
    });
    act(() => {
      firstInstall.worker.install();
      firstInstall.takeControl();
    });
    expect(reloads, "SW_EARLY_FIRST_INSTALL_NEVER_RELOADS").toBe(0);
  }
});

test("foreground and online share the 30-minute update budget, retry failures and detach", async () => {
  const { root } = voiceRoot();
  const interval = 30 * 60_000;
  let now = 0;
  let calls = 0;
  let visible = true;
  const previous = Object.getOwnPropertyDescriptor(document, "visibilityState");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const removeWindow = spyOn(window, "removeEventListener");
  const removeDocument = spyOn(document, "removeEventListener");
  try {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (visible ? "visible" : "hidden"),
    });
    Object.assign(serviceWorker.registration, {
      update: async () => {
        if (++calls === 3) throw new Error("offline");
      },
    });
    const { hook } = await mountGuard(root);
    const foreground = () => document.dispatchEvent(new Event("visibilitychange"));
    const online = () => window.dispatchEvent(new Event("online"));
    now = interval - 1;
    online();
    expect(calls).toBe(0);
    now++;
    visible = false;
    foreground();
    expect(calls).toBe(0);
    visible = true;
    foreground();
    foreground();
    online();
    expect(calls).toBe(1);
    now += interval;
    online();
    foreground();
    expect(calls).toBe(2);
    now += interval;
    foreground();
    await Promise.resolve();
    expect(errors).toHaveBeenCalledWith("[sw] Update failed:", expect.any(Error));
    online();
    expect(calls).toBe(4);
    hook.unmount();
    expect(removeWindow).toHaveBeenCalledWith("online", expect.any(Function));
    expect(removeDocument).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    now += interval;
    online();
    foreground();
    expect(calls).toBe(4);
  } finally {
    removeDocument.mockRestore();
    removeWindow.mockRestore();
    errors.mockRestore();
    clock.mockRestore();
    if (previous) Object.defineProperty(document, "visibilityState", previous);
    else Reflect.deleteProperty(document, "visibilityState");
  }
});

/** One request from the waiting worker while the other tab's reply is still outstanding. */
function readiness(confirm: boolean, source = serviceWorker.worker) {
  let answer: string | undefined;
  serviceWorker.dispatchEvent(
    Object.assign(new Event("message"), {
      data: { type: "CHECK_UPDATE", confirm },
      source,
      ports: [{ postMessage: (vote: { type: string }) => (answer = vote.type), close() {} }],
    }),
  );
  return answer;
}

test("a tab cannot vote idle until registration identifies the worker it can notify", async () => {
  const { root } = voiceRoot();
  const field = emptyComposer();
  const worker = serviceWorker.worker;
  worker.install();
  let registered!: (registration: ServiceWorkerRegistration) => void;
  serviceWorker.register = () => new Promise((resolve) => (registered = resolve));
  await mountGuard(root);
  expect(readiness(false)).toBe("UPDATE_BUSY");
  expect(readiness(true)).toBe("UPDATE_BUSY");
  field.value = "Keep the course";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => {
    registered(
      Object.assign(serviceWorker.registration, {
        waiting: worker,
      }) as unknown as ServiceWorkerRegistration,
    );
    await Promise.resolve();
  });
  expect(readiness(true)).toBe("UPDATE_BUSY");
  field.value = "";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  expect(readiness(true, new FakeServiceWorker())).toBe("UPDATE_BUSY");
  expect(readiness(false)).toBe("UPDATE_IDLE");
  expect(readiness(true)).toBe("SKIP_WAITING");
});

test("input revokes an idle reply after a programmatic clear without an input event", async () => {
  const { root } = voiceRoot();
  const field = emptyComposer();
  field.value = "First course";
  const request = spyOn(serviceWorker.worker, "postMessage");
  await mountGuard(root);
  serviceWorker.worker.install();
  expect(readiness(false)).toBe("UPDATE_BUSY");
  field.value = "";
  expect(readiness(false)).toBe("UPDATE_IDLE");
  expect(readiness(true)).toBe("SKIP_WAITING");
  request.mockClear();
  field.value = "Change course";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  expect(request).toHaveBeenCalledWith({ type: "CHECK_UPDATE", changed: true });
  expect(readiness(true)).toBe("UPDATE_BUSY");
});

test("work that begins busy revokes a confirmed vote as it registers its hold", async () => {
  const { root } = voiceRoot();
  const request = spyOn(serviceWorker.worker, "postMessage");
  await mountGuard(root);
  serviceWorker.worker.install();
  expect(readiness(false)).toBe("UPDATE_IDLE");
  expect(readiness(true)).toBe("SKIP_WAITING");
  request.mockClear();
  const idle = registerUpdateHold(root, { busy: () => false, subscribe: () => () => {} });
  expect(request, "an idle hold changes nothing").not.toHaveBeenCalled();
  const dialog = render(
    <BrainUiProvider root={root}>
      <LocalWorkDialog title="Keep Ithaca's logbook" onCancel={() => {}}>
        <button type="button">Keep it</button>
      </LocalWorkDialog>
    </BrainUiProvider>,
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith({ type: "CHECK_UPDATE", changed: true });
  expect(readiness(true)).toBe("UPDATE_BUSY");
  dialog.unmount();
  idle();
  expect(readiness(true)).toBe("SKIP_WAITING");
});

for (const phase of ["waiting", "installed", "installing"] as const)
  test(`a force-reloaded tab votes on a worker ${phase} at registration and reloads after takeover`, async () => {
    const { root } = voiceRoot();
    const field = emptyComposer();
    const worker = serviceWorker.worker;
    if (phase !== "installing") worker.install();
    Object.assign(serviceWorker.registration, {
      active: new FakeServiceWorker(),
      ...(phase === "waiting" ? { installing: null, waiting: worker } : {}),
    });
    const { reloads } = await mountGuard(root, null);
    if (phase === "installing") worker.install();
    expect(readiness(false)).toBe("UPDATE_IDLE");
    expect(readiness(true)).toBe("SKIP_WAITING");
    field.value = "Twenty trees for the raft";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(readiness(true)).toBe("UPDATE_BUSY");
    act(() => serviceWorker.takeControl());
    expect(reloads()).toBe(0);
    act(() => {
      field.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(reloads()).toBe(1);
  });
