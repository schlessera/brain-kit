import { expect, spyOn, test } from "bun:test";
import {
  registerPushHandlers,
  type PushHandlerOptions,
  type PushCapableScope,
} from "../src/client/push-handlers.js";

const url = "/#/activity";
function worker(clients: PushCapableScope["clients"], options?: PushHandlerOptions) {
  const handlers = new Map<string, (event: unknown) => void>();
  const registration: PushCapableScope["registration"] = {
    showNotification: async () => {},
    pushManager: { subscribe: async () => {} },
  };
  const scope = {
    registration,
    clients,
    addEventListener(name: string, handler: (event: unknown) => void) {
      handlers.set(name, handler);
    },
  };
  registerPushHandlers(scope, options);
  return {
    registration,
    dispatch(name: string, event: object) {
      let work: Promise<unknown> | undefined;
      handlers.get(name)!({
        ...event,
        waitUntil(p: Promise<unknown>) {
          work = p;
        },
      });
      return work;
    },
  };
}

type WindowStub = { url: string; focus(): Promise<void>; navigate?(url: string): Promise<unknown> };
async function tap(windows: WindowStub[], calls: string[]) {
  // A controlled-only query excludes the first, uncontrolled result.
  const uncontrolled = client("uncontrolled", calls);
  const { dispatch } = worker({
    matchAll: async (options) =>
      options?.includeUncontrolled ? [uncontrolled, ...windows] : windows,
    openWindow: async (target) => {
      calls.push("open " + target);
    },
  });
  const result = dispatch("notificationclick", { notification: { data: { url } } });
  expect(result).toBeDefined();
  await result;
}

function client(name: string, calls: string[]) {
  return {
    url: "/",
    focus: async () => {
      calls.push("focus " + name);
    },
    navigate: async (target: string) => {
      calls.push(name + " " + target);
    },
  };
}

test("a click navigates the first controlled legacy window without optional metadata", async () => {
  const calls: string[] = [];
  await tap([client("first", calls), client("second", calls)], calls);
  expect(calls).toEqual(["focus first", "first " + url]);
  calls.length = 0;
  await tap([], calls);
  expect(calls).toEqual(["open " + url]);
});

test("focused controlled windows rank ahead of visible, then hidden", async () => {
  const calls: string[] = [];
  const hidden = { ...client("hidden", calls), visibilityState: "hidden" };
  const visible = { ...client("visible", calls), visibilityState: "visible" };
  const focused = { ...client("focused", calls), focused: true };
  await tap([hidden, visible, focused], calls);
  await tap([hidden, visible], calls);
  expect(calls).toEqual(["focus focused", "focused " + url, "focus visible", "visible " + url]);
});

for (const mode of ["missing", "null", "reject"] as const) {
  test("a " + mode + " navigate falls back to opening the deep link", async () => {
    const calls: string[] = [];
    const existing: WindowStub = client("app", calls);
    if (mode === "missing") delete existing.navigate;
    else
      existing.navigate = async () => {
        if (mode === "reject") throw new TypeError("window closed");
        return null;
      };
    const { dispatch } = worker({
      matchAll: async () => [existing],
      openWindow: async (target) => {
        calls.push("open " + target);
      },
    });
    await dispatch("notificationclick", { notification: { data: { url: "/#/voyage" } } });
    expect(calls).toEqual(["focus app", "open /#/voyage"]);
  });
}

test("renewal prefers the browser endpoint, falls back to the old key and tolerates offline errors", async () => {
  const { registration, dispatch } = worker({
    matchAll: async () => [],
    openWindow: async () => {},
  });
  const newSubscription = { endpoint: "https://push.example/ithaca" };
  const oldSubscription = { options: { applicationServerKey: "ithaca" } };
  const replacement = { endpoint: "https://push.example/pylos" };
  const subscribe = spyOn(registration.pushManager, "subscribe").mockResolvedValue(replacement);
  const post = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const renew = (data: object) => dispatch("pushsubscriptionchange", data);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    expect(renew({})).toBeUndefined();
    expect(renew({ oldSubscription: null, newSubscription: null })).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
    await renew({ newSubscription });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]![0]).toBe("/api/push/subscribe");
    expect(post.mock.calls[0]![1]?.method).toBe("POST");
    expect(JSON.parse(String(post.mock.calls[0]![1]?.body))).toEqual({
      subscription: newSubscription,
      timeZone,
    });
    await renew({ oldSubscription, newSubscription });
    expect(subscribe).not.toHaveBeenCalled();
    await renew({ oldSubscription });
    expect(subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: "ithaca",
    });
    expect(JSON.parse(String(post.mock.calls[2]![1]?.body))).toEqual({
      subscription: replacement,
      timeZone,
    });
    post.mockRejectedValueOnce(new Error("offline"));
    await renew({ newSubscription });
    subscribe.mockRejectedValueOnce(new Error("permission revoked"));
    await renew({ oldSubscription });
    expect(post).toHaveBeenCalledTimes(4);
  } finally {
    post.mockRestore();
    subscribe.mockRestore();
  }
});

test("push shows the packaged icon and badge, a host override or neither", async () => {
  for (const [options, images] of [
    [{}, { icon: "/icon-192.png", badge: "/badge-96.png" }],
    [
      { icon: "/ship.png", badge: "/sail.png" },
      { icon: "/ship.png", badge: "/sail.png" },
    ],
    [{ icon: null, badge: null }, {}],
  ] as const) {
    const { registration, dispatch } = worker(
      { matchAll: async () => [], openWindow: async () => {} },
      options,
    );
    const show = spyOn(registration, "showNotification");
    await dispatch("push", {
      data: { json: () => ({ title: "Ithaca", body: "Return", tag: "voyage", url }) },
    });
    expect(show.mock.calls).toStrictEqual([
      ["Ithaca", { body: "Return", tag: "voyage", data: { url }, ...images }],
    ]);
  }
});
