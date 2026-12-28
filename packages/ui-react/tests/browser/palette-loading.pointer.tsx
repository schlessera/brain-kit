/// <reference types="@vitest/browser-playwright" />
/**
 * What can happen while the command palette loads (#6599): a failed load,
 * another dialog, an IME composition, a click. Each test builds its own lazy
 * palette and settles its chunk. `palette-cold-open` holds the real chunk.
 */
import { expect, test, vi } from "vitest";
import { cdp, commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { DesktopPaletteBody } from "../../src/components/layout/desktop-palette-body.js";
import { createLazyDesktopPalette } from "../../src/components/layout/desktop-palette-lazy.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { OneTimeAgentCredentialDialog } from "../../src/components/settings/one-time-agent-credential.js";
import { mount, PALETTE_KEY, query, type Scene } from "./palette-scene.js";

/** The palette with a chunk the test settles, and what settles it. */
function heldPalette() {
  const chunk = Promise.withResolvers<{ default: typeof DesktopPaletteBody }>();
  return {
    Palette: createLazyDesktopPalette(() => chunk.promise),
    load: () => chunk.resolve({ default: DesktopPaletteBody }),
    fail: () => chunk.reject(new Error("Failed to fetch dynamically imported module")),
  };
}

test("a palette that cannot load gives the keyboard back with its error dialog", async (ctx) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  ctx.onTestFinished(() => logged.mockRestore());
  const { Palette, fail } = heldPalette();
  const draft = "Ask Calypso for sailcloth";
  const s = await mount(
    ctx,
    draft,
    <>
      <ChatPage />
      <Palette />
    </>,
  );
  await userEvent.keyboard(`${PALETTE_KEY}Graph`);
  expect(s.box.value).toBe(draft);
  fail();
  const close = page.getByRole("button", { name: "Close", exact: true });
  await expect.element(close, { message: "the error dialog" }).toBeVisible();
  await userEvent.click(close);
  await expect
    .poll(() => document.activeElement === s.box, { message: "the message box has the focus" })
    .toBe(true);
  expect(s.host.querySelector("dialog"), "the error dialog is gone").toBeNull();
  await userEvent.keyboard(" today");
  expect(s.box.value).toBe(`${draft} today`);
  expect(s.socket.chatMessages()).toEqual([]);
});

/** Long enough for a settled chunk to be drawn. */
async function drawn() {
  for (let i = 0; i < 2; i++)
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

/** The dialog the app opens by itself, with the focus in it. */
function showCredential(s: Scene) {
  flushSync(() =>
    s.ui.stores.principal.setState({
      oneTimeCredential: {
        id: "eumaeus",
        label: "Eumaeus",
        cookie: "odysseus-fixture-cookie",
        expiresAt: Date.UTC(2026, 6, 19),
      },
    }),
  );
  const credential = s.host.querySelector<HTMLElement>('[role="alertdialog"]')!;
  const copy = document.activeElement;
  expect(credential.contains(copy), "the credential has the focus").toBe(true);
  return { credential, copy };
}

for (const outcome of ["loads", "fails to load"] as const)
  test(`a dialog that opened meanwhile stays on top when the palette ${outcome}`, async (ctx) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    ctx.onTestFinished(() => logged.mockRestore());
    const { Palette, load, fail } = heldPalette();
    const s = await mount(
      ctx,
      "Ask Calypso for sailcloth",
      <>
        <ChatPage />
        <Palette />
        <OneTimeAgentCredentialDialog />
      </>,
    );
    await userEvent.keyboard(`${PALETTE_KEY}Graph`);
    const { credential, copy } = showCredential(s);
    const scene = () => ({
      dialogs: [...s.host.querySelectorAll("dialog:not([data-palette-held])")].map((el) =>
        el === credential ? "credential" : el.outerHTML,
      ),
      focusKept: document.activeElement === copy,
      open: s.ui.stores.ui.getState().paletteOpen,
    });
    const covered = { dialogs: ["credential"], focusKept: true, open: true };

    if (outcome === "loads") load();
    else fail();
    await drawn();
    expect(scene(), "nothing opens over the credential").toEqual(covered);
    await userEvent.keyboard(PALETTE_KEY);
    expect(scene(), "⌘K leaves the palette under the credential alone").toEqual(covered);

    flushSync(() => s.ui.stores.principal.getState().acknowledgeAgentCredential());
    if (outcome === "loads") {
      await expect.poll(() => query(s)?.value, { message: "the palette's turn" }).toBe("Graph");
      expect(document.activeElement, "the palette has the keyboard").toBe(query(s));
      await userEvent.keyboard("{Escape}");
    } else {
      const close = page.getByRole("button", { name: "Close", exact: true });
      await expect.element(close, { message: "the error dialog's turn" }).toBeVisible();
      await userEvent.click(close);
    }
    await expect
      .poll(() => document.activeElement === s.box, { message: "the message box has the focus" })
      .toBe(true);
  });

test("a palette opened over a dialog does not wait for that dialog", async (ctx) => {
  const { Palette, load } = heldPalette();
  const s = await mount(
    ctx,
    "Ask Calypso for sailcloth",
    <>
      <ChatPage />
      <Palette />
      <OneTimeAgentCredentialDialog />
    </>,
  );
  const { copy } = showCredential(s);
  // ⌘K does nothing under a dialog; a host can still open the palette.
  flushSync(() => s.ui.stores.ui.getState().setPaletteOpen(true));
  await userEvent.keyboard("Graph");
  load();
  await expect.poll(() => query(s)?.value, { message: "the palette's query" }).toBe("Graph");
  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => document.activeElement === copy, { message: "the credential has the focus again" })
    .toBe(true);
});

test("a composition in progress is finished before the palette takes over", async (ctx) => {
  const { Palette, load } = heldPalette();
  const s = await mount(
    ctx,
    "Ask Calypso for sailcloth",
    <>
      <ChatPage />
      <Palette />
    </>,
  );
  await userEvent.keyboard(PALETTE_KEY);
  const field = document.activeElement as HTMLInputElement;
  // Chromium's own IME path.
  await cdp().send("Input.imeSetComposition", { text: "ιθ", selectionStart: 2, selectionEnd: 2 });
  expect(field.value, "a composition is open").toBe("ιθ");
  load();
  await drawn();
  expect(document.activeElement, "the field keeps the composition").toBe(field);
  await cdp().send("Input.insertText", { text: "Ἰθάκη" });
  await expect.poll(() => query(s)?.value, { message: "the palette's query" }).toBe("Ἰθάκη");
  expect(document.activeElement, "the palette has the keyboard").toBe(query(s));
});

test("a composition's text counts when its input event only follows its end", async (ctx) => {
  const { Palette, load } = heldPalette();
  const s = await mount(
    ctx,
    "Ask Calypso for sailcloth",
    <>
      <ChatPage />
      <Palette />
    </>,
  );
  await userEvent.keyboard(PALETTE_KEY);
  const field = document.activeElement as HTMLInputElement;
  // Firefox's order: the text is in the field, then compositionend, and only then input.
  field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  load();
  await drawn();
  field.setRangeText("Ἰθάκη", 0, 0, "end");
  field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "Ἰθάκη" }));
  await expect.poll(() => query(s)?.value, { message: "the palette's query" }).toBe("Ἰθάκη");
});

test("a composition ends with the opening it was typed in", async (ctx) => {
  const { Palette, load } = heldPalette();
  const s = await mount(
    ctx,
    "Ask Calypso for sailcloth",
    <>
      <ChatPage />
      <Palette />
    </>,
  );
  await userEvent.keyboard(PALETTE_KEY);
  await cdp().send("Input.imeSetComposition", { text: "ιθ", selectionStart: 2, selectionEnd: 2 });
  await userEvent.keyboard(PALETTE_KEY);
  await expect.poll(() => document.activeElement === s.box, { message: "closed" }).toBe(true);
  expect(s.box.value).toBe("Ask Calypso for sailcloth");
  await userEvent.keyboard(`${PALETTE_KEY}Graph`);
  load();
  await expect.poll(() => query(s)?.value, { message: "the palette's query" }).toBe("Graph");
});

test("a click where the unpainted field is closes the palette like any other click", async (ctx) => {
  const { Palette } = heldPalette();
  const s = await mount(
    ctx,
    "Ask Calypso for sailcloth",
    <>
      <ChatPage />
      <Palette />
    </>,
  );
  const surface = () => s.host.querySelector("[data-palette-held] .bk-overlay-surface");
  for (const part of ["padding", "field"] as const) {
    await userEvent.keyboard(`${PALETTE_KEY}Gr`);
    const box = (part === "padding" ? surface() : document.activeElement)!.getBoundingClientRect();
    await commands.overlayMouse({ x: box.left + 6, y: (box.top + box.bottom) / 2 });
    await expect
      .poll(() => document.activeElement === s.box, { message: `${part}: the message box again` })
      .toBe(true);
    expect(surface(), `${part}: the palette is closed`).toBeNull();
  }
  expect(s.box.value).toBe("Ask Calypso for sailcloth");
});
