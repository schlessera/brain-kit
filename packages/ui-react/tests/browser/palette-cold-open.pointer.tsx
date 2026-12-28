/// <reference types="@vitest/browser-playwright" />
/**
 * The keys pressed between ⌘K and the palette's first drawing (#6599).
 *
 * The palette's chunk loads on first use. The real AppShell and ChatPage render
 * here with the message box focused while that chunk is held on the network, and
 * real key presses arrive in the meantime.
 *
 * One test only: it needs the chunk not to have been loaded, and nothing can
 * unload it. The cases that settle a chunk themselves are in `palette-loading`.
 */
import { expect, test } from "vitest";
import { commands, userEvent } from "vitest/browser";
import { AppShell } from "../../src/components/layout/app-shell.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { keepChunkCold } from "./deferred-chunks.js";
import { mount, PALETTE_KEY, query } from "./palette-scene.js";

const paletteChunk = keepChunkCold("desktop-palette-body", { surface: ["[data-palette]"] });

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
