import { useEffect, useRef, useState } from "react";

import { useBrainUiRoot } from "../../root-context.js";
import {
  currentTimeZone,
  existingSubscription,
  reassertPushSubscription,
  subscriptionMatchesKey,
} from "../../lib/push-registration.js";
import { PushSwitch, type PushState } from "./push-switch.js";

/**
 * The push enable/disable CONTAINER, living on the Activity surface (where
 * the alerts it governs land). It owns the browser permission, the service
 * worker subscription, the server binding, and the lifetime guards that keep
 * a late response from a superseded root or an unmounted panel from acting;
 * `PushSwitch` owns what it looks like (S6). Nothing here renders markup.
 */

export function PushToggle() {
  const root = useBrainUiRoot();
  const api = root.api;
  const lifetime = useRef(new AbortController());
  const checking = useRef<AbortController | null>(null);
  const acting = useRef(false);
  const [state, setState] = useState<PushState>("unsupported");
  const [busy, setBusy] = useState(false);
  const [prevKey, setPrevKey] = useState({ root, api });
  if (prevKey.root !== root || prevKey.api !== api) {
    setPrevKey({ root, api });
    setState("unsupported");
    setBusy(false);
  }

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    acting.current = false;
    if (
      !("Notification" in window) ||
      !("serviceWorker" in navigator) ||
      !("PushManager" in window)
    ) {
      setState("unsupported");
      return;
    }
    const refresh = async (permission = Notification.permission) => {
      checking.current?.abort();
      const check = new AbortController();
      checking.current = check;
      if (permission !== "granted") {
        setState(permission === "denied" ? "blocked" : "not-asked");
        return;
      }
      // Permission prompts also fire change. The explicit action owns its
      // subscription until it finishes, including a key rotation.
      if (acting.current) return;
      let subscription: PushSubscription | null = null;
      try {
        subscription = await existingSubscription(check.signal);
        const binding = await reassertPushSubscription(api, subscription, check.signal);
        if (!check.signal.aborted) setState(binding === "bound" ? "subscribed" : "unsubscribed");
      } catch {
        // A server failure leaves the browser's answer intact.
        if (!check.signal.aborted) setState(subscription ? "subscribed" : "unsubscribed");
      }
    };
    const visible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    let status: PermissionStatus | undefined;
    const changed = () => {
      if (status) void refresh(status.state === "prompt" ? "default" : status.state);
    };
    document.addEventListener("visibilitychange", visible);
    void refresh();
    void navigator.permissions
      ?.query({ name: "notifications" })
      .then((result) => {
        if (controller.signal.aborted) return;
        status = result;
        status.addEventListener("change", changed);
      })
      .catch(() => {
        /* The visibility check also works without the Permissions API. */
      });
    return () => {
      controller.abort();
      checking.current?.abort();
      document.removeEventListener("visibilitychange", visible);
      status?.removeEventListener("change", changed);
    };
  }, [root, api]);

  async function enable() {
    const signal = lifetime.current.signal;
    checking.current?.abort();
    acting.current = true;
    setBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (signal.aborted) return;
      if (permission === "denied") {
        setState("blocked");
        return;
      }
      if (permission !== "granted") {
        setState("not-asked");
        return;
      }
      const { publicKey } = await api.pushPublicKey();
      if (signal.aborted) return;
      const registration = await navigator.serviceWorker.ready;
      if (signal.aborted) return;
      const existing = await registration.pushManager.getSubscription();
      if (signal.aborted) return;
      // Key rotation (or switching servers) is an explicit user action.
      if (existing && !subscriptionMatchesKey(existing, publicKey)) {
        await existing.unsubscribe();
        if (signal.aborted) return;
      }
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      });
      if (signal.aborted) return;
      await api.pushSubscribe(
        subscription.toJSON(),
        navigator.userAgent.slice(0, 100),
        currentTimeZone() ?? "",
      );
      if (!signal.aborted) setState("subscribed");
    } catch {
      if (!signal.aborted) setState("unsubscribed");
    } finally {
      if (!signal.aborted) {
        acting.current = false;
        setBusy(false);
      }
    }
  }

  async function disable() {
    const signal = lifetime.current.signal;
    checking.current?.abort();
    acting.current = true;
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.ready;
      if (signal.aborted) return;
      const subscription = await registration.pushManager.getSubscription();
      if (signal.aborted) return;
      if (subscription) {
        await api.pushUnsubscribe(subscription.endpoint).catch(() => {});
        if (signal.aborted) return;
        await subscription.unsubscribe();
      }
      if (!signal.aborted) setState("unsubscribed");
    } catch {
      // Preserve the current state when the browser rejects an unsubscribe.
    } finally {
      if (!signal.aborted) {
        acting.current = false;
        setBusy(false);
      }
    }
  }

  const on = state === "subscribed";
  return <PushSwitch state={state} busy={busy} onToggle={() => void (on ? disable() : enable())} />;
}
