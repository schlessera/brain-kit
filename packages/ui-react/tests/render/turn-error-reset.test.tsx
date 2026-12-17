// Render test for the rate-limit Retry label (#5712): a reset more than an
// hour away names when it resets instead of counting down in seconds. Queries
// come from `render()`, never `screen` — see tests/render/dom.ts for why.
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";

import { TurnError } from "../../src/components/chat/turn-error.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import type { ChatMessage } from "../../src/stores/chat-state.js";

const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  setSystemTime();
});
// A repeated run of this file (`--rerun-each`) reuses the loaded modules, so it registers again.
beforeAll(registerDom);
afterAll(unregisterDom);

// Built from local components, so the expected text does not depend on the
// machine's time zone: Sunday 12 July 2026, 09:00 local.
const NOW = new Date(2026, 6, 12, 9, 0).getTime();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function retryLabel(resetsAt: number): { text: string; disabled: string | null } {
  setSystemTime(new Date(NOW));
  const root = createBrainUiRoot({ storage: null, storagePrefix: "turn-error-reset" });
  roots.push(root);
  root.stores.chat.getState().setActiveSession("odysseus-ithaca");
  const message: ChatMessage = {
    id: "failed-ithaca",
    role: "assistant",
    content: "",
    toolCalls: [],
    parts: [],
    isStreaming: false,
    timestamp: NOW,
    retryOfTurnId: "turn-ithaca",
    failure: { errorClass: "rate_limit", status: 429, message: "Weekly limit", resetsAt },
  };
  const view = render(
    <BrainUiProvider root={root}>
      <TurnError message={message} latest />
    </BrainUiProvider>,
  );
  const retry = [...view.container.querySelectorAll('[role="button"], button')].find((el) =>
    el.textContent?.startsWith("Retry"),
  )!;
  return { text: retry.textContent!.trim(), disabled: retry.getAttribute("aria-disabled") };
}

const weekday = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short" });
const dayMonth = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });

test("a reset three days away names its weekday and time, with no seconds figure", () => {
  const resetsAt = NOW + 3 * DAY;
  const { text, disabled } = retryLabel(resetsAt);
  expect(text).toBe(`Retry · resets ${weekday(resetsAt)} 09:00`);
  expect(text).not.toMatch(/\d+s\b/);
  expect(disabled, "Retry stays disabled until the reset").toBe("true");
});

test("a reset eight days away also names the date", () => {
  const resetsAt = NOW + 8 * DAY + 30 * MINUTE;
  const { text, disabled } = retryLabel(resetsAt);
  expect(text).toBe(`Retry · resets ${dayMonth(resetsAt)} 09:30`);
  expect(text).not.toContain(weekday(resetsAt));
  expect(disabled).toBe("true");
});

test("a reset six days away keeps the weekday form", () => {
  const resetsAt = NOW + 6 * DAY;
  expect(retryLabel(resetsAt).text).toBe(`Retry · resets ${weekday(resetsAt)} 09:00`);
});

test("a reset thirty minutes away keeps the seconds countdown", () => {
  const { text, disabled } = retryLabel(NOW + 30 * MINUTE);
  expect(text).toBe("Retry · in 1800s");
  expect(disabled).toBe("true");
});

test("a reset exactly one hour away still counts down", () => {
  expect(retryLabel(NOW + 60 * MINUTE).text).toBe("Retry · in 3600s");
});

test("a reset just over one hour away names its time", () => {
  const resetsAt = NOW + 61 * MINUTE;
  expect(retryLabel(resetsAt).text).toBe(`Retry · resets ${weekday(resetsAt)} 10:01`);
});
