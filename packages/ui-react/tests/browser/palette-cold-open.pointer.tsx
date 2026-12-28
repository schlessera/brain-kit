/// <reference types="@vitest/browser-playwright" />
/**
 * The keys pressed between ⌘K and the palette's first drawing (#6599).
 *
 * The palette's chunk loads on first use. The real AppShell and ChatPage render
 * here with the message box focused while that chunk is held on the network, and
 * real key presses arrive in the meantime.
 */
import { afterAll, afterEach, beforeAll, expect, test, vi, type TestContext } from "vitest";
import { cdp, commands, page, userEvent } from "vitest/browser";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { AppShell } from "../../src/components/layout/app-shell.js";
import { createLazyDesktopPalette } from "../../src/components/layout/desktop-palette-lazy.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { OneTimeAgentCredentialDialog } from "../../src/components/settings/one-time-agent-credential.js";
import { keepChunkCold } from "./deferred-chunks.js";

const paletteChunk = keepChunkCold("desktop-palette-body", { surface: ["[data-palette]"] });

class FixtureSocket {
  static last: FixtureSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    FixtureSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown) {
    flushSync(() => this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent));
  }
  /** What this page asked the host to do in the chat. */
  chatMessages() {
    return this.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "chat_message");
  }
}

let styles: HTMLStyleElement;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());
afterEach(() => vi.unstubAllGlobals());

interface Scene {
  ui: BrainUiRoot;
  host: HTMLDivElement;
  socket: FixtureSocket;
  box: HTMLTextAreaElement;
}

/** A connected chat with an unsent draft in its focused message box. */
async function mount(ctx: TestContext, draft: string, scene: ReactNode): Promise<Scene> {
  const viewport = { width: innerWidth, height: innerHeight };
  const outer = await commands.formViewport(1280, 800);
  await page.viewport(1280, 800);
  vi.stubGlobal("WebSocket", FixtureSocket);
  const ui = createBrainUiRoot({
    storage: null,
    request: async () => Response.json({ sessions: [], entries: [], intents: [], live: [] }),
  });
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0";
  document.body.append(host);
  const renderer = createRoot(host);
  ctx.onTestFinished(async () => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    host.remove();
    localStorage.removeItem("brain-ui:notice-client");
    await page.viewport(viewport.width, viewport.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  flushSync(() => renderer.render(<BrainUiProvider root={ui}>{scene}</BrainUiProvider>));
  ui.connection.connect();
  const socket = FixtureSocket.last!;
  flushSync(() => socket.open());
  socket.deliver({
    type: "server_hello",
    protocolRev: 5,
    capabilities: { chatRequestAck: true },
  });
  const box = host.querySelector("textarea")!;
  await userEvent.click(box);
  await userEvent.keyboard(draft);
  expect(document.activeElement, "the message box has the focus").toBe(box);
  expect(box.value).toBe(draft);
  return { ui, host, socket, box };
}

const PALETTE_KEY = "{Control>}k{/Control}";
const query = (s: Scene) => s.host.querySelector<HTMLInputElement>("[data-palette] input");

test("keys pressed before the palette's chunk arrives belong to the palette", async (ctx) => {
  const draft = "Ask Calypso for sailcloth";
  // Before the hold: a test that times out in it still leaves no gate behind.
  ctx.onTestFinished(async () => {
    await commands.destinationImportGate(ctx.task.id, "palette", "stop");
  });
  await commands.destinationImportGate(ctx.task.id, "palette", "hold");
  const s = await mount(
    ctx,
    draft,
    <AppShell>
      <ChatPage />
    </AppShell>,
  );
  const paletteOpen = () => s.ui.stores.ui.getState().paletteOpen;

  // Every state is read at once, so a failure shows all of it.
  const chat = () => ({
    open: paletteOpen(),
    focus: document.activeElement === s.box ? "message box" : "elsewhere",
    draft: s.box.value,
    sent: s.socket.chatMessages().map((frame) => frame.text),
  });

  await userEvent.keyboard(`${PALETTE_KEY}Storage{Enter}`);
  expect(chat(), "held: typing and Enter stay out of the chat").toEqual({
    open: true,
    focus: "elsewhere",
    draft,
    sent: [],
  });
  await userEvent.keyboard("{Escape}");
  await expect.poll(chat, { message: "Escape gives the message box back" }).toEqual({
    open: false,
    focus: "message box",
    draft,
    sent: [],
  });

  await userEvent.keyboard(`${PALETTE_KEY}Storage`);
  expect(paletteOpen()).toBe(true);
  await userEvent.keyboard(PALETTE_KEY);
  await expect.poll(chat, { message: "a second ⌘K gives the message box back" }).toEqual({
    open: false,
    focus: "message box",
    draft,
    sent: [],
  });
  await userEvent.keyboard(" today");
  expect(s.box.value, "the message box takes keys again").toBe(`${draft} today`);

  // "ph" is selected when the chunk arrives.
  await userEvent.keyboard(`${PALETTE_KEY}Graph{Enter}{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}`);
  expect(chat()).toEqual({ open: true, focus: "elsewhere", draft: `${draft} today`, sent: [] });
  expect(
    await commands.destinationImportGate(ctx.task.id, "palette", "arrived"),
    "the palette asked for its chunk once",
  ).toBe(1);
  expect(query(s), "the palette is not drawn while its chunk is held").toBeNull();
  await commands.destinationImportGate(ctx.task.id, "palette", "release");
  await paletteChunk.ready();
  await expect.poll(() => query(s)?.value, { message: "the palette's query" }).toBe("Graph");
  expect(document.activeElement, "the palette has the keyboard").toBe(query(s));
  expect(
    [...s.host.querySelectorAll('[data-palette] [role="option"]')].map((row) => row.textContent),
    "the results of that query",
  ).toEqual([expect.stringContaining("Graph")]);
  await userEvent.keyboard("ce");
  expect(query(s)!.value, "typing goes on where it stopped").toBe("Grace");
  await userEvent.keyboard("{Escape}");
  await expect.poll(chat, { message: "the palette gives the message box back" }).toEqual({
    open: false,
    focus: "message box",
    draft: `${draft} today`,
    sent: [],
  });

  // The chunk is loaded from here on: an opening starts empty and returns to its own opener.
  const allCommands = s.host.querySelector<HTMLElement>(".bk-side-rail-palette")!;
  allCommands.focus();
  await userEvent.keyboard(PALETTE_KEY);
  await expect.poll(() => query(s)?.value, { message: "a new opening" }).toBe("");
  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => document.activeElement === allCommands, { message: "the new opening's opener" })
    .toBe(true);
});

/** The palette with a chunk the test settles, and what settles it. */
async function heldPalette(ctx: TestContext) {
  // Only after the first test, which needs this module not to have been loaded.
  await paletteChunk.ready();
  const { DesktopPaletteBody } =
    await import("../../src/components/layout/desktop-palette-body.js");
  const chunk = Promise.withResolvers<{ default: typeof DesktopPaletteBody }>();
  const load = () => chunk.resolve({ default: DesktopPaletteBody });
  // `ready()` waits for every chunk built so far, so none may stay open after its test.
  ctx.onTestFinished(load);
  return {
    Palette: createLazyDesktopPalette(() => chunk.promise),
    load,
    fail: () => chunk.reject(new Error("Failed to fetch dynamically imported module")),
  };
}

test("a palette that cannot load gives the keyboard back with its error dialog", async (ctx) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  ctx.onTestFinished(() => logged.mockRestore());
  const { Palette, fail } = await heldPalette(ctx);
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
    const { Palette, load, fail } = await heldPalette(ctx);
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
  const { Palette, load } = await heldPalette(ctx);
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
  const { Palette, load } = await heldPalette(ctx);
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
  const { Palette, load } = await heldPalette(ctx);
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
  const { Palette, load } = await heldPalette(ctx);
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
  const { Palette } = await heldPalette(ctx);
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
