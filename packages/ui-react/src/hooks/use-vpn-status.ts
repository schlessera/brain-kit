import { useBrainUiRoot } from "../root-context.js";
import type { BrainUiRoot } from "../root.js";
import { useEffect, useRef, useState } from "react";
import { beginStartup, verifiedLogin } from "../ws-client/startup.js";
import { readVpnCheck } from "../lib/vpn-check.js";
import { type VpnStatus } from "../stores/connection-store.js";

const POLL_INTERVAL = 15_000;
// Tighter cadence while offline so recovery is near-immediate
const OFFLINE_POLL_INTERVAL = 3_000;
const TIMEOUT_MS = 5_000;

type VpnReading = {
  status: VpnStatus;
  principalKey?: string | null;
  accountKey?: string | null;
  /** A 2xx answer whose body could not be read, so its account is unknown. */
  unreadable?: boolean;
};

/** The host's account partition key (#1014): an opaque name, read defensively. */
function validAccountKey(key: unknown): string | null {
  return typeof key === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(key) ? key : null;
}

async function fetchVpnStatus(root: BrainUiRoot, startup: boolean): Promise<VpnReading> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const { status, accountKey, principalKey } = await readVpnCheck(root, {
      signal: controller.signal,
      ...(startup ? { headers: { "X-Brain-Startup": "1" }, cache: "no-store" as const } : {}),
    });

    if (status >= 200 && status < 300)
      return {
        status: "connected",
        accountKey: validAccountKey(accountKey),
        principalKey,
        unreadable: accountKey === undefined,
      };
    if (status === 401) return { status: "unauthorized" };
    if (status === 403) return { status: "forbidden" };
    return { status: "unreachable" };
  } catch {
    return { status: "unreachable" };
  } finally {
    clearTimeout(timeout);
  }
}

export function useVpnStatus(localOnly = false) {
  const root = useBrainUiRoot();
  const local = useRef(localOnly);
  useEffect(() => {
    local.current = localOnly;
  }, [localOnly]);
  const [localStatus, setLocalStatus] = useState<VpnStatus>("unreachable");
  const [successfulProbe, setSuccessfulProbe] = useState({ root, count: 0 });

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let recheckRequested = false;
    let disposed = false;
    const startup = beginStartup(root, local.current);
    let initial = true;
    let lostNetwork = false;
    const offline = () => {
      if (initial && startup) lostNetwork = true;
    };
    window.addEventListener("offline", offline);

    async function check() {
      if (disposed) return;
      if (inFlight) {
        recheckRequested = true;
        return;
      }
      inFlight = true;
      const epoch = root.authLock.epoch();
      const opensAtStart = root.stores.connection.getState().socketOpens;
      try {
        const bound = verifiedLogin(root);
        const result = await fetchVpnStatus(root, (initial && !!startup) || !!bound);
        const { accountKey, principalKey } = result;
        const status = initial && lostNetwork ? "unreachable" : result.status;
        if (initial) {
          initial = false;
          if (startup?.cancelled()) return;
          const flow = root.localWorkFlow.state.getState();
          if (
            startup &&
            (flow.signingIn ||
              flow.signingOut ||
              flow.reloadingAfterSignIn ||
              root.stores.connection.getState().accountKey !== null)
          ) {
            startup.cancel();
            return;
          }
          if (
            disposed ||
            local.current ||
            status !== "connected" ||
            epoch !== root.authLock.epoch()
          )
            startup?.cancel();
          else startup?.validate(accountKey, principalKey);
        }
        // A socket that reached `open` while this probe was in flight is newer
        // reachability evidence than a failure the probe was started for.
        // Counting opens rather than sampling wsStatus twice also catches a
        // drop and a replacement open inside one probe, where both samples
        // read "connected".
        const socketOpenedDuringCheck =
          root.stores.connection.getState().socketOpens !== opensAtStart;
        if (!disposed && local.current) {
          // Reachability only: a local screen never acquires account authority.
          setLocalStatus(status);
          return;
        }
        if (!disposed && !(socketOpenedDuringCheck && status !== "connected")) {
          // A locked page is unlocked only by the explicit sign-in completion,
          // never by a background poll (including another tab signing in).
          if (epoch !== root.authLock.epoch() || root.authLock.state.getState().phase !== "active")
            return;
          // An answer cut short says nothing about a verified login unless it
          // names another one. It neither ends that login nor confirms it, so
          // everything stays as it was until the next poll.
          if (bound && result.unreadable && (!principalKey || principalKey === bound.principal))
            return;
          if (
            status === "connected" &&
            bound &&
            (bound.account !== accountKey || bound.principal !== principalKey)
          ) {
            if (!socketOpenedDuringCheck) await root.authLock.expire("Login changed");
            return;
          }
          if (status === "unauthorized") {
            await root.authLock.expire();
            if (disposed || root.authLock.state.getState().phase !== "active") return;
          }
          root.stores.connection.getState().setVpnStatus(status, accountKey);
          if (status === "connected") {
            setSuccessfulProbe((previous) => ({
              root,
              count: previous.root === root ? previous.count + 1 : 1,
            }));
          }
        }
      } finally {
        inFlight = false;
        if (!disposed) {
          clearTimeout(timer);
          if (recheckRequested) {
            recheckRequested = false;
            void check();
          } else {
            const status = root.stores.connection.getState().vpnStatus;
            // Auth required but no valid session is still a reachable server.
            const reachable = status === "connected" || status === "unauthorized";
            timer = setTimeout(check, reachable ? POLL_INTERVAL : OFFLINE_POLL_INTERVAL);
          }
        }
      }
    }

    // Re-check immediately when the network returns or the PWA is foregrounded
    // instead of waiting out the poll interval.
    const recheckNow = () => void check();
    const removeRecheck = root.registerVpnRecheck(recheckNow);
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    window.addEventListener("online", recheckNow);
    document.addEventListener("visibilitychange", onVisible);

    void check();

    return () => {
      disposed = true;
      window.removeEventListener("offline", offline);
      startup?.cancel();
      clearTimeout(timer);
      removeRecheck();
      window.removeEventListener("online", recheckNow);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [root]);

  return {
    successfulProbeCount: successfulProbe.root === root ? successfulProbe.count : 0,
    localStatus,
  };
}
