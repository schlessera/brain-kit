/// <reference types="@vitest/browser-playwright" />
/**
 * The keys pressed between ⌘K and the palette's first drawing (#6599).
 *
 * The palette's chunk loads on first use. The real AppShell and ChatPage render
 * here with the message box focused while that chunk is held on the network, and
 * real key presses arrive in the meantime.
 */
import { afterAll, afterEach, beforeAll, expect, test, vi, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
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

test("a palette that cannot load gives the keyboard back with its error dialog", async (ctx) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  ctx.onTestFinished(() => logged.mockRestore());
  let fail!: (error: Error) => void;
  const Palette = createLazyDesktopPalette(
    () => new Promise((_resolve, reject) => void (fail = reject)),
  );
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
  fail(new Error("Failed to fetch dynamically imported module"));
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

for (const outcome of ["loads", "fails to load"] as const)
  test(`a dialog that opened meanwhile stays on top when the palette ${outcome}`, async (ctx) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    ctx.onTestFinished(() => logged.mockRestore());
    // Only after the first test, which needs this module not to have been loaded.
    const { DesktopPaletteBody } =
      await import("../../src/components/layout/desktop-palette-body.js");
    let settle!: () => void;
    const Palette = createLazyDesktopPalette(
      () =>
        new Promise((resolve, reject) => {
          settle = () =>
            outcome === "loads"
              ? resolve({ default: DesktopPaletteBody })
              : reject(new Error("Failed to fetch dynamically imported module"));
        }),
    );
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
    const principals = s.ui.stores.principal;
    flushSync(() =>
      principals.setState({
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

    settle();
    await expect
      .poll(() => s.ui.stores.ui.getState().paletteOpen, { message: "the palette gives way" })
      .toBe(false);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect([...s.host.querySelectorAll("dialog")], "no other dialog").toEqual([credential]);
    expect(document.activeElement, "the credential keeps the focus").toBe(copy);

    // The next ⌘K is an ordinary opening.
    flushSync(() => principals.getState().acknowledgeAgentCredential());
    await userEvent.click(s.box);
    await userEvent.keyboard(PALETTE_KEY);
    if (outcome === "loads") {
      await expect.poll(() => query(s)?.value, { message: "a new opening" }).toBe("");
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.activeElement === s.box).toBe(true);
    } else {
      expect(s.ui.stores.ui.getState().paletteOpen, "it can be tried again").toBe(true);
      expect(document.activeElement).not.toBe(s.box);
    }
  });
