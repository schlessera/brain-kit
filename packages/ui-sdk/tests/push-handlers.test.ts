import { expect, test } from "bun:test";
import { registerPushHandlers, type PushCapableScope } from "../src/client/push-handlers.js";

const url = "/#/activity";
function worker(clients: PushCapableScope["clients"]) {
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
  registerPushHandlers(scope);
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
