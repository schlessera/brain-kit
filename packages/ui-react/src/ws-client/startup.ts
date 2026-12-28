import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
import type { BrainApi } from "../lib/api-client.js";

// At most one upgrade and one catalogue per root. No SDK, liveness probes,
// retries or application callbacks until the gate admits a lease.
const initial = new WeakMap<BrainApi, ReturnType<typeof prepare>>();
const native = new WeakSet<BrainApi>();
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_PENDING_FRAMES = 64;
const SESSION_PATH = "/api/sessions?includeRetainedConversations=true";

export function allowNativeStartup(api: BrainApi) {
  native.add(api);
}

export function cancelStartup(root: BrainUiServices) {
  initial.get(root.api)?.cancel();
}

export function beginStartup(root: BrainUiServices) {
  const state = root.stores.connection.getState();
  const flow = root.localWorkFlow.state.getState();
  if (
    !native.has(root.api) ||
    initial.has(root.api) ||
    state.vpnStatus !== "checking" ||
    state.socketOpens ||
    state.wsStatus !== "disconnected" ||
    state.accountKey ||
    root.authLock.state.getState().phase !== "active" ||
    flow.signingIn ||
    flow.signingOut ||
    flow.reloadingAfterSignIn ||
    root.localWorkFlow.hasSignIn() ||
    typeof window.WebSocket !== "function" ||
    navigator.onLine === false ||
    !/^https?:$/.test(window.location.protocol)
  )
    return;
  try {
    if (
      new URL(root.backendUrl(SESSION_PATH), window.location.href).origin !== window.location.origin
    )
      return;
    const work = prepare(root);
    initial.set(root.api, work);
    return work;
  } catch {
    // Constructor refused the upgrade. The regular lease owns error handling.
    return;
  }
}

export function initialSocket(root: BrainUiServices) {
  return initial.get(root.api)?.socket();
}

export function initialSessions(api: BrainApi) {
  return initial.get(api)?.sessions();
}

// A delayed probe must not retain an unbounded decoded catalogue. Only this
// read can be shared, and only with the first refresh of this particular root.
async function readSessions(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    signal,
    headers: { "Content-Type": "application/json", "X-Brain-Startup": "1" },
    cache: "no-store",
    redirect: "error",
  });
  const principal = response.headers.get("X-Brain-Principal");
  if (!principal || !response.ok || !response.body) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "",
    bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_PENDING_BYTES) {
      await reader.cancel();
      return;
    }
    text += decoder.decode(value, { stream: true });
  }
  const data = JSON.parse(text + decoder.decode()) as Awaited<ReturnType<BrainApi["sessions"]>>;
  if (Array.isArray(data?.sessions)) return { principal, data };
}

function prepare(root: BrainUiServices) {
  const url = root.wsUrl();
  const catalogue = root.backendUrl(SESSION_PATH);
  const epoch = root.authLock.epoch();
  const socket = new WebSocket(url);
  const request = new AbortController();
  let metadata: ReturnType<typeof readSessions> | undefined = readSessions(
    catalogue,
    request.signal,
  ).catch(() => undefined);
  const frames: MessageEvent[] = [];
  let open: Event | undefined;
  let bytes = 0;
  let expected: string | undefined;
  let account: string | undefined;
  let login: string | undefined;
  let adopted = false,
    cancelled = false;
  const ready = Promise.withResolvers<void>();
  const current = () =>
    !cancelled &&
    root.authLock.epoch() === epoch &&
    root.authLock.state.getState().phase === "active" &&
    root.wsUrl() === url &&
    root.backendUrl(SESSION_PATH) === catalogue;
  const matched = () =>
    current() &&
    !!account &&
    root.stores.connection.getState().accountKey === account &&
    root.stores.connection.getState().vpnStatus === "connected";
  const stops = [
    root.authLock.state.subscribe(({ phase }) => {
      if (phase !== "active") cancel();
    }),
    root.localWorkFlow.state.subscribe((flow) => {
      if (flow.signingIn || flow.signingOut || flow.reloadingAfterSignIn) cancel();
    }),
    root.stores.connection.subscribe((state, before) => {
      if (
        (state.accountKey !== before.accountKey && state.accountKey !== account) ||
        (state.vpnStatus !== before.vpnStatus && state.vpnStatus !== "connected")
      )
        cancel();
    }),
  ];
  window.addEventListener("offline", cancel);
  const timeout = setTimeout(cancel, 5000);
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(timeout);
    window.removeEventListener("offline", cancel);
    for (const stop of stops) stop();
    initial.delete(root.api);
    request.abort();
    metadata = undefined;
    if (!adopted) {
      frames.length = 0;
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
    }
    ready.resolve();
  }
  socket.onclose = socket.onerror = cancel;
  socket.onopen = (event) => {
    open = event;
  };
  socket.onmessage = (event) => {
    if (
      typeof event.data !== "string" ||
      frames.length >= MAX_PENDING_FRAMES ||
      event.data.length > MAX_PENDING_BYTES ||
      (bytes += new TextEncoder().encode(event.data).length) > MAX_PENDING_BYTES
    )
      return cancel();
    if (!frames.length) {
      const parsed = parseServerMessage(event.data);
      if (!parsed.ok || parsed.message.type !== "server_hello" || !parsed.message.principalKey)
        return cancel();
      login = parsed.message.principalKey;
      if (expected && login !== expected) return cancel();
      ready.resolve();
    }
    frames.push(event);
  };

  return {
    cancel,
    validate(key: string | null | undefined, principal: string | null | undefined) {
      if (!current() || !key || !principal || (login && login !== principal)) return cancel();
      account = key;
      expected = principal;
    },
    sessions() {
      if (!metadata || !matched()) return;
      const pending = metadata;
      metadata = undefined;
      return pending.then((result) => {
        if (!matched()) throw new DOMException("Account context changed", "AbortError");
        return result && result.principal === expected ? result.data : root.api.sessions();
      });
    },
    socket() {
      if (adopted || !matched()) return;
      return ready.promise.then(() => {
        if (!matched() || !open || !expected || login !== expected || socket.readyState !== 1)
          return;
        // Only the first SDK connection may adopt. Replay synchronously in
        // the next microtask, before another native message task can arrive.
        return (target: string) => {
          if (adopted || target !== url || !matched()) return new WebSocket(target);
          adopted = true;
          queueMicrotask(() => {
            if (!matched()) {
              socket.close();
              return;
            }
            socket.onopen?.(open!);
            for (const event of frames.splice(0)) {
              if (!matched()) break;
              socket.onmessage?.(event);
            }
          });
          return socket;
        };
      });
    },
  };
}
