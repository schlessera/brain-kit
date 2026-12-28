import { useBrainUiRoot } from "../root-context.js";
import type { BrainUiRoot } from "../root.js";
import { useEffect, useRef, useState } from "react";
import { canPollVpn, readVpnCheck } from "../lib/vpn-check.js";
import { type VpnStatus } from "../stores/connection-store.js";

const POLL_INTERVAL = 15_000;
// Tighter cadence while offline so recovery is near-immediate
const OFFLINE_POLL_INTERVAL = 3_000;
const TIMEOUT_MS = 5_000;

type VpnReading = { status: VpnStatus; accountKey?: string | null };

/** The host's account partition key (#1014): an opaque name, read defensively. */
function validAccountKey(key: unknown): string | null {
  return typeof key === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(key) ? key : null;
}

async function fetchVpnStatus(root: BrainUiRoot): Promise<VpnReading> {
  try {
    const { status, accountKey } = await readVpnCheck(root, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    // A 2xx whose body timed out, broke off or is not a JSON object proves
    // neither a working connection nor whose account it is.
    if (status >= 200 && status < 300 && accountKey !== undefined)
      return { status: "connected", accountKey: validAccountKey(accountKey) };
    if (status === 401) return { status: "unauthorized" };
    if (status === 403) return { status: "forbidden" };
    return { status: "unreachable" };
  } catch {
    return { status: "unreachable" };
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

    // An open socket disproves both a lost connection and a browser that says
    // it is offline, as it does beside a host on the same machine. Only a
    // probe can then name the account again, so that contradiction keeps
    // checks going until one settles it (#6701).
    const reconnected = () => {
      const { wsStatus, vpnStatus } = root.stores.connection.getState();
      return (
        document.visibilityState !== "hidden" &&
        wsStatus === "connected" &&
        vpnStatus === "unreachable"
      );
    };
    const mayPoll = () => canPollVpn() || reconnected();
    const poll = () => {
      if (mayPoll()) void check();
    };
    const pause = () => {
      if (mayPoll()) return;
      clearTimeout(timer);
      recheckRequested = false;
    };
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
        const { status, accountKey } = await fetchVpnStatus(root);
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
          } else if (mayPoll()) {
            const status = root.stores.connection.getState().vpnStatus;
            // Auth required but no valid session is still a reachable server.
            const reachable = status === "connected" || status === "unauthorized";
            timer = setTimeout(poll, reachable ? POLL_INTERVAL : OFFLINE_POLL_INTERVAL);
          }
        }
      }
    }

    // Re-check immediately when the network returns or the PWA is foregrounded
    // instead of waiting out the poll interval.
    const recheckNow = () => void check();
    const removeRecheck = root.registerVpnRecheck(recheckNow);
    const onVisible = () => {
      if (mayPoll()) void check();
      else pause();
    };
    const stopWatching = root.stores.connection.subscribe((state, previous) => {
      if (state.socketOpens !== previous.socketOpens && !canPollVpn() && reconnected())
        void check();
    });
    window.addEventListener("online", poll);
    window.addEventListener("offline", pause);
    document.addEventListener("visibilitychange", onVisible);

    // The initial reachability probe and explicit user retries also work
    // on local networks where the browser reports no internet connection.
    void check();

    return () => {
      disposed = true;
      clearTimeout(timer);
      removeRecheck();
      stopWatching();
      window.removeEventListener("online", poll);
      window.removeEventListener("offline", pause);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [root]);

  return {
    successfulProbeCount: successfulProbe.root === root ? successfulProbe.count : 0,
    localStatus,
  };
}
