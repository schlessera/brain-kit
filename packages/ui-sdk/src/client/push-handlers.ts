/**
 * The service-worker half of web push, packaged like the share-target
 * handler: the SDK ships the logic, the deployment shell wires it in one
 * line (`registerPushHandlers(self)` in its service worker).
 *
 * Three listeners:
 *
 * - `push` shows the (already-minimized) notification. The server coalesces
 *   repeats per run via `tag`, so a flapping job re-notifies in place
 *   instead of stacking.
 * - `notificationclick` prefers a focused, then visible, then any controlled
 *   window. It opens the deep link separately if navigation is unavailable
 *   or fails. An expired session lands on the login
 *   screen with the hash preserved — the app restores the target after
 *   authentication, because the hash never leaves the client.
 * - `pushsubscriptionchange` reports the browser-renewed subscription, or
 *   subscribes with the previous key. Without either, the next app open
 *   repairs the binding. The event can fire
 *   while offline; the re-subscribe POST simply fails and the next app
 *   open's subscription check heals it (the client compares its live
 *   subscription against the server's list). The renewal reports the
 *   worker's IANA zone, so a renewed endpoint keeps client-local timing for
 *   Action notices instead of waiting for the next app open.
 */

export interface PushHandlerOptions {
  /** Where the re-subscribe POST goes. Default: "/api/push/subscribe". */
  subscribeUrl?: string;
  /** Fallback deep link when the payload carries none. */
  defaultUrl?: string;
  icon?: string | null;
  badge?: string | null;
}

interface PushPayload {
  title?: string;
  body?: string;
  tag?: string;
  url?: string;
}

/** Structural slice of ServiceWorkerGlobalScope — keeps this module compilable
 *  outside a webworker lib context, like the share-target module. */
export interface PushCapableScope {
  addEventListener(type: string, listener: (event: any) => void): void;
  registration: {
    showNotification(title: string, options?: Record<string, unknown>): Promise<void>;
    pushManager: {
      subscribe(options: {
        userVisibleOnly: boolean;
        applicationServerKey: Uint8Array | string;
      }): Promise<unknown>;
    };
  };
  clients: {
    matchAll(options?: { type?: string; includeUncontrolled?: boolean }): Promise<
      Array<{
        url: string;
        id?: string;
        focused?: boolean;
        visibilityState?: string;
        focus(): Promise<unknown>;
        navigate?(url: string): Promise<unknown>;
      }>
    >;
    openWindow(url: string): Promise<unknown>;
  };
}

/** The runtime's IANA zone, or nothing: the server validates it again. */
function reportedTimeZone(): { timeZone?: string } {
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return timeZone ? { timeZone } : {};
  } catch {
    return {};
  }
}

/** Show the host's notification icon and monochrome badge. The defaults are
 * /icon-192.png and /badge-96.png. Pass null for either to omit it. */
export function registerPushHandlers(
  scope: PushCapableScope,
  options: PushHandlerOptions = {},
): void {
  const { icon = "/icon-192.png", badge = "/badge-96.png" } = options;
  const subscribeUrl = options.subscribeUrl ?? "/api/push/subscribe";
  const defaultUrl = options.defaultUrl ?? "/#/activity";

  scope.addEventListener("push", (event: any) => {
    let payload: PushPayload = {};
    try {
      payload = event.data?.json() ?? {};
    } catch {
      // A payload we cannot parse still deserves a visible notification —
      // silence is the one unacceptable outcome for the accelerator tier.
    }
    event.waitUntil(
      scope.registration.showNotification(payload.title ?? "Brain activity", {
        ...(icon === null ? {} : { icon }),
        ...(badge === null ? {} : { badge }),
        body: payload.body ?? "",
        tag: payload.tag ?? "brain-activity",
        data: { url: payload.url ?? defaultUrl },
      }),
    );
  });

  scope.addEventListener("notificationclick", (event: any) => {
    event.notification?.close?.();
    const url: string = event.notification?.data?.url ?? defaultUrl;
    event.waitUntil(
      (async () => {
        try {
          const windows = await scope.clients.matchAll({ type: "window" });
          const existing =
            windows.find((client) => client.focused) ??
            windows.find((client) => client.visibilityState === "visible") ??
            windows[0];
          if (existing) {
            await existing.focus();
            if (existing.navigate && (await existing.navigate(url)) !== null) return;
          }
        } catch {
          // A window can disappear or lose control after enumeration.
        }
        try {
          await scope.clients.openWindow(url);
        } catch {
          // The browser can refuse to open a window. No further target remains.
        }
      })(),
    );
  });

  scope.addEventListener("pushsubscriptionchange", (event: any) => {
    const applicationServerKey = event.oldSubscription?.options?.applicationServerKey;
    const renewed = event.newSubscription;
    if (!renewed && !applicationServerKey) return;
    event.waitUntil(
      (async () => {
        try {
          const subscription =
            renewed ??
            (await scope.registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey,
            }));
          await fetch(subscribeUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ subscription, ...reportedTimeZone() }),
          });
        } catch {
          // Offline or logged out — the next app open's subscription check
          // re-subscribes with a fresh key.
        }
      })(),
    );
  });
}
