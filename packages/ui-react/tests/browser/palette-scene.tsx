/// <reference types="@vitest/browser-playwright" />
/** The connected chat of the palette's loading tests: `palette-cold-open` and `palette-loading`. */
import { afterAll, afterEach, beforeAll, expect, vi, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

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

export interface Scene {
  ui: BrainUiRoot;
  host: HTMLDivElement;
  socket: FixtureSocket;
  box: HTMLTextAreaElement;
}

/** A connected chat with an unsent draft in its focused message box. */
export async function mount(ctx: TestContext, draft: string, scene: ReactNode): Promise<Scene> {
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

export const PALETTE_KEY = "{Control>}k{/Control}";
export const query = (s: Scene) => s.host.querySelector<HTMLInputElement>("[data-palette] input");
