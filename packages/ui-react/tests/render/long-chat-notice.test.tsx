// The long-chat notice beside the composer (#5695), rendered against a real
// root: when it shows, which variant, what dismissal holds across a reload,
// and its merge with the saved-state warning (#1679).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type { ContextSizeObservation } from "@schlessera/brain-ui-sdk/protocol";

import { StateRoomNotice } from "../../src/components/chat/state-room-notice.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const roots: BrainUiRoot[] = [];
/**
 * The notice reads the server's status and draws again once that is answered
 * (#3139). These tests end before that, and React would draw without a DOM.
 */
const unanswered = () => new Promise<Response>(() => {});
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});

const SESSION = "odysseus-ithaca";
const MINUTE = 60_000;

/** A browser storage that outlives one root, as localStorage outlives a reload. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

function mount(
  observation: ContextSizeObservation | undefined,
  storage: Storage | null = null,
): { root: BrainUiRoot; notice: () => HTMLElement | null } {
  const root = createBrainUiRoot({
    storage,
    storagePrefix: "long-chat-test",
    request: unanswered,
  });
  roots.push(root);
  root.stores.chat.setState({ activeSessionId: SESSION });
  if (observation) root.stores.chat.getState().setContextSize(SESSION, observation);
  const view = render(
    <BrainUiProvider root={root}>
      <StateRoomNotice onDismissFocus={() => {}} />
    </BrainUiProvider>,
  );
  return {
    root,
    notice: () => view.container.querySelector<HTMLElement>("[data-long-chat-notice]"),
  };
}

const fresh = (promptTokens: number, extra: Partial<ContextSizeObservation> = {}) => ({
  promptTokens,
  baselineTokens: 82_000,
  observedAt: Date.now(),
  ...extra,
});

test("with an 82K baseline, a session at 181,999 tokens shows no notice and one at 182,000 does", () => {
  expect(mount(fresh(181_999)).notice()).toBeNull();
  cleanup();
  const shown = mount(fresh(182_000)).notice();
  expect(shown?.dataset.longChatNotice).toBe("size");
  expect(shown?.textContent).toContain(
    "This chat re-reads about 180K tokens with every message. A new conversation starts from about 80K.",
  );
});

test("an unknown observation and a fresh chat at its own baseline show nothing, idle or not", () => {
  expect(mount(undefined).notice()).toBeNull();
  cleanup();
  expect(mount(fresh(82_000, { observedAt: Date.now() - 24 * 60 * MINUTE })).notice()).toBeNull();
});

test("past its cache lifetime a session at the step shows the idle notice on open, before any send", () => {
  const idle = mount(fresh(720_000, { observedAt: Date.now() - 10 * MINUTE })).notice();
  expect(idle?.dataset.longChatNotice).toBe("idle");
  expect(idle?.textContent).toContain(
    "The provider's cache for this chat has expired, so the next message re-reads about 720K tokens from scratch.",
  );
  cleanup();
  const hour = mount(
    fresh(720_000, { observedAt: Date.now() - 30 * MINUTE, cacheLifetimeMs: 60 * MINUTE }),
  ).notice();
  expect(hour?.dataset.longChatNotice, "a 1h cache has not expired after 30 minutes").toBe("size");
});

test("a dismissal survives a reload until the next step, and re-arms at + 200K and + 400K", () => {
  const storage = memoryStorage();
  const first = mount(fresh(182_000), storage);
  fireEvent.click(within(first.notice()!).getByRole("button", { name: "Not now" }));
  expect(first.notice()).toBeNull();
  cleanup();

  // A reload: a new root reading the same storage.
  expect(mount(fresh(281_999), storage).notice()).toBeNull();
  cleanup();
  const second = mount(fresh(282_000), storage);
  expect(second.notice()?.dataset.longChatNotice).toBe("size");
  fireEvent.click(within(second.notice()!).getByRole("button", { name: "Not now" }));
  cleanup();
  expect(mount(fresh(481_999), storage).notice()).toBeNull();
  cleanup();
  expect(mount(fresh(482_000), storage).notice()?.dataset.longChatNotice).toBe("size");
});

test("dismissing either variant holds both until the next step", () => {
  const storage = memoryStorage();
  const idle = mount(fresh(182_000, { observedAt: Date.now() - 10 * MINUTE }), storage);
  fireEvent.click(within(idle.notice()!).getByRole("button", { name: "Not now" }));
  expect(idle.notice()).toBeNull();
  cleanup();
  expect(mount(fresh(182_000), storage).notice()).toBeNull();
  cleanup();

  const size = mount(fresh(282_000), storage);
  expect(size.notice()?.dataset.longChatNotice).toBe("size");
  fireEvent.click(within(size.notice()!).getByRole("button", { name: "Not now" }));
  cleanup();
  expect(
    mount(fresh(282_000, { observedAt: Date.now() - 10 * MINUTE }), storage).notice(),
    "a size dismissal holds the idle notice at the same step",
  ).toBeNull();
});

test("the idle check reads the host's age of the observation, not the device's clock", () => {
  // The host's clock is ten minutes behind this device's: by observedAt alone
  // the cache would look expired, but the host measured it just now.
  const behind = mount(fresh(720_000, { observedAt: Date.now() - 10 * MINUTE, ageMs: 0 }));
  expect(behind.notice()?.dataset.longChatNotice).toBe("size");
  cleanup();
  // Ahead: by observedAt the cache would look warm, but it was measured ten minutes ago.
  const ahead = mount(fresh(720_000, { observedAt: Date.now() + 60 * MINUTE, ageMs: 10 * MINUTE }));
  expect(ahead.notice()?.dataset.longChatNotice).toBe("idle");
});

test("a result that arrives between minute ticks reads as just now, not as a recorded date", async () => {
  const { root, notice } = mount(fresh(720_000, { observedAt: Date.now() - 30_000, ageMs: 0 }));
  expect(notice()?.textContent).toContain("As of the last turn · less than a minute ago");
  // The notice is mounted, so its minute clock is now older than the next result.
  await new Promise((done) => setTimeout(done, 20));
  act(() =>
    root.stores.chat
      .getState()
      .setContextSize(SESSION, { ...fresh(740_000), observedAt: Date.now(), ageMs: 0 }),
  );
  expect(notice()?.textContent).toContain("re-reads about 740K tokens");
  expect(notice()?.textContent).toContain("As of the last turn · less than a minute ago");
  expect(notice()?.textContent).not.toContain("recorded");
});

test("a notice is announced once per session, step and variant, not again on return or replay", () => {
  const OTHER = "ithaca-letters";
  const { root } = mount(fresh(720_000));
  const live = () => document.querySelector("[data-long-chat-announcement]")?.textContent ?? "";
  expect(live()).toContain("re-reads about 720K tokens");
  act(() => {
    root.stores.chat.getState().setContextSize(OTHER, fresh(400_000));
    root.stores.chat.setState({ activeSessionId: OTHER });
  });
  expect(live()).toContain("re-reads about 400K tokens");
  act(() => root.stores.chat.setState({ activeSessionId: SESSION }));
  expect(live(), "returning to an announced session is silent").toBe("");
  act(() => root.stores.chat.getState().setContextSize(SESSION, fresh(730_000)));
  expect(live(), "a replay at the same step and variant is silent").toBe("");
});

test("while a turn runs past the cache lifetime, the notice stays the size variant", () => {
  const { root, notice } = mount(fresh(720_000, { observedAt: Date.now() - 10 * MINUTE }));
  expect(notice()?.dataset.longChatNotice).toBe("idle");
  act(() => root.stores.chat.getState().setRunState(SESSION, "streaming"));
  expect(notice()?.dataset.longChatNotice).toBe("size");
  act(() => root.stores.chat.getState().setRunState(SESSION, "idle"));
  expect(notice()?.dataset.longChatNotice).toBe("idle");
});

test("with the saved-state warning also due, one notice shows: the long-chat one, mentioning saved state", () => {
  const root = createBrainUiRoot({
    storage: null,
    request: unanswered,
  });
  roots.push(root);
  root.stores.chat.setState({ activeSessionId: SESSION });
  const chat = root.stores.chat.getState();
  chat.setStateRoom(SESSION, {
    usedBytes: 13_107_200,
    allowanceBytes: 16_777_216,
    observedAt: Date.now(),
  });
  const view = render(
    <BrainUiProvider root={root}>
      <StateRoomNotice onDismissFocus={() => {}} />
    </BrainUiProvider>,
  );
  expect(view.container.querySelector("[data-long-chat-notice]")).toBeNull();
  expect(view.container.textContent).toContain("nearing its saved-state limit");

  act(() => chat.setContextSize(SESSION, fresh(720_000)));
  expect(view.container.querySelectorAll("[data-state-room-notice]")).toHaveLength(1);
  const notice = view.container.querySelector<HTMLElement>("[data-long-chat-notice]")!;
  expect(notice.textContent).toContain("re-reads about 720K tokens with every message");
  expect(notice.textContent).toContain(
    "This conversation is nearing its saved-state limit: 12.5 MiB of 16 MiB (78%).",
  );

  // One dismissal answers both.
  fireEvent.click(within(notice).getByRole("button", { name: "Not now" }));
  expect(view.container.querySelector("[data-state-room-notice]")).toBeNull();
});
