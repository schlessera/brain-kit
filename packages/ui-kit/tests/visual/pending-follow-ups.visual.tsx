/// <reference types="@vitest/browser-playwright" />
/**
 * Pending follow-ups in the right half of the shared row (D52 §3, #1002),
 * measured in real Chromium beside a populated working-session half. It runs
 * in the three `rail-*` projects, so every case is checked with a fine, a
 * coarse and a mixed pointer, under reduced motion; the pointer premise is
 * asserted, never mocked.
 *
 * The scene is the app's arrangement, as in `session-strip.visual.tsx`: a
 * message area holding the scroll disc at `bottom: 16px`, then the row, then
 * a composer, in the column a rail leaves at that width.
 */
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, inject, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import "../../src/styles.css";
import { longFollowUp, pendingFollowUps } from "../../fixtures/follow-ups.js";
import { WORKING_NOW, ogygiaClock, workingSessions } from "../../fixtures/sessions.js";
import { ComposerRow } from "../../src/chrome/ComposerRow.js";
import {
  PendingFollowUps,
  type PendingFollowUp,
  type PendingFollowUpEdit,
  type PendingFollowUpPlace,
} from "../../src/chrome/PendingFollowUps.js";
import { SessionStrip } from "../../src/chrome/SessionStrip.js";

declare module "vitest" {
  interface ProvidedContext {
    railPointer: "fine" | "coarse" | "mixed";
  }
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let outerViewport: { width: number; height: number } | undefined;
const originalTheme = document.documentElement.dataset.theme;
afterEach(async () => {
  await commands.rankTouch("touchCancel", []);
  if (root) flushSync(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  if (outerViewport) {
    await commands.formViewport(outerViewport.width - 100, outerViewport.height - 120);
    outerViewport = undefined;
  }
  if (originalTheme === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = originalTheme;
});

function pointerScene() {
  const mode = inject("railPointer");
  expect(matchMedia("(any-pointer: coarse)").matches, "coarse media premise").toBe(mode !== "fine");
  expect(matchMedia("(pointer: fine)").matches, "primary pointer premise").toBe(mode !== "coarse");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches, "reduced motion premise").toBe(
    true,
  );
  return mode;
}

const railAt = (width: number) => (width >= 900 ? 208 : width >= 480 ? 60 : 0);

async function mount(opts: {
  width: number;
  theme: string;
  working: number;
  followUps: PendingFollowUp[];
  keyboardOpen?: boolean;
  onDelete?: (id: string) => void;
}) {
  const height = 700;
  await page.viewport(opts.width, height);
  const previous = await commands.formViewport(opts.width, height);
  outerViewport ??= previous;
  // A pointer left over the second pill can open its popover on mount.
  await commands.parkPointer();
  document.documentElement.dataset.theme = opts.theme;
  host = document.createElement("div");
  host.style.cssText = `display:flex;width:${opts.width}px;height:${height}px;background:var(--bk-color-canvas)`;
  document.body.append(host);
  root = createRoot(host);
  const sessions = workingSessions.slice(0, opts.working).map((s) => ({ ...s, onOpen: () => {} }));
  flushSync(() =>
    root!.render(
      <>
        <nav style={{ width: railAt(opts.width), flex: "none" }} />
        <main style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
          <div data-message-area="" style={{ position: "relative", flex: 1, minHeight: 0 }}>
            <button
              type="button"
              data-disc=""
              aria-label="Scroll to latest"
              style={{
                position: "absolute",
                bottom: 16,
                left: "50%",
                width: 44,
                height: 44,
                marginLeft: -22,
              }}
            />
          </div>
          <div style={{ padding: "0 12px" }}>
            <ComposerRow
              left={
                <SessionStrip
                  sessions={sessions}
                  now={WORKING_NOW}
                  formatClock={ogygiaClock}
                  keyboardOpen={opts.keyboardOpen}
                />
              }
              right={
                <PendingFollowUps
                  followUps={opts.followUps}
                  keyboardOpen={opts.keyboardOpen}
                  onDelete={opts.onDelete}
                />
              }
            />
          </div>
          <textarea
            data-composer=""
            aria-label="Message"
            style={{ height: 56, margin: "8px 12px 12px", boxSizing: "border-box" }}
          />
        </main>
      </>,
    ),
  );
  await document.fonts.ready;
  const q = (sel: string) => host!.querySelector<HTMLElement>(sel)!;
  return {
    row: q("[data-composer-row]"),
    left: q('[data-row-half="left"]'),
    right: q('[data-row-half="right"]'),
    disc: q("[data-disc]"),
  };
}

const rect = (el: Element) => el.getBoundingClientRect();
const pendingItems = () => [
  ...host!.querySelectorAll<HTMLElement>(
    '[data-pending-follow-ups] [data-pill][role="button"], [data-pending-summary]',
  ),
];
const workingItems = () => [
  ...host!.querySelectorAll<HTMLElement>(
    '[data-session-strip] [data-pill][role="button"], [data-strip-summary]',
  ),
];
const popovers = () => [...host!.querySelectorAll<HTMLElement>("[data-follow-up-text]")];

const WIDTHS = [320, 390, 480, 900, 1279];
/** Storybook owns light and dark parity (docs/process/theme-parity.md); the
 * geometry below never reads a colour, so each width runs in one theme. */
const oneTheme = (width: number) => ([320, 480, 1279].includes(width) ? "dark" : "light");
const COUNTS = [1, 2, 3, 6];

for (const theme of ["dark", "light"]) {
  for (const width of WIDTHS) {
    if (oneTheme(width) !== theme) continue;
    for (const keyboardOpen of [false, true]) {
      test(`the halves never overlap, the disc stays clear: ${theme}, ${width}${keyboardOpen ? ", keyboard up" : ""}`, async () => {
        pointerScene();
        for (const n of COUNTS) {
          const followUps = [...pendingFollowUps, longFollowUp].slice(0, n);
          const m = await mount({ width, theme, working: 3, followUps, keyboardOpen });
          const row = rect(m.row);
          const left = rect(m.left);
          const right = rect(m.right);
          // Every target is the 44px pill box, in its own half.
          for (const el of pendingItems()) {
            const r = rect(el);
            expect(r.height, `${n}: 44px pending target`).toBe(44);
            expect(r.left, `${n}: pending stays right of the gutter`).toBeGreaterThanOrEqual(
              right.left,
            );
            expect(r.right, `${n}: pending stays inside the row`).toBeLessThanOrEqual(
              right.right + 0.5,
            );
          }
          for (const el of workingItems())
            expect(rect(el).right, `${n}: working stays left of the gutter`).toBeLessThanOrEqual(
              left.right + 0.5,
            );
          expect(right.left - left.right, `${n}: gutter`).toBeGreaterThanOrEqual(8);
          expect(pendingItems(), `${n}: pills drawn`).toHaveLength(
            keyboardOpen ? 1 : Math.min(n, 2),
          );
          expect(row.height, `${n}: row cap`).toBeLessThanOrEqual(keyboardOpen ? 44 : 94);
          expect(
            row.top - rect(m.disc).bottom,
            `${n}: the disc is 16px above the row`,
          ).toBeGreaterThanOrEqual(16);
          expect(document.getAnimations(), "nothing animates").toEqual([]);
          flushSync(() => root!.unmount());
          root = undefined;
          host!.remove();
          host = undefined;
        }
      });
    }
  }
}

for (const width of [320, 900]) {
  test(`a pill's full text opens inside its half, and a touch tap toggles it: ${width}`, async () => {
    const mode = pointerScene();
    const m = await mount({
      width,
      theme: "dark",
      working: 2,
      followUps: [longFollowUp, pendingFollowUps[1]!],
    });
    const [pill] = pendingItems();
    const [text, sibling] = popovers();
    expect([text!.hidden, sibling!.hidden], "PENDING_FOLLOW_UPS_START_CLOSED").toEqual([
      true,
      true,
    ]);
    if (mode === "fine") {
      await userEvent.hover(pill!);
    } else {
      const r = rect(pill!);
      await commands.rankTouch("touchStart", [{ x: r.left + 20, y: r.top + 20 }]);
      await commands.rankTouch("touchEnd", []);
    }
    await expect.poll(() => text!.hidden, { message: "revealed" }).toBe(false);
    const box = rect(text!);
    const half = rect(m.right);
    expect(box.width).toBeLessThanOrEqual(Math.min(280, half.width) + 0.5);
    expect(box.left, "never across the gutter").toBeGreaterThanOrEqual(half.left - 0.5);
    expect(box.bottom, "above its pill").toBeLessThanOrEqual(rect(pill!).top);
    expect(document.getAnimations(), "no transition").toEqual([]);
    // The 6px between the pill and its text is part of the hover region, so
    // a pointer travelling up to select the text never leaves it.
    const gap = document.elementFromPoint(rect(pill!).right - 12, rect(pill!).top - 3);
    expect(
      gap && pill!.closest("[data-follow-up]")!.contains(gap),
      "the gap above the pill keeps the hover",
    ).toBe(true);
    if (mode !== "fine") {
      // Another tap closes it; a tap outside closes one a tap opened.
      const r = rect(pill!);
      await commands.rankTouch("touchStart", [{ x: r.left + 20, y: r.top + 20 }]);
      await commands.rankTouch("touchEnd", []);
      await expect.poll(() => text!.hidden, { message: "a second tap closes" }).toBe(true);
      await commands.rankTouch("touchStart", [{ x: r.left + 20, y: r.top + 20 }]);
      await commands.rankTouch("touchEnd", []);
      await expect.poll(() => text!.hidden, { message: "a tap opens again" }).toBe(false);
      await commands.rankTouch("touchStart", [{ x: 4, y: 4 }]);
      await commands.rankTouch("touchEnd", []);
      await expect.poll(() => text!.hidden, { message: "a tap outside closes" }).toBe(true);
    }
  });
}

// #6568: with deletion offered the pill opens its list, where the text is too.
for (const width of [320, 900]) {
  test(`with deletion offered, a pill opens the list at its follow-up: ${width}`, async () => {
    const mode = pointerScene();
    const deleted: string[] = [];
    const press = async (el: HTMLElement) => {
      if (mode === "fine") return userEvent.click(el);
      const r = rect(el);
      await commands.rankTouch("touchStart", [{ x: r.left + 20, y: r.top + 20 }]);
      await commands.rankTouch("touchEnd", []);
    };
    const m = await mount({
      width,
      theme: "dark",
      working: 2,
      followUps: [longFollowUp, pendingFollowUps[1]!],
      onDelete: (id) => deleted.push(id),
    });
    const sheet = () => document.body.querySelector<HTMLElement>("[data-pending-sheet]");
    // The lower pill: the upper one's text, open on hover, never covers it.
    await press(pendingItems()[1]!);
    await expect.poll(sheet).not.toBeNull();
    const rows = [...sheet()!.querySelectorAll<HTMLElement>("[data-pending-row]")];
    await expect
      .poll(() => document.activeElement, { message: "at the pill's own follow-up" })
      .toBe(rows[1]!);
    for (const row of rows) {
      const control = row.querySelector<HTMLElement>("button")!;
      const r = rect(control);
      expect([r.width, r.height], "a 44px target").toEqual([44, 44]);
      expect(r.right, "inside the row").toBeLessThanOrEqual(rect(row).right);
      expect(
        rect(row.querySelector(".bk-pending-full")!).right,
        "the words stop before it",
      ).toBeLessThanOrEqual(r.left);
    }
    expect(sheet()!.scrollWidth, "nothing runs off sideways").toBeLessThanOrEqual(
      sheet()!.clientWidth,
    );
    await press(rows[1]!.querySelector<HTMLElement>("button")!);
    expect(deleted).toEqual([pendingFollowUps[1]!.id]);

    await commands.parkPointer();
    await userEvent.keyboard("{Escape}");
    await expect.poll(sheet).toBeNull();
    await expect
      .poll(() => m.right.contains(document.activeElement), { message: "focus is back" })
      .toBe(true);
    expect(
      popovers().map((text) => text.hidden),
      "and covers nothing with text the list has just shown",
    ).toEqual([true, true]);
  });
}

// #4729: the caret restore lives in the shared strip-sheet hook; this is the
// same case `session-strip.visual.tsx` runs for the working-session half.
test("keyboard-open summary blurs the composer and restores its caret", async () => {
  const mode = pointerScene();
  await mount({
    width: 390,
    theme: "light",
    working: 0,
    followUps: [...pendingFollowUps, longFollowUp].slice(0, 3),
    keyboardOpen: true,
  });
  const sheet = () => document.body.querySelector<HTMLElement>("[data-pending-sheet]");
  const composer = host!.querySelector<HTMLTextAreaElement>("[data-composer]")!;
  composer.value = "Raft list for Ithaca";
  const [summary] = pendingItems();
  expect(summary!.getAttribute("data-pending-summary")).toBe("keyboard");
  composer.focus();
  composer.setSelectionRange(5, 9);
  if (mode === "fine") await userEvent.click(summary!);
  else {
    const r = rect(summary!);
    await commands.rankTouch("touchStart", [{ x: r.left + 0.5, y: r.top + 0.5 }]);
    await commands.rankTouch("touchEnd", []);
  }
  await expect.poll(() => sheet()).not.toBeNull();
  expect(document.activeElement, "the composer is blurred").not.toBe(composer);
  expect(sheet()!.contains(document.activeElement), "focus is in the sheet").toBe(true);
  // Chromium keeps a blurred field's selection, so move the caret while the
  // sheet is open: only the strip's restore can bring it back.
  composer.setSelectionRange(composer.value.length, composer.value.length);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => sheet()).toBeNull();
  await expect
    .poll(() => document.activeElement, { message: "focus returns to the composer" })
    .toBe(composer);
  expect([composer.selectionStart, composer.selectionEnd], "with the caret restored").toEqual([
    5, 9,
  ]);
});

// #6569: the queue goes on while a row is picked up, and the reader may leave.
test("a move ends with the row's or the list's leaving, and is asked for once", async () => {
  await page.viewport(390, 700);
  outerViewport = await commands.formViewport(390, 700);
  await commands.parkPointer();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const moved: [string, PendingFollowUpPlace][] = [];
  const [winds, timber, water, note] = pendingFollowUps;
  const draw = (...followUps: PendingFollowUp[]) =>
    flushSync(() =>
      root!.render(
        <ComposerRow
          right={
            <PendingFollowUps followUps={followUps} onMove={(id, to) => moved.push([id, to])} />
          }
        />,
      ),
    );
  const sheet = () => document.body.querySelector<HTMLElement>("[data-pending-sheet]");
  const rows = () => [...document.body.querySelectorAll<HTMLElement>("[data-pending-row]")];
  const handle = (n: number) => rows()[n - 1]!.querySelector<HTMLElement>("[data-pending-handle]")!;
  const said = () => document.body.querySelector("[data-pending-move-live]")!.textContent;
  const texts = () => rows().map((row) => row.querySelector(".bk-pending-full")!.textContent);
  const picked = () => rows().findIndex((row) => row.dataset.picked !== undefined) + 1;
  const open = async () => {
    const summary = pendingItems().at(-1)!;
    summary.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(sheet).not.toBeNull();
  };

  draw(winds!, timber!, water!, note!);
  await open();
  // The agent takes the one that is picked up: nothing is left to place.
  handle(1).focus();
  await userEvent.keyboard("{Enter}{ArrowDown}");
  expect(texts()).toEqual([timber!.text, winds!.text, water!.text, note!.text]);
  draw(timber!, water!, note!);
  expect(picked()).toBe(0);
  expect(document.activeElement, "the focus is still in the list").toBe(rows()[1]);
  await userEvent.keyboard("{ArrowDown}");
  expect(moved).toEqual([]);

  // It takes the one a row was shown before: the row is back in its own place.
  handle(3).focus();
  await userEvent.keyboard("{Enter}{ArrowUp}{ArrowUp}{ArrowDown}");
  expect(texts()).toEqual([timber!.text, note!.text, water!.text]);
  draw(timber!, note!);
  expect([picked(), texts()]).toEqual([2, [timber!.text, note!.text]]);
  await userEvent.keyboard("{Enter}");
  expect(said()).toBe("Draft a short note to… stays at 2 of 2.");
  expect(moved).toEqual([]);

  // A key held down picks it up and does not drop it again.
  const press = (repeat: boolean) => {
    const key = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      repeat,
    });
    return handle(2).dispatchEvent(key);
  };
  expect([press(false), press(true)], "the button's own click is stopped").toEqual([true, false]);

  // A list that is closed meanwhile opens with nothing picked up.
  await userEvent.keyboard("{Enter}{ArrowUp}");
  expect([picked(), texts()[0]]).toEqual([1, note!.text]);
  await userEvent.click(sheet()!, { position: { x: 20, y: 20 } });
  await expect.poll(sheet).toBeNull();
  await open();
  expect([picked(), texts(), said()]).toEqual([0, [timber!.text, note!.text], ""]);
  expect(moved).toEqual([]);

  // The last one left has no other place.
  draw(note!);
  await expect.poll(rows).toHaveLength(1);
  expect(document.body.querySelector("[data-pending-handle]")).toBeNull();
});

// #6569: a list with one row left has no move, and the next message brings none back.
test("a move that has ended does not come back with the next follow-up", async () => {
  await page.viewport(390, 700);
  outerViewport = await commands.formViewport(390, 700);
  await commands.parkPointer();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const moved: [string, PendingFollowUpPlace][] = [];
  const [winds, timber, water, note] = pendingFollowUps;
  const draw = (...followUps: PendingFollowUp[]) =>
    flushSync(() =>
      root!.render(
        <ComposerRow
          right={
            <PendingFollowUps followUps={followUps} onMove={(id, to) => moved.push([id, to])} />
          }
        />,
      ),
    );
  const rows = () => [...document.body.querySelectorAll<HTMLElement>("[data-pending-row]")];
  const handle = (n: number) => rows()[n - 1]!.querySelector<HTMLElement>("[data-pending-handle]")!;
  const picked = () => rows().findIndex((row) => row.dataset.picked !== undefined) + 1;
  const said = () => document.body.querySelector("[data-pending-move-live]")!.textContent;

  draw(winds!, timber!);
  pendingItems().at(-1)!.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(rows).toHaveLength(2);

  // It is held by its handle while the agent takes the other one, and let go.
  const { left, top, width, height } = rect(handle(2));
  await commands.rankTouch("touchStart", [{ x: left + width / 2, y: top + height / 2 }]);
  expect(picked(), "it is held").toBe(2);
  draw(timber!);
  await commands.rankTouch("touchEnd", []);
  draw(timber!, water!);
  expect(picked(), "nothing holds it now").toBe(0);

  // The same for one that a key picked up. Its handle picks it up anew after that.
  handle(1).focus();
  await userEvent.keyboard("{Enter}");
  expect(picked()).toBe(1);
  draw(timber!);
  draw(timber!, water!);
  expect(picked(), "it is not picked up now").toBe(0);
  await userEvent.click(rows()[1]!.querySelector(".bk-pending-full")!);
  expect(moved, "a tap on a row places nothing").toEqual([]);
  // A message the host does not have yet is no place to go, so it keeps no move alive.
  handle(1).focus();
  await userEvent.keyboard("{Enter}");
  expect(picked()).toBe(1);
  draw(timber!, { ...note!, busy: "sending" });
  expect(picked(), "nothing is left to pass").toBe(0);
  draw(timber!, note!);
  await userEvent.click(rows()[1]!.querySelector(".bk-pending-full")!);
  expect(moved, "nor does a tap once the host has it").toEqual([]);
  handle(1).focus();
  await userEvent.keyboard("{Enter}");
  expect([picked(), said()]).toEqual([1, expect.stringMatching(/picked up, position 1 of 2\./)]);
  await userEvent.keyboard("{Escape}");
  expect(moved).toEqual([]);
});

// The caller's order is the order they run (#6569), whatever is still being sent.
test("the open list keeps the caller's order, and only what the host has moves in it", async () => {
  await page.viewport(390, 700);
  outerViewport = await commands.formViewport(390, 700);
  await commands.parkPointer();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const [winds, timber, water] = pendingFollowUps;
  const followUps = [{ ...winds!, busy: "sending" as const }, timber!, water!];
  const draw = (onMove?: () => void) =>
    flushSync(() =>
      root!.render(
        <ComposerRow
          right={<PendingFollowUps followUps={followUps} {...(onMove ? { onMove } : {})} />}
        />,
      ),
    );
  const rows = () => [...document.body.querySelectorAll<HTMLElement>("[data-pending-row]")];
  const texts = () => rows().map((row) => row.querySelector(".bk-pending-full")!.textContent);
  draw();
  pendingItems().at(-1)!.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(rows).toHaveLength(3);
  expect(texts()).toEqual([winds!.text, timber!.text, water!.text]);
  draw(() => {});
  expect(texts()).toEqual([winds!.text, timber!.text, water!.text]);
  // What is said of a place is the number its row has.
  const said = () => document.body.querySelector("[data-pending-move-live]")!.textContent;
  rows()[2]!.querySelector<HTMLElement>("[data-pending-handle]")!.focus();
  await userEvent.keyboard("{Enter}");
  expect(said()).toContain("picked up, position 3 of 3.");
  await userEvent.keyboard("{ArrowUp}");
  expect(texts()).toEqual([winds!.text, water!.text, timber!.text]);
  expect(said()).toBe("Position 2 of 3.");
  await userEvent.keyboard("{Enter}");
  expect(said()).toMatch(/ moved to 2 of 3\.$/);
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  expect(said()).toMatch(/ moved to 2 of 3\.$/);
  await userEvent.keyboard("{Enter}{Escape}");
  expect(said()).toMatch(/ stays at 3 of 3\.$/);
});

// #6569: a tap that means a place never means anything else.
test("while a tap names a place, no control takes it, and a row that has none moves nothing", async () => {
  await page.viewport(390, 700);
  outerViewport = await commands.formViewport(390, 700);
  await commands.parkPointer();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const done: unknown[] = [];
  const note = (what: string) => () => void done.push(what);
  const [winds, timber, water, sail] = pendingFollowUps;
  const draw = (edit: PendingFollowUpEdit, ...followUps: PendingFollowUp[]) =>
    flushSync(() =>
      root!.render(
        <ComposerRow
          right={
            <PendingFollowUps
              followUps={followUps}
              edit={edit}
              onMove={(id, to) => done.push([id, to])}
              onDelete={note("deleted")}
              onEdit={note("edited")}
              onEditSave={note("saved")}
              onEditCancel={note("cancelled")}
              onEditMove={note("moved to the composer")}
            />
          }
        />,
      ),
    );
  const rows = () => [...document.body.querySelectorAll<HTMLElement>("[data-pending-row]")];
  const count = (n: number) => rows()[n - 1]!.querySelector(".bk-pending-count")!.textContent;
  const tap = (el: Element) => {
    el.scrollIntoView({ block: "center" });
    const at = el.getBoundingClientRect();
    return commands.rankTap({ x: at.left + at.width / 2, y: at.top + at.height / 2 });
  };
  const pickUp = async (n: number) => {
    await tap(rows()[n - 1]!.querySelector("[data-pending-handle]")!);
    await expect.poll(() => count(n)).toBe(`${n} of 4 · Tap its new place`);
  };
  const waiting = [timber!, water!, { ...sail!, busy: "sending" as const }];

  draw({ id: winds!.id, draft: "Ask Aeolus twice", dirty: true }, winds!, ...waiting);
  pendingItems().at(-1)!.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(rows).toHaveLength(4);
  await pickUp(3);
  // The host does not have the last one yet.
  await tap(rows()[3]!.querySelector(".bk-pending-full")!);
  expect(count(3), "it still waits for its place").toBe("3 of 4 · Tap its new place");
  expect(done).toEqual([]);
  // An open editor is part of its row: its bin, its field, Cancel and Save.
  const controls = () => [
    ...rows()[0]!.querySelectorAll(".bk-pending-edit :is(textarea, button, [role=button])"),
  ];
  expect(controls()).toHaveLength(4);
  const seen = () => controls().map((control) => getComputedStyle(control).visibility);
  expect(seen(), "only its text").toEqual(["visible", "hidden", "hidden", "hidden"]);
  for (const at of controls().keys()) {
    if (at) await pickUp(3);
    done.length = 0;
    await tap(controls()[at]!);
    await expect.poll(() => done, { message: `control ${at + 1}` }).toEqual([[water!.id, "first"]]);
  }
  expect(seen()).toEqual(["visible", "visible", "visible", "visible"]);

  // The text of an edit whose follow-up has left is no place, and stays.
  done.length = 0;
  const left = { id: "fu-gone", draft: "Ask Aeolus twice", dirty: true, left: "It was sent." };
  draw(left, winds!, ...waiting);
  await expect.poll(rows).toHaveLength(5);
  const at = rows().findIndex((row) => row.querySelector(".bk-pending-edit"));
  const handles = () => [...document.body.querySelectorAll("[data-pending-handle]")];
  await tap(handles()[1]!);
  const picked = () => document.body.querySelector("[data-picked]");
  await expect.poll(picked).not.toBeNull();
  const buttons = [
    ...rows()[at]!.querySelectorAll(".bk-pending-actions :is(button, [role=button])"),
  ];
  expect(buttons).toHaveLength(2);
  for (const button of buttons) await tap(button);
  expect(done).toEqual([]);
  expect(picked()).not.toBeNull();
});

// #6569: twenty messages are higher than the sheet.
test("in a long list a key keeps its row in sight, and a still press names no place", async () => {
  await page.viewport(320, 640);
  outerViewport = await commands.formViewport(320, 640);
  await commands.parkPointer();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const moved: [string, PendingFollowUpPlace][] = [];
  let list: PendingFollowUp[] = Array.from({ length: 20 }, (_, i) => ({
    id: `follow-up:oar-${i + 1}`,
    text: `Count oar ${i + 1}`,
  }));
  const move = (id: string, to: PendingFollowUpPlace) => {
    moved.push([id, to]);
    const rest = list.filter((f) => f.id !== id);
    const at = to === "first" ? 0 : to === "last" ? 19 : rest.findIndex((f) => f.id === to.before);
    draw(
      rest.toSpliced(
        at,
        0,
        list.find((f) => f.id === id)!,
      ),
    );
  };
  const draw = (followUps: PendingFollowUp[]) => {
    list = followUps;
    flushSync(() =>
      root!.render(<ComposerRow right={<PendingFollowUps followUps={list} onMove={move} />} />),
    );
  };
  const rows = () => [...document.body.querySelectorAll<HTMLElement>("[data-pending-row]")];
  const handle = (n: number) => rows()[n - 1]!.querySelector<HTMLElement>("[data-pending-handle]")!;
  const texts = () => rows().map((row) => row.querySelector(".bk-pending-full")!.textContent);
  draw(list);
  pendingItems().at(-1)!.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(rows).toHaveLength(20);
  let scroller = rows()[0]!.parentElement!;
  while (scroller.scrollHeight <= scroller.clientHeight || scroller.clientHeight === 0)
    scroller = scroller.parentElement!;
  /** The place of the handle that has the focus, when all of it is in sight. */
  const seen = () => {
    const [at, room] = [rect(document.activeElement!), rect(scroller)];
    const n = rows().findIndex((row) => row.contains(document.activeElement)) + 1;
    return at.top >= room.top && at.bottom <= room.bottom ? n : `${n} is out of sight`;
  };

  handle(9).focus();
  await userEvent.keyboard("{Enter}{End}");
  expect(seen()).toBe(20);
  await userEvent.keyboard("{Enter}");
  expect([seen(), moved]).toEqual([20, [["follow-up:oar-9", "last"]]]);
  await userEvent.keyboard("{Enter}{Home}");
  expect(seen()).toBe(1);
  await userEvent.keyboard("{Escape}");
  expect(seen(), "back in its own place").toBe(20);
  for (let n = 19; n > 7; n--) {
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(seen()).toBe(n);
  }
  for (let n = 8; n < 20; n++) {
    await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(seen()).toBe(n + 1);
  }

  // The finger rests on a handle at the edge that a drag scrolls.
  const nearEdge = () => {
    const at = rect(handle(9));
    scroller.scrollTop += at.top + at.height / 2 - (rect(scroller).bottom - 24);
    const { left, width } = rect(handle(9));
    return { x: left + width / 2, y: rect(scroller).bottom - 24 };
  };
  moved.length = 0;
  const finger = nearEdge();
  const before = [scroller.scrollTop, texts()];
  await commands.rankTouch("touchStart", [finger]);
  const frames = async (n: number) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  };
  await frames(30);
  expect(rows()[8]!.dataset.picked, "it is held").toBeDefined();
  expect([scroller.scrollTop, texts()]).toEqual(before);
  // The two before it are deleted elsewhere, and the rows move up under the finger.
  draw(list.toSpliced(6, 2));
  await frames(3);
  expect(texts()).toEqual(list.map((f) => f.text));
  await commands.rankTouch("touchEnd", []);
  expect(texts()).toEqual(list.map((f) => f.text));
  await userEvent.keyboard("{Escape}");
  expect(moved).toEqual([]);

  // Once it has moved, it scrolls.
  const from = nearEdge();
  const top = scroller.scrollTop;
  await commands.rankTouch("touchStart", [from]);
  await commands.rankTouch("touchMove", [{ x: from.x, y: from.y + 10 }]);
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(top);
  await commands.rankTouch("touchCancel", []);
});
