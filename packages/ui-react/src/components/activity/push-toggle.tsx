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
  const observed = useRef<NotificationPermission | null>(null);
  const checking = useRef<AbortController | null>(null);
  const acting = useRef<{ controller: AbortController; prompting: boolean } | null>(null);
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
    acting.current = null;
    if (
      !("Notification" in window) ||
      !("serviceWorker" in navigator) ||
      !("PushManager" in window)
    ) {
      return;
    }
    const refresh = async (permission = Notification.permission) => {
      observed.current = permission;
      checking.current?.abort();
      const check = new AbortController();
      checking.current = check;
      if (permission !== "granted") {
        // A pending browser subscription may still resolve after revocation.
        // Its result must not rebind the revoked endpoint or change the switch.
        if (permission === "default" && acting.current?.prompting) return;
        if (acting.current) {
          acting.current.controller.abort();
          acting.current = null;
          setBusy(false);
        }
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
    const permissionOf = (result: PermissionStatus) =>
      result.state === "prompt" ? "default" : result.state;
    const changed = () => {
      if (status) void refresh(permissionOf(status));
    };
    document.addEventListener("visibilitychange", visible);
    void refresh();
    void navigator.permissions
      ?.query({ name: "notifications" })
      .then((result) => {
        if (controller.signal.aborted) return;
        status = result;
        status.addEventListener("change", changed);
        // A change before the subscription has no event left to deliver.
        const current = permissionOf(status);
        if (current !== observed.current) void refresh(current);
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

  function beginAction(prompting: boolean) {
    const owner = lifetime.current.signal;
    checking.current?.abort();
    const action = { controller: new AbortController(), prompting };
    acting.current = action;
    setBusy(true);
    return {
      signal: AbortSignal.any([owner, action.controller.signal]),
      action,
      finish() {
        if (!owner.aborted && acting.current === action) {
          acting.current = null;
          setBusy(false);
        }
      },
    };
  }

  async function enable() {
    const { signal, action, finish } = beginAction(true);
    try {
      const permission = await Notification.requestPermission();
      action.prompting = false;
      if (signal.aborted) return;
      // A slow initial query must compare against the prompt's answer too:
      // permission can be reset to its starting value before it resolves.
      observed.current = permission;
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
      finish();
    }
  }

  async function disable() {
    const { signal, finish } = beginAction(false);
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
      finish();
    }
  }

  const on = state === "subscribed";
  return <PushSwitch state={state} busy={busy} onToggle={() => void (on ? disable() : enable())} />;
}
