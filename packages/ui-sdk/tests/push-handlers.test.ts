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

type WindowStub = {
  url: string;
  focus(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
};

/** Chromium's rule for one tap: focus() and openWindow() each need the single
 * window interaction it grants, and whichever runs first spends it, even if it
 * then fails. navigate() needs none. */
function chromium(calls: string[]) {
  let allowed = true;
  const interact = (call: string) => {
    if (!allowed) {
      calls.push("refused " + call);
      throw new DOMException("Not allowed to " + call, "InvalidAccessError");
    }
    allowed = false;
    calls.push(call);
  };
  return {
    client: (name: string) => ({
      url: "/",
      focus: async () => interact("focus " + name),
      navigate: async (target: string): Promise<unknown> => void calls.push(name + " " + target),
    }),
    async tap(windows: WindowStub[], target = url) {
      // A controlled-only query excludes the first, uncontrolled result.
      const uncontrolled = this.client("uncontrolled");
      const { dispatch } = worker({
        matchAll: async (options) =>
          options?.includeUncontrolled ? [uncontrolled, ...windows] : windows,
        openWindow: async (target) => interact("open " + target),
      });
      const result = dispatch("notificationclick", { notification: { data: { url: target } } });
      expect(result).toBeDefined();
      await result;
    },
  };
}

test("a click navigates the first controlled legacy window without optional metadata", async () => {
  const calls: string[] = [];
  const tapped = chromium(calls);
  await tapped.tap([tapped.client("first"), tapped.client("second")]);
  expect(calls).toEqual(["first " + url, "focus first"]);
  calls.length = 0;
  await chromium(calls).tap([]);
  expect(calls).toEqual(["open " + url]);
});

test("focused controlled windows rank ahead of visible, then hidden", async () => {
  const calls: string[] = [];
  for (const windows of [3, 2]) {
    const tapped = chromium(calls);
    const hidden = { ...tapped.client("hidden"), visibilityState: "hidden" };
    const visible = { ...tapped.client("visible"), visibilityState: "visible" };
    const focused = { ...tapped.client("focused"), focused: true };
    await tapped.tap([hidden, visible, focused].slice(0, windows));
  }
  expect(calls).toEqual(["focused " + url, "focus focused", "visible " + url, "focus visible"]);
});

for (const mode of ["missing", "null", "reject", "throw"] as const)
  test(
    "a " + mode + " navigate still has the tap's one interaction to open the deep link",
    async () => {
      const calls: string[] = [];
      const tapped = chromium(calls);
      const existing: WindowStub = tapped.client("app");
      if (mode === "missing") delete existing.navigate;
      else if (mode === "throw")
        existing.navigate = () => {
          throw new TypeError("window closed");
        };
      else
        existing.navigate = async () => {
          if (mode === "reject") throw new TypeError("window closed");
          return null;
        };
      await tapped.tap([existing], "/#/voyage");
      expect(calls).toEqual(["open /#/voyage"]);
    },
  );

test("a navigation that replaces the window's document focuses the window it returns", async () => {
  const calls: string[] = [];
  const tapped = chromium(calls);
  await tapped.tap([
    { ...tapped.client("old"), navigate: async () => tapped.client("replacement") },
  ]);
  expect(calls).toEqual(["focus replacement"]);
});

test("a refused focus neither rejects nor hides the deep link where a window may still open", async () => {
  const calls: string[] = [];
  const tapped = chromium(calls);
  await tapped.tap([
    { ...tapped.client("app"), focus: async () => Promise.reject(new TypeError("window closed")) },
  ]);
  expect(calls).toEqual(["app " + url, "open " + url]);
});

for (const outcome of ["finishes", "fails"] as const)
  test(`a slow navigation that ${outcome} does not spend the tap's ten seconds unfocused`, async () => {
    const calls: string[] = [];
    const tapped = chromium(calls);
    const navigation = Promise.withResolvers<unknown>();
    let waited = 0;
    let elapse = () => {};
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => {
      waited = ms;
      elapse = run;
      return 0;
    }) as typeof setTimeout);
    try {
      const done = tapped.tap([{ ...tapped.client("app"), navigate: () => navigation.promise }]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toEqual([]);
      expect(waited).toBeGreaterThan(0);
      expect(waited, "Chromium withdraws the permission after ten seconds").toBeLessThan(10_000);
      elapse();
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toEqual(["focus app"]);
      if (outcome === "finishes") navigation.resolve(undefined);
      else navigation.reject(new TypeError("window closed"));
      await done;
      expect(calls).toEqual(["focus app", ...(outcome === "fails" ? ["refused open " + url] : [])]);
    } finally {
      timer.mockRestore();
    }
  });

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
