import { useEffect, useRef } from "react";
import { useBrainUiRoot } from "../root-context.js";
import { registerUpdateHold, subscribeUpdateHolds, updateHeld } from "../lib/update-holds.js";

const UPDATE_INTERVAL_MS = 30 * 60_000;

/** Default unsaved-text probe used by the service-worker reload guard. */
export function hasUnsentText(): boolean {
  if (typeof document === "undefined") return false;
  const fields = document.querySelectorAll("textarea, input[type='text']");
  for (const element of fields) {
    if ((element as HTMLInputElement).value.trim().length > 0) return true;
  }
  return false;
}

export interface UseServiceWorkerUpdatesOptions {
  /**
   * Shell-specific work that a reload would interrupt, in addition to the
   * root's registered update holds (`registerUpdateHold`).
   */
  isBusy: boolean;
  /** Override the DOM draft probe, primarily for deterministic tests. */
  hasUnsentText?: () => boolean;
  /** Shell-controlled production gate. Default true. */
  enabled?: boolean;
  /** Test hook for observing the one-shot reload without navigating. */
  reload?: () => void;
}

/**
 * Register the worker and reload once an update takeover can do so safely.
 *
 * The reload waits while the shell's `isBusy` is true or any update hold
 * registered on the root is busy (`registerUpdateHold`, #1015): an unsaved
 * draft or unsettled send, a staged track, a live dictation, dictated text
 * under review, or a nonempty text field (the DOM probe). It fires once, on
 * the first change that leaves all of them idle.
 *
 * A reload held back this way is not a failure state and shows nothing: the
 * page keeps running its current version until its work is done. A client
 * the server refuses as incompatible still fails loudly through the existing
 * stale-client checks (D31), which this guard does not change.
 */
export function useServiceWorkerUpdates({
  isBusy,
  hasUnsentText: probeUnsentText = hasUnsentText,
  enabled = true,
  reload,
}: UseServiceWorkerUpdatesOptions): void {
  // Drafts, tracks and voice work live in the root, not on screen, and hold
  // the reload through the root's update holds (#951, #1112, #1015).
  const root = useBrainUiRoot();
  const rootRef = useRef(root);
  const isBusyRef = useRef(isBusy);
  const probeUnsentTextRef = useRef(probeUnsentText);
  const reloadRef = useRef(reload);
  const updateReadyRef = useRef(false);
  const reloadPendingRef = useRef(false);
  const refreshingRef = useRef(false);
  const tryReloadRef = useRef<() => void>(() => {});

  useEffect(() => {
    rootRef.current = root;
    isBusyRef.current = isBusy;
    probeUnsentTextRef.current = probeUnsentText;
    reloadRef.current = reload;
  }, [root, isBusy, probeUnsentText, reload]);

  useEffect(() => {
    if (!enabled || typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }

    const serviceWorker = navigator.serviceWorker;
    let disposed = false;
    const trackedWorkers = new Set<ServiceWorker>();
    const workerStateListeners = new Map<ServiceWorker, () => void>();
    let registrationListener:
      | {
          registration: ServiceWorkerRegistration;
          onUpdateFound: () => void;
        }
      | undefined;

    // The DOM probe is also asked directly: while a replaced root's holds
    // are rebinding, the new root has no probe registered yet, and a hold
    // on the old one ending then must not reload over a field's text.
    const busy = () =>
      isBusyRef.current || probeUnsentTextRef.current() || updateHeld(rootRef.current);
    const doReload = () => {
      if (refreshingRef.current || disposed) return;
      refreshingRef.current = true;
      (reloadRef.current ?? (() => window.location.reload()))();
    };

    // A reload never fires while busy. If takeover happens mid-work, latch it
    // and fire on the transition back to idle instead.
    const reloadWhenIdle = () => {
      if (refreshingRef.current || disposed) return;
      if (busy()) {
        reloadPendingRef.current = true;
        return;
      }
      reloadPendingRef.current = false;
      doReload();
    };
    // The waiting worker asks every tab, then requests a second confirmation
    // from all of them. A local change only starts (or invalidates) a round.
    let waiting: ServiceWorker | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let held = false;
    let suspended = false;
    const checkTabs = (changed = false) => {
      clearTimeout(retry);
      if (disposed || !waiting || waiting.state !== "installed") return;
      held = busy() || suspended;
      waiting.postMessage({ type: "CHECK_UPDATE", changed });
      // There is no client-closed event. While an update is actually waiting,
      // one visible survivor can retry after a silent tab closes.
      if (document.visibilityState === "visible" && !suspended) {
        retry = setTimeout(() => checkTabs(), 5000);
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== "CHECK_UPDATE" || !event.ports[0]) return;
      const port = event.ports[0];
      // Another tab can start a round before our registration resolves.
      // Only vote for a worker we can notify if a hold changes afterwards.
      const tracked = waiting?.state === "installed" && event.source === waiting;
      // A field may have been cleared without an input event. Compare the
      // next change to the actual vote, not an earlier sample of that field.
      if (tracked) held = suspended || busy();
      const idle = tracked && !disposed && !held;
      port.postMessage({
        type: idle ? (event.data.confirm ? "SKIP_WAITING" : "UPDATE_IDLE") : "UPDATE_BUSY",
      });
      port.close();
    };
    const onFreeze = () => {
      suspended = true;
      checkTabs(true);
    };
    const onResume = () => {
      suspended = false;
      checkTabs();
    };
    serviceWorker.addEventListener("message", onMessage);
    document.addEventListener("freeze", onFreeze);
    document.addEventListener("resume", onResume);
    // A force-reloaded tab has no controller, yet the waiting worker asks it
    // too and its takeover claims it. Only with neither is this a first install.
    const replaces = (registration: ServiceWorkerRegistration) =>
      !!serviceWorker.controller || !!registration.active;
    const onInstalled = (worker: ServiceWorker) => {
      if (waiting === worker) return;
      updateReadyRef.current = true;
      waiting = worker;
      checkTabs();
    };
    tryReloadRef.current = () => {
      if (waiting && held !== (busy() || suspended)) checkTabs(true);
      if (reloadPendingRef.current) reloadWhenIdle();
    };

    const hadControllerOnMount = serviceWorker.controller !== null;
    const onControllerChange = () => {
      // A first install never reloads. Only an update over an existing
      // worker (either already controlling at mount or observed installing
      // over an active worker) arms the update-takeover reload (#4477).
      if (!updateReadyRef.current && !hadControllerOnMount) return;
      waiting = null;
      clearTimeout(retry);
      reloadWhenIdle();
    };
    serviceWorker.addEventListener("controllerchange", onControllerChange);

    const trackInstalling = (registration: ServiceWorkerRegistration) => {
      const worker = registration.installing;
      if (!worker || trackedWorkers.has(worker)) return;
      if (worker.state === "installed" && replaces(registration)) {
        onInstalled(worker);
        return;
      }
      trackedWorkers.add(worker);
      const onStateChange = () => {
        if (worker.state === "installed" && replaces(registration)) {
          onInstalled(worker);
        }
      };
      worker.addEventListener("statechange", onStateChange);
      workerStateListeners.set(worker, onStateChange);
    };

    // A resumed installed app may go days without a navigation. Registration
    // itself checks once, and both wake-up signals share the same budget.
    let lastCheck = Date.now();
    const checkForUpdate = async () => {
      const now = Date.now();
      if (disposed || !registrationListener || now - lastCheck < UPDATE_INTERVAL_MS) return;
      lastCheck = now;
      try {
        await registrationListener.registration.update();
      } catch (error) {
        if (lastCheck === now) lastCheck = -Infinity;
        if (!disposed) console.error("[sw] Update failed:", error);
      }
    };
    const onVisibilityChange = () => {
      clearTimeout(retry);
      if (document.visibilityState === "visible") {
        checkTabs();
        void checkForUpdate();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", checkForUpdate);

    serviceWorker
      .register("/service-worker.js")
      .then((registration) => {
        if (disposed) return;
        if (registration.waiting && replaces(registration)) {
          onInstalled(registration.waiting);
        }
        trackInstalling(registration);
        const onUpdateFound = () => trackInstalling(registration);
        registration.addEventListener("updatefound", onUpdateFound);
        registrationListener = { registration, onUpdateFound };
      })
      .catch((error) => {
        if (!disposed) console.error("[sw] Registration failed:", error);
      });

    return () => {
      disposed = true;
      clearTimeout(retry);
      serviceWorker.removeEventListener("message", onMessage);
      document.removeEventListener("freeze", onFreeze);
      document.removeEventListener("resume", onResume);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", checkForUpdate);
      serviceWorker.removeEventListener("controllerchange", onControllerChange);
      if (registrationListener) {
        registrationListener.registration.removeEventListener(
          "updatefound",
          registrationListener.onUpdateFound,
        );
      }
      for (const [worker, listener] of workerStateListeners) {
        worker.removeEventListener("statechange", listener);
      }
      tryReloadRef.current = () => {};
    };
  }, [enabled]);

  // Any hold changing (a draft saved, a send settled, a queue emptied, a
  // dictation stopped, a review accepted) may be the transition back to
  // idle. Bound to the root in use, so a replaced root's changes are the
  // ones heard; the new root may already be idle.
  useEffect(() => {
    const unsubscribe = subscribeUpdateHolds(root, () => tryReloadRef.current());
    // DOM drafts are component-local rather than store-backed. An input
    // event supplies their transition-to-idle signal.
    const releaseProbe =
      typeof document === "undefined"
        ? () => {}
        : registerUpdateHold(root, {
            busy: () => probeUnsentTextRef.current(),
            subscribe: (onChange) => {
              document.addEventListener("input", onChange);
              return () => document.removeEventListener("input", onChange);
            },
          });
    tryReloadRef.current();
    // Stop listening first: releasing the probe notifies, and a replaced
    // root must not be judged before its own probe is registered.
    return () => {
      unsubscribe();
      releaseProbe();
    };
  }, [root]);

  // Store-driven state changes rerender the caller. This is the normal idle
  // transition for the shell's own `isBusy`.
  useEffect(() => {
    tryReloadRef.current();
  }, [isBusy, probeUnsentText]);
}
