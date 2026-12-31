/// <reference types="@vitest/browser-playwright" />
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import "../../src/styles.css";
import { StatusIndicator } from "../../src/chrome/StatusIndicator.js";
import { TranscriptQualifiers } from "../../src/conversation/TranscriptQualifiers.js";
import { holdHintClock, type HintClock } from "../hint-clock.js";

// The hint delay both consumers of `useHintTrigger` promise, on a clock the
// test holds, with Chromium's own pointer, focus and dialog (#6857). The same
// delay in real time is measured in `status-indicator.visual.tsx` and
// `transcript-qualifiers.visual.tsx`.

const indicator = (saving = true) => (
  <StatusIndicator
    label="Raft list"
    title="Raft list status"
    summary="Saving Odysseus's raft list to the brain."
    operations={
      saving ? [{ id: "raft-list", state: "queued", stateLabel: "Raft list queued" }] : []
    }
  />
);
const transcript = (
  <TranscriptQualifiers
    kind="recognized"
    source="Ithaca dictation"
    evidenceLabel="Technical evidence"
  >
    <p>Recognized fragment</p>
  </TranscriptQualifiers>
);
const consumers = [
  { name: "StatusIndicator", node: indicator() },
  { name: "TranscriptQualifiers", node: transcript },
];

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let clock: HintClock;
afterEach(() => {
  clock.release();
  if (root) flushSync(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

const draw = (node: ReactNode) =>
  flushSync(() =>
    root!.render(
      <>
        {node}
        <button type="button" data-outside="">
          Ithaca
        </button>
      </>,
    ),
  );
async function mount(node: ReactNode) {
  await page.viewport(320, 720);
  host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;padding:200px 16px 16px;box-sizing:border-box";
  document.body.append(host);
  root = createRoot(host);
  draw(node);
  await userEvent.hover(outside());
  clock = holdHintClock();
}
const trigger = () => host!.querySelector<HTMLButtonElement>("button[aria-haspopup=dialog]")!;
const outside = () => host!.querySelector<HTMLButtonElement>("[data-outside]")!;
const hint = () => document.querySelector("[role=tooltip]")?.textContent ?? null;
const dialog = () => document.querySelector("dialog[open]");
const advanceTo = (at: number) => flushSync(() => clock.advanceTo(at));
const wakeEarlyAt = (at: number) => flushSync(() => clock.wakeEarlyAt(at));
/** Runs each cancelled callback late, and looks after every one: a later hide must not cover a reveal. */
function runCancelled(message: string) {
  const late = clock.cancelled();
  expect(late.length, "there is a cancelled callback to run late").toBeGreaterThan(0);
  for (const run of late) {
    flushSync(run);
    expect(hint(), message).toBeNull();
  }
}

/**
 * One reveal asked for at `from` ms, whose timer the browser runs early twice.
 * The first is as early as the hosted sample in #6857: 298.7 ms.
 */
function expectFullDelay(from: number) {
  expect(clock.elapsed(), "the reveal is asked for at this time").toBe(from);
  expect(clock.waiting(), "one reveal is pending, asked for by this arrival").toEqual([300]);
  wakeEarlyAt(from + 298.7);
  expect(hint(), "NO_HINT_ON_A_WAKE_AT_298.7_MS").toBeNull();
  wakeEarlyAt(from + 299);
  expect(hint(), "NO_HINT_ON_A_SECOND_WAKE_AT_299_MS").toBeNull();
  advanceTo(from + 299.9);
  expect(hint(), "NO_HINT_AT_299.9_MS").toBeNull();
  advanceTo(from + 300);
  expect(hint(), "HINT_AT_300_MS").not.toBeNull();
  expect(clock.waiting(), "nothing is left pending").toEqual([]);
}

describe.each(consumers)("$name", ({ node }) => {
  test("a pointer's hover whose timer wakes early shows the hint at 300 ms, not before", async () => {
    await mount(node);
    await userEvent.hover(trigger());
    expect(document.activeElement, "the pointer alone asked").not.toBe(trigger());
    expectFullDelay(0);
  });

  test("a page that stalls as the pointer arrives still gives the hover its full delay", async () => {
    await mount(node);
    // Chromium sends `pointerout` to the last element, then `pointerover` to
    // this one. Time passes between them, after React has handled the first.
    const stall = () => clock.advanceTo(8);
    const arrivals: number[] = [];
    const arrive = () => arrivals.push(clock.elapsed());
    document.addEventListener("pointerout", stall, { once: true });
    document.addEventListener("pointerover", arrive, { capture: true });
    try {
      await userEvent.hover(trigger());
    } finally {
      document.removeEventListener("pointerout", stall);
      document.removeEventListener("pointerover", arrive, { capture: true });
    }
    expect(arrivals, "the pointer arrived once, after the stall").toEqual([8]);
    advanceTo(8 + 299);
    expect(hint(), "NO_HINT_299_MS_AFTER_ARRIVAL").toBeNull();
    advanceTo(8 + 300);
    expect(hint(), "HINT_300_MS_AFTER_ARRIVAL").not.toBeNull();
  });

  test("a keyboard focus whose timer wakes early shows the hint at 300 ms, not before", async () => {
    await mount(node);
    outside().focus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(trigger());
    expectFullDelay(0);
  });

  test("a cancelled reveal's late callback cannot cut a new hover's delay short", async () => {
    await mount(node);
    await userEvent.hover(trigger());
    advanceTo(100);
    await userEvent.hover(outside());
    advanceTo(200);
    await userEvent.hover(trigger());
    advanceTo(310);
    runCancelled("NO_HINT_FROM_THE_FIRST_HOVER");
    advanceTo(499);
    expect(hint(), "NO_HINT_299_MS_INTO_THE_SECOND_HOVER").toBeNull();
    advanceTo(500);
    expect(hint(), "HINT_300_MS_INTO_THE_SECOND_HOVER").not.toBeNull();
  });

  test("leaving cancels a reveal that woke early", async () => {
    await mount(node);
    await userEvent.hover(trigger());
    wakeEarlyAt(299);
    await userEvent.hover(outside());
    expect(clock.waiting(), "only the hide is pending").toEqual([150]);
    advanceTo(1000);
    runCancelled("NO_HINT_AFTER_LEAVING");
  });

  test("Escape on a shown hint cancels a reveal that woke early", async () => {
    await mount(node);
    outside().focus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    advanceTo(300);
    expect(hint(), "the focus shows the hint").not.toBeNull();
    await userEvent.hover(trigger());
    wakeEarlyAt(599);
    await userEvent.keyboard("{Escape}");
    expect(hint(), "Escape hides the hint").toBeNull();
    expect(clock.waiting(), "ESCAPE_CANCELS_THE_REVEAL").toEqual([]);
    advanceTo(1000);
    runCancelled("NO_HINT_AFTER_ESCAPE");
  });

  test("opening details cancels a reveal that woke early", async () => {
    await mount(node);
    await userEvent.hover(trigger());
    wakeEarlyAt(299);
    await userEvent.click(trigger());
    expect(dialog(), "the click opens details").not.toBeNull();
    advanceTo(1000);
    runCancelled("NO_HINT_OVER_DETAILS");
  });

  test("unmounting cancels a reveal that woke early", async () => {
    await mount(node);
    await userEvent.hover(trigger());
    wakeEarlyAt(299);
    expect(clock.waiting(), "the rest of the delay is pending").toEqual([1]);
    draw(null);
    expect(clock.waiting(), "UNMOUNT_CANCELS_THE_REVEAL").toEqual([]);
    runCancelled("NO_HINT_AFTER_UNMOUNT");
    expect(clock.waiting(), "UNMOUNTED_CALLBACKS_ASK_FOR_NOTHING").toEqual([]);
  });

  test("details closed under a resting pointer ask for no hint until it leaves and returns", async () => {
    await mount(node);
    await userEvent.click(trigger());
    expect(dialog()).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(dialog()).toBeNull();
    expect(document.activeElement, "Escape returns focus to the trigger").toBe(trigger());
    // Move inside the trigger, so the browser sees the pointer arrive again.
    await userEvent.hover(trigger(), { position: { x: 6, y: 6 } });
    advanceTo(1000);
    runCancelled("NO_HINT_UNDER_A_RESTING_POINTER");
    await userEvent.hover(outside());
    trigger().blur();
    advanceTo(2000);
    await userEvent.hover(trigger());
    expectFullDelay(2000);
  });

  test("details closed with the pointer elsewhere leave the first hover its full delay", async () => {
    await mount(node);
    outside().focus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await userEvent.keyboard("{Enter}");
    expect(dialog()).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(dialog()).toBeNull();
    expect(document.activeElement, "Escape returns focus to the trigger").toBe(trigger());
    advanceTo(1000);
    expect(hint(), "NO_HINT_FROM_RETURNED_FOCUS").toBeNull();
    await userEvent.hover(trigger());
    expectFullDelay(1000);
  });
});

test("a StatusIndicator emptied during a hover shows no hint when its operations return", async () => {
  await mount(indicator());
  await userEvent.hover(trigger());
  draw(indicator(false));
  await userEvent.hover(outside());
  advanceTo(1000);
  draw(indicator());
  expect(trigger(), "the control is back").not.toBeNull();
  expect(hint(), "NO_HINT_WITHOUT_A_HOVER").toBeNull();
});

// Only this consumer: the indicator's own overlay covers its glyph, so nothing in it is crossed.
test("moving onto a TranscriptQualifiers glyph from its own edge does not restart the delay", async () => {
  await mount(transcript);
  await userEvent.hover(trigger(), { position: { x: 2, y: 2 } });
  advanceTo(200);
  let moved = 0;
  const move = () => moved++;
  trigger().addEventListener("pointerover", move);
  await userEvent.hover(trigger().querySelector("svg")!);
  expect(moved, "the pointer crossed onto the glyph").toBeGreaterThan(0);
  advanceTo(300);
  expect(hint(), "HINT_300_MS_AFTER_ARRIVAL").not.toBeNull();
});
