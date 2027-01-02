import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { EXPLICIT_RESUME_PARAM } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { restorationOf } from "../stores/chat-state.js";
import type { BrainApi } from "../lib/api-client.js";
import { connectionLogOf } from "./connection-log.js";

/**
 * The socket's URL, saying whether this page resumes its chat itself (#6278):
 * the host then sends no history of its own. The flag names nothing.
 */
export function socketUrl(root: BrainUiServices, resumes: boolean): string {
  const url = root.wsUrl();
  return resumes ? `${url}${url.includes("?") ? "&" : "?"}${EXPLICIT_RESUME_PARAM}=1` : url;
}

// At most one upgrade and one catalogue per root. No SDK, liveness probes,
// retries or application callbacks until the gate admits a lease.
const initial = new WeakMap<BrainApi, ReturnType<typeof prepare>>();
// A replacement must prove the same login even after the provisional
// transport has been discarded. A later sign-in owns a different epoch.
const verified = new WeakMap<
  BrainApi,
  { root: BrainUiServices; epoch: number; account: string; principal: string; catalogue: string }
>();
export function verifiedLogin(root: BrainUiServices) {
  const login = verified.get(root.api);
  return login?.root === root && login.epoch === root.authLock.epoch() ? login : undefined;
}

// A refused probe clears the page's account without naming another one, and a
// later probe that gets no answer leaves it cleared. Both are about the network
// path. Only a different account, a success naming none, or a 401 ends the login.
export function keepsAccount(root: BrainUiServices, account: string) {
  const { accountKey, vpnStatus } = root.stores.connection.getState();
  return accountKey === null
    ? vpnStatus !== "connected" && vpnStatus !== "unauthorized"
    : accountKey === account;
}

// Even an offline gate or one using a custom transport owns queue admission.
// A root which has had a gate never falls back to standalone device authority.
const gated = new WeakSet<BrainUiServices>();
export function hasConnectionGate(root: BrainUiServices) {
  return gated.has(root);
}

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

export function beginStartup(root: BrainUiServices, localOnly: boolean) {
  gated.add(root);
  if (localOnly) return;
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

// Claim only the provisional body once, as the page opens. Every refresh queued under this
// login, including a coalesced follow-up and all retained pages, must still
// prove it. Capture the guard when queued so cancellation cannot downgrade
// a waiting refresh to an ordinary, unverified GET.
// `opening: false` leaves that body to the list, and always asks the host.
export function verifiedSessions(api: BrainApi, { opening = true } = {}) {
  const login = verified.get(api);
  if (!login || verifiedLogin(login.root) !== login) return;
  const { root, account, principal, catalogue } = login;
  const work = opening ? initial.get(api)?.claimCatalogue() : undefined;
  // Each read proves its own login, so a failed reachability probe does not
  // stop one while the socket, or the host itself, still answers.
  const current = () => {
    const flow = root.localWorkFlow.state.getState();
    return (
      !work?.signal.aborted &&
      verifiedLogin(root) === login &&
      root.authLock.state.getState().phase === "active" &&
      !flow.signingIn &&
      !flow.signingOut &&
      !flow.reloadingAfterSignIn &&
      keepsAccount(root, account) &&
      root.backendUrl(SESSION_PATH) === catalogue
    );
  };
  return {
    current,
    async read(cursor?: string, signal?: AbortSignal) {
      const result = cursor ? undefined : await work?.pending;
      if (!current()) throw new DOMException("Account context changed", "AbortError");
      if (result && work?.available() && result.principal === principal) return result.data;
      const path = cursor ? catalogue + "&retainedAfter=" + encodeURIComponent(cursor) : catalogue;
      const response = await root.request(path, {
        signal: work && signal ? AbortSignal.any([work.signal, signal]) : (work?.signal ?? signal),
        // Always revalidated. The host's validator covers the login as well as
        // the list, so a stored list is reused only for the login it names.
        headers: { "X-Brain-Login": "1" },
        cache: "no-cache",
        redirect: "error",
      });
      if (!current() || !response.ok)
        throw new DOMException("Session list unavailable", "AbortError");
      const changed = () => {
        void root.authLock.expire("Login changed");
        return new DOMException("Account context changed", "AbortError");
      };
      const named = response.headers.get("X-Brain-Principal");
      if (named && named !== principal) throw changed();
      const data = (await response.json()) as Awaited<ReturnType<BrainApi["sessions"]>>;
      if (!current()) throw new DOMException("Account context changed", "AbortError");
      // Only a complete list can fail to prove the login. Anything else, such
      // as a page from a service in between, says nothing about it.
      if (!Array.isArray(data?.sessions))
        throw new DOMException("Session list unavailable", "AbortError");
      if (!named) throw changed();
      return data;
    },
  };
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
  let resolve!: () => void;
  const ready = new Promise<void>((done) => {
    resolve = done;
  });
  const request = new AbortController();
  const chat = root.stores.chat.getState();
  const restoring = restorationOf(chat)?.sessionId;
  const socket = new WebSocket(socketUrl(root, !!restoring && !chat.historyOwners[restoring]));
  let metadata: ReturnType<typeof readSessions> | undefined = readSessions(
    catalogue,
    request.signal,
  ).catch(() => undefined);
  const frames: MessageEvent[] = [];
  let open: Event | undefined;
  let bytes = 0;
  let expected: string | undefined;
  let account: string | undefined;
  let opening: ReturnType<typeof setTimeout> | undefined;
  let login: string | undefined;
  let adopted = false,
    cancelled = false;
  let discarded = false;
  const recovery = new AbortController();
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
      if (state.accountKey !== before.accountKey && !(account && keepsAccount(root, account)))
        cancel();
      // Drops what was never verified. A refresh already under way proves its
      // own login and may still finish.
      else if (state.vpnStatus !== before.vpnStatus && state.vpnStatus !== "connected") discard();
    }),
  ];
  window.addEventListener("offline", discard);
  const timeout = setTimeout(discard, 5000);
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    recovery.abort();
    for (const stop of stops) stop();
    initial.delete(root.api);
    discard();
  }
  // Socket failure invalidates speculative work, not the probe's authority.
  // A refresh already waiting on this read must still get one verified retry.
  function discard() {
    if (discarded) return;
    discarded = true;
    clearTimeout(timeout);
    clearTimeout(opening);
    window.removeEventListener("offline", discard);
    request.abort();
    metadata = undefined;
    if (!adopted) {
      frames.length = 0;
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
    }
    resolve();
  }
  socket.onclose = (event) => {
    if (open && event.code === 1008 && current()) {
      const connection = root.stores.connection.getState();
      connection.recordWsClose(true, event.code);
      const log = connectionLogOf(root);
      log.transport("connected");
      log.closed({ code: event.code, opened: true });
      void root.authLock.expire(event.reason);
      // A cold page has no work to snapshot or lock. Invalidate the held
      // probe explicitly so it cannot make this revoked login active.
      if (connection.vpnStatus === "checking") connection.setVpnStatus("unauthorized");
      cancel();
    } else discard();
  };
  // The close event that follows an error carries the actual refusal code.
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
      return discard();
    if (!frames.length) {
      const parsed = parseServerMessage(event.data);
      if (!parsed.ok || parsed.message.type !== "server_hello" || !parsed.message.principalKey)
        return discard();
      login = parsed.message.principalKey;
      if (expected && login !== expected) return discard();
      resolve();
    }
    frames.push(event);
  };

  return {
    cancel,
    cancelled: () => cancelled,
    validate(key: string | null | undefined, principal: string | null | undefined) {
      if (!current() || !key || !principal) return cancel();
      account = key;
      expected = principal;
      verified.set(root.api, { root, epoch, account: key, principal, catalogue });
      if (login && login !== principal) return discard();
      // What mounts with the page asks for the list in this same task. A later
      // request follows something newer, such as a chat the user just started,
      // so it reads the host again instead of a list from before that.
      opening ??= setTimeout(() => {
        if (!metadata) return;
        metadata = undefined;
        request.abort();
      }, 0);
    },
    claimCatalogue() {
      const pending = metadata;
      metadata = undefined;
      return { pending, signal: recovery.signal, available: () => !discarded && matched() };
    },
    socket() {
      if (discarded || adopted || !matched()) return;
      return ready.then(() => {
        if (
          discarded ||
          !matched() ||
          !open ||
          !expected ||
          login !== expected ||
          socket.readyState !== 1
        )
          return;
        // Only the first SDK connection may adopt. Replay synchronously in
        // the next microtask, before another native message task can arrive.
        // A chat selected or left meanwhile changes only the flag, and with it
        // only whether the host sent a history nobody asked for.
        return (target: string) => {
          const same = target === url || target === socketUrl(root, true);
          if (discarded || adopted || !same || !matched()) return new WebSocket(target);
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
