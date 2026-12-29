import { PROTOCOL_REV } from "@schlessera/brain-ui-sdk/protocol";
import { expect, test, vi } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { installFaultNetwork, type FaultNetwork } from "./offline/fault-network.ts";
import { showHeldMessages } from "./transcript-window.ts";

// A reload that kept the selected session's id and none of its transcript
// (#1328), in the real ChatPage: the welcome screen must not show while the
// next message would go into that session, every dispatch path stays shut
// until its history arrives, and a restoration that fails says so, with
// Retry and New chat. The store, connection and composer are the real ones;
// only the host is scripted.

const OGYGIA = "ogygia-raft";
const HISTORY = [
  { role: "user", content: "Is the raft lashed for the crossing?", toolCalls: [] },
  { role: "assistant", content: "Calypso checked every knot at dawn.", toolCalls: [] },
];
const DRAFT = "Shall we sail tonight?";

interface Scene {
  ui: BrainUiRoot;
  net: FaultNetwork;
  host: HTMLElement;
}

async function scene(
  ctx: { onTestFinished(fn: () => unknown): void },
  width: number,
  paging = false,
  withRestore = false,
): Promise<Scene> {
  const before = { width: innerWidth, height: innerHeight };
  const outer = await commands.formViewport(width, 800);
  await page.viewport(width, 800);
  const net = installFaultNetwork({
    onOpen: (socket) => {
      if (paging)
        socket.deliver({
          type: "server_hello",
          protocolRev: PROTOCOL_REV,
          capabilities: { historyPaging: true, handoffAttachments: true },
        });
    },
    routes: () =>
      Response.json({
        entries: [],
        providers: [],
        backends: {},
        slugs: {},
        models: [],
        sessions: [],
      }),
  });
  const prefix = `ithaca-${crypto.randomUUID()}`;
  const ui = createBrainUiRoot({
    ...(withRestore ? { storagePrefix: prefix } : { storage: null }),
    request: net.request,
  });
  const style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const renderer = createRoot(host);
  ctx.onTestFinished(async () => {
    flushSync(() => renderer.unmount());
    await ui.localWork?.restoring();
    ui.dispose();
    if (withRestore) {
      sessionStorage.removeItem(`brain-ui:work-tab:root:${prefix}`);
      for (const key of Object.keys(localStorage))
        if (key.startsWith(prefix + ":")) localStorage.removeItem(key);
    }
    net.restore();
    host.remove();
    style.remove();
    localStorage.removeItem("brain-ui:notice-client");
    await page.viewport(before.width, before.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  // What a reload leaves: the selected id, an empty buffer, no history.
  ui.stores.chat.getState().setActiveSession(OGYGIA);
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <ChatPage />
      </BrainUiProvider>,
    ),
  );
  ui.connection.connect();
  await expect.poll(() => net.socket()?.readyState).toBe(1);
  net.socket()!.deliver({ type: "status", status: "idle" });
  return { ui, net, host };
}

const field = (s: Scene) => s.host.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
const chatMessages = (s: Scene) =>
  s.net.frames
    .filter((f) => typeof f.data === "string")
    .map((f) => JSON.parse(f.data as string) as { type: string; sessionId?: string; text?: string })
    .filter((f) => f.type === "chat_message");
const resumes = (s: Scene) => s.net.socket()!.frames("session_resume");

/** Every way the composer sends: Enter in the field, and the Send button. */
async function trySend(s: Scene) {
  field(s).focus();
  await userEvent.keyboard("{Enter}");
  const send = s.host.querySelector<HTMLElement>('[data-composer] [aria-label^="Send"]');
  if (send) await userEvent.click(send, { force: true });
}

for (const width of [390, 1280]) {
  test(`${width}: restoring, not welcome, until the history arrives; sending waits, the draft stays`, async (ctx) => {
    const s = await scene(ctx, width);
    expect(resumes(s), "the selected session's history is asked for").toEqual([
      { type: "session_resume", sessionId: OGYGIA, limit: 100, pageId: expect.any(String) },
    ]);
    await expect
      .poll(() => s.host.querySelector('[data-restoration="restoring"]')?.textContent ?? "")
      .toContain("Restoring conversation");
    expect(s.host.querySelector("[data-welcome]"), "the welcome screen is not shown").toBeNull();
    expect(s.host.textContent).not.toContain("What do you need to know?");

    await userEvent.fill(field(s), DRAFT);
    await trySend(s);
    expect(chatMessages(s), "nothing is sent into the unseen session").toEqual([]);
    // A disabled send leaves Enter to the field, as offline does: the words stay.
    expect(field(s).value.trimEnd(), "the draft is kept").toBe(DRAFT);
    expect(s.host.querySelector("[data-composer]")!.textContent, "the composer says why").toContain(
      "restoring this conversation",
    );

    s.net.socket()!.deliver({ type: "session_info", sessionId: OGYGIA, isNew: false });
    s.net.socket()!.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
    s.net.socket()!.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
    await expect.poll(() => s.host.textContent).toContain("Calypso checked every knot at dawn.");
    expect(s.host.querySelector("[data-restoration]")).toBeNull();
    expect(chatMessages(s), "recovery sends nothing by itself").toEqual([]);
    expect(field(s).value.trimEnd()).toBe(DRAFT);

    await trySend(s);
    await expect.poll(() => chatMessages(s)).toHaveLength(1);
    expect(chatMessages(s)[0]).toMatchObject({ text: DRAFT, sessionId: OGYGIA });
  });

  test(`${width}: a failed restoration offers Retry and New chat; New chat starts a conversation without the old id`, async (ctx) => {
    const s = await scene(ctx, width);
    await userEvent.fill(field(s), DRAFT);
    s.net.socket()!.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "transcript unreadable",
      sessionId: OGYGIA,
    });
    await expect
      .poll(() => s.host.querySelector('[data-restoration="failed"]')?.textContent ?? "")
      .toContain("Couldn’t restore this conversation");
    expect(s.host.querySelector("[data-welcome]")).toBeNull();
    expect(s.ui.stores.chat.getState().activeSessionId, "the selection is kept").toBe(OGYGIA);
    await trySend(s);
    expect(chatMessages(s)).toEqual([]);
    expect(field(s).value.trimEnd()).toBe(DRAFT);

    await page.getByRole("button", { name: "Retry" }).click();
    expect(resumes(s), "Retry asks for the history again").toHaveLength(2);
    await expect
      .poll(() => s.host.querySelector("[data-restoration]")?.getAttribute("data-restoration"))
      .toBe("restoring");
    expect(chatMessages(s), "Retry reads only").toEqual([]);

    s.net.socket()!.deliver({
      type: "error",
      code: "SESSION_LOAD_ERROR",
      message: "transcript unreadable",
      sessionId: OGYGIA,
    });
    await expect
      .poll(() => s.host.querySelector("[data-restoration]")?.getAttribute("data-restoration"))
      .toBe("failed");
    await page.getByRole("button", { name: "New chat" }).last().click();
    await expect.poll(() => s.host.querySelector("[data-welcome]")).not.toBeNull();
    expect(s.ui.stores.chat.getState().activeSessionId).toBeNull();
    expect(field(s).value, "a new chat opens its own empty draft").toBe("");

    await userEvent.fill(field(s), "A new voyage plan.");
    await trySend(s);
    await expect.poll(() => chatMessages(s)).toHaveLength(1);
    expect(chatMessages(s)[0]!.text).toBe("A new voyage plan.");
    expect(chatMessages(s)[0], "a new chat's send names no session").not.toHaveProperty(
      "sessionId",
    );

    // History for the abandoned selection arrives late: it takes nothing back.
    s.net.socket()!.deliver({ type: "session_history", sessionId: OGYGIA, messages: HISTORY });
    s.net.socket()!.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
    await new Promise((done) => setTimeout(done, 100));
    expect(s.ui.stores.chat.getState().activeSessionId).toBeNull();
    expect(s.host.textContent).not.toContain("Calypso checked every knot at dawn.");
  });
}

test("390: loading earlier messages keeps a completed image visible and decodable", async (ctx) => {
  const s = await scene(ctx, 390, true);
  const socket = s.net.socket()!;
  const messages = Array.from({ length: 300 }, (_, i) => HISTORY[i % 2]!);
  const header = {
    type: "session_history",
    sessionId: OGYGIA,
    mode: "replace",
    rangeDigest: "a".repeat(64),
  };
  socket.deliver({
    ...header,
    pageId: resumes(s)[0]!.pageId,
    startIndex: 200,
    chunkIndex: 200,
    totalMessages: 300,
    hasMore: true,
    messages: messages.slice(200),
  });
  socket.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)));
  const previewUrl = URL.createObjectURL(png);
  ctx.onTestFinished(() => URL.revokeObjectURL(previewUrl));
  const chat = s.ui.stores.chat.getState();
  chat.addUserMessage(OGYGIA, DRAFT, "typed", [{ previewUrl, mediaType: "image/png" }]);
  chat.startAssistantMessage(OGYGIA, "crossing");
  chat.appendText(OGYGIA, "Wait for dawn.");
  chat.finishAssistantMessage(OGYGIA);
  const preview = () => s.host.querySelector<HTMLImageElement>('img[alt="Attached image"]');
  await expect.poll(() => preview()?.naturalWidth).toBe(1);
  await page.getByRole("button", { name: "Show all for Find" }).click();
  const read = resumes(s).at(-1)!;
  expect(read.beforeIndex).toBe(200);
  socket.deliver({
    ...header,
    pageId: read.pageId,
    startIndex: 0,
    chunkIndex: 0,
    totalMessages: 302,
    hasMore: false,
    messages: [
      ...messages,
      { role: "user", content: DRAFT, attachmentCount: 1, toolCalls: [] },
      { role: "assistant", content: "Wait for dawn.", turnId: "crossing", toolCalls: [] },
    ],
  });
  await expect.poll(() => s.host.textContent).not.toContain("Show all for Find");
  expect(s.ui.stores.chat.getState().buffers[OGYGIA]?.messages).toHaveLength(302);
  expect(preview()?.src).toBe(previewUrl);
  const fresh = new Image();
  fresh.src = previewUrl;
  await fresh.decode();
  expect(fresh.naturalWidth).toBe(1);
});

test("390: a late first page clears the visible timeout and releases the composer", async (ctx) => {
  const s = await scene(ctx, 390, true);
  const sessionId = "aeaea-circe";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    flushSync(() => s.ui.stores.chat.getState().setActiveSession(sessionId));
    flushSync(() => vi.advanceTimersByTime(20_000));
    expect(s.host.querySelector('[data-restoration="failed"]')?.textContent).toContain(
      "Couldn’t restore this conversation",
    );
    vi.advanceTimersByTime(1000);
  } finally {
    vi.useRealTimers();
  }
  await userEvent.fill(field(s), DRAFT);
  await trySend(s);
  expect(chatMessages(s)).toEqual([]);
  const read = resumes(s).at(-1)!;
  expect(read.sessionId).toBe(sessionId);
  s.net.socket()!.deliver({
    type: "session_history",
    sessionId,
    pageId: read.pageId,
    mode: "replace",
    totalMessages: HISTORY.length,
    startIndex: 0,
    chunkIndex: 0,
    hasMore: false,
    messages: HISTORY,
  });
  s.net.socket()!.deliver({ type: "status", sessionId, status: "idle" });
  await expect.poll(() => s.host.textContent).toContain(HISTORY[1]!.content);
  expect(s.host.querySelector("[data-restoration]")).toBeNull();
  expect(chatMessages(s)).toEqual([]);
  expect(field(s).value.trimEnd()).toBe(DRAFT);
  await trySend(s);
  await expect.poll(() => chatMessages(s)).toHaveLength(1);
  expect(chatMessages(s)[0]).toMatchObject({ text: DRAFT, sessionId });
});

function deliverPage(s: Scene, start: number, read = resumes(s).at(-1)!, includeFile = false) {
  const socket = s.net.socket()!;
  socket.deliver({
    type: "session_history",
    sessionId: OGYGIA,
    mode: start === 200 ? "replace" : "prepend",
    pageId: read.pageId,
    startIndex: start,
    chunkIndex: start,
    totalMessages: 300,
    hasMore: start > 0,
    ...(start ? { rangeDigest: "a".repeat(64) } : {}),
    messages: Array.from({ length: 100 }, (_, i) => ({
      ...HISTORY[i % 2]!,
      content: `Crossing ${i + start}`,
      ...(includeFile && start + i === 0 ? { attachmentFiles: [voyage] } : {}),
    })),
  });
  if (start === 200) socket.deliver({ type: "status", sessionId: OGYGIA, status: "idle" });
}

for (const action of ["handoff", "late handoff", "Find"] as const) {
  test(`390: ${action} reaches all 300 messages with one request per page`, async (ctx) => {
    const s = await scene(ctx, 390, true);
    flushSync(() => deliverPage(s, 200));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (action === "Find") {
        const find = page
          .getByRole("button", { name: "Show all for Find" })
          .element() as HTMLElement;
        flushSync(() => find.click());
      } else {
        flushSync(() => s.ui.stores.handoff.getState().open(OGYGIA, "h-ogygia-review-0001"));
      }
      for (const start of [100, 0]) {
        const read = resumes(s).at(-1)!;
        expect(read.beforeIndex).toBe(start + 100);
        if (action !== "handoff") {
          flushSync(() => vi.advanceTimersByTime(20_000));
          expect(s.ui.stores.chat.getState().buffers[OGYGIA]?.historyPage?.status).toBe("failed");
          flushSync(() => vi.advanceTimersByTime(1000));
          expect(resumes(s).at(-1)!.pageId).toBe(read.pageId);
        }
        flushSync(() => deliverPage(s, start));
        expect(s.ui.stores.chat.getState().buffers[OGYGIA]?.messages).toHaveLength(300 - start);
      }
    } finally {
      vi.useRealTimers();
    }
    if (action === "Find") {
      expect(s.host.querySelector('[data-transcript-anchor="0"]')?.textContent).toContain(
        "Crossing 0",
      );
      expect(s.host.textContent).toContain("Crossing 299");
      expect(s.host.textContent).not.toContain("Show all for Find");
    } else {
      const sheet = () => document.querySelector('[role="dialog"]')?.textContent;
      await expect.poll(sheet).toContain("the rest of this chat (300 messages)");
      expect(sheet()).toContain("Answer: Crossing 299");
      expect(sheet()).not.toContain("a running reply");
    }
    expect(resumes(s)).toHaveLength(3);
    expect(s.ui.stores.chat.getState().runStates[OGYGIA]).toBeUndefined();
  });
}

const paint = () =>
  new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

async function revealTail(s: Scene) {
  await showHeldMessages(s.host);
  await paint();
  const scroller = s.host.querySelector("[data-reading-column]")!.parentElement!;
  scroller.scrollTop = 0;
  await paint();
  expect(scroller.scrollTop).toBe(0);
  return scroller;
}

for (const revisit of [false, true]) {
  test(`390: a late manual page keeps the reading position${revisit ? " after scrolling away and back" : ""}`, async (ctx) => {
    const s = await scene(ctx, 390, true);
    flushSync(() => deliverPage(s, 200));
    const scroll = await revealTail(s);
    const top = () =>
      s.host.querySelector('[data-transcript-anchor="200"]')!.getBoundingClientRect().top;
    const before = top();
    const earlier = page
      .getByRole("button", { name: "Show earlier messages" })
      .element() as HTMLElement;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      flushSync(() => earlier.click());
      expect(resumes(s).at(-1)?.beforeIndex).toBe(200);
      flushSync(() => vi.advanceTimersByTime(20_000));
      expect(s.host.textContent).toContain("Retry earlier messages");
      if (revisit) {
        scroll.scrollTop = scroll.scrollHeight;
        await paint();
        scroll.scrollTop = 0;
        await paint();
        expect(Math.abs(top() - before)).toBeLessThan(2);
      }
      flushSync(() => vi.advanceTimersByTime(1000));
      flushSync(() => deliverPage(s, 100));
    } finally {
      vi.useRealTimers();
    }
    await paint();
    expect(s.host.textContent).not.toContain("Retry earlier messages");
    expect(s.host.querySelector('[data-transcript-anchor="160"]')?.textContent ?? "").toContain(
      "Crossing 160",
    );
    expect(Math.abs(top() - before)).toBeLessThan(2);
    expect(resumes(s)).toHaveLength(2);
  });
}

for (const action of ["Show earlier messages", "Show all for Find"]) {
  for (const [delay, back] of [
    [19_000, "scroll"],
    [19_000, "Scroll to latest"],
    [21_000, "scroll"],
    [21_000, "Scroll to latest"],
    [21_000, "Retry and Scroll to latest"],
  ] as const) {
    const retry = back === "Retry and Scroll to latest";
    test(`390: ${back} follows live text during ${action} at ${delay} ms`, async (ctx) => {
      const s = await scene(ctx, 390, true);
      const socket = s.net.socket()!;
      const delta = () =>
        socket.deliver({
          type: "text_delta",
          sessionId: OGYGIA,
          text: "The crew checks the sails before we reach Ithaca. ".repeat(3),
        });
      flushSync(() => deliverPage(s, 200));
      socket.deliver({ type: "status", sessionId: OGYGIA, status: "thinking" });
      delta();
      await paint();
      const scroll = await revealTail(s);
      const gap = () => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
      const top = () =>
        s.host.querySelector('[data-transcript-anchor="200"]')!.getBoundingClientRect().top;
      const before = top();
      const button = page
        .getByRole("button", { name: action, exact: true })
        .element() as HTMLElement;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        flushSync(() => button.click());
        flushSync(() => vi.advanceTimersByTime(delay));
        expect(s.ui.stores.chat.getState().buffers[OGYGIA]?.historyPage?.status).toBe(
          delay < 20_000 ? "loading" : "failed",
        );
        expect(Math.abs(top() - before)).toBeLessThan(2);
      } finally {
        vi.useRealTimers();
      }
      const first = resumes(s).at(-1)!;
      expect(first.beforeIndex).toBe(200);
      delta();
      await paint();
      expect(Math.abs(top() - before)).toBeLessThan(2);
      expect(gap()).toBeGreaterThan(100);
      if (retry) {
        await page.getByRole("button", { name: "Retry earlier messages" }).click();
        expect(resumes(s).at(-1)!.pageId).not.toBe(first.pageId);
      }
      if (back === "scroll") scroll.scrollTop = scroll.scrollHeight;
      else await page.getByRole("button", { name: "Scroll to latest" }).click();
      if (retry) {
        flushSync(() => deliverPage(s, 100, first));
        expect(s.ui.stores.chat.getState().buffers[OGYGIA]?.historyPage?.startIndex).toBe(200);
      }
      await paint();
      await expect.poll(gap).toBeLessThan(1);
      const follow = async () => {
        const height = scroll.scrollHeight;
        delta();
        await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(height + 20);
        await expect.poll(gap).toBeLessThan(1);
      };
      for (let i = 0; i < 6; i++) await follow();
      expect(resumes(s)).toHaveLength(retry ? 3 : 2);
      flushSync(() => deliverPage(s, 100));
      await follow();
      if (action === "Show all for Find") {
        expect(resumes(s).at(-1)?.beforeIndex).toBe(100);
        flushSync(() => deliverPage(s, 0));
        await follow();
        expect(s.host.querySelector('[data-transcript-anchor="0"]')).not.toBeNull();
      }
    });
  }
}

async function restoringPage(ctx: Parameters<typeof scene>[0], late: boolean) {
  const s = await scene(ctx, 390, true, true);
  const work = s.ui.localWork!;
  await work.restoring();
  flushSync(() =>
    work.restore.setState({ scroll: { sessionId: OGYGIA, anchor: "19", offset: 60 } }),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    flushSync(() => deliverPage(s, 200));
    expect(resumes(s).at(-1)?.beforeIndex).toBe(200);
    if (late) flushSync(() => vi.advanceTimersByTime(21_000));
    expect(s.ui.stores.chat.getState().buffers[OGYGIA]?.historyPage?.status).toBe(
      late ? "failed" : "loading",
    );
  } finally {
    vi.useRealTimers();
  }
  await paint();
  // Automatic positioning at the tail must leave the saved target alone.
  expect(work.restore.getState().scroll?.anchor).toBe("19");
  const scroll = s.host.querySelector("[data-reading-column]")!.parentElement!;
  const gap = () => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  const arrive = async () => {
    flushSync(() => deliverPage(s, 100));
    await paint();
    if (resumes(s).at(-1)?.beforeIndex === 100) flushSync(() => deliverPage(s, 0));
    await paint();
  };
  return { s, scroll, gap, arrive, work };
}

for (const late of [false, true]) {
  for (const action of ["wheel", "Scroll to latest", "send", "Chat"] as const) {
    test(`390: ${action} supersedes a saved row ${late ? "after" : "before"} the older page deadline`, async (ctx) => {
      const { s, scroll, gap, arrive, work } = await restoringPage(ctx, late);
      if (action === "send") {
        await userEvent.fill(field(s), DRAFT);
        await trySend(s);
        expect(chatMessages(s)).toHaveLength(1);
      } else {
        if (action === "wheel")
          scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true }));
        scroll.scrollTop = 20;
        await paint();
        if (action === "wheel") scroll.scrollTop = scroll.scrollHeight;
        else if (action === "Chat") s.ui.stores.ui.getState().pressDestination("chat");
        else await page.getByRole("button", { name: action }).click();
      }
      // Let the browser deliver the scroll event before starting a turn.
      await paint();
      await expect.poll(gap).toBeLessThan(1);
      const socket = s.net.socket()!;
      socket.deliver({ type: "status", sessionId: OGYGIA, status: "thinking" });
      const stream = () =>
        socket.deliver({
          type: "text_delta",
          sessionId: OGYGIA,
          text: "The crew checks the sails before we reach Ithaca. ".repeat(5),
        });
      stream();
      await paint();
      await expect.poll(gap).toBeLessThan(1);
      await arrive();
      await expect.poll(gap).toBeLessThan(1);
      const height = scroll.scrollHeight;
      stream();
      await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(height + 20);
      await expect.poll(gap).toBeLessThan(1);
      expect(work.restore.getState().scroll).toBeNull();
      expect(resumes(s)).toHaveLength(2);
    });
  }
}

for (const type of ["keydown", "touchstart", "pointerdown"]) {
  test(`390: ${type} keeps the reader's new position through a late prepend`, async (ctx) => {
    const { s, scroll, gap, arrive } = await restoringPage(ctx, true);
    scroll.dispatchEvent(
      type === "keydown"
        ? new KeyboardEvent(type, { key: "PageUp", bubbles: true })
        : new Event(type, { bubbles: true }),
    );
    scroll.scrollTop = 160;
    await paint();
    const top = () =>
      s.host.querySelector('[data-transcript-anchor="295"]')!.getBoundingClientRect().top;
    const before = top();
    expect(gap()).toBeGreaterThan(100);
    await arrive();
    expect(Math.abs(top() - before)).toBeLessThan(2);
    expect(resumes(s)).toHaveLength(2);
  });
}

test("390: without input the late saved row restores, then pressing Chat ends the hold", async (ctx) => {
  const { s, scroll, gap, arrive } = await restoringPage(ctx, true);
  await arrive();
  const top = () =>
    s.host.querySelector('[data-transcript-anchor="19"]')!.getBoundingClientRect().top -
    scroll.getBoundingClientRect().top;
  await expect.poll(() => Math.abs(top() - 60)).toBeLessThan(2);
  expect(resumes(s)).toHaveLength(3);
  s.ui.stores.ui.getState().pressDestination("chat");
  await paint();
  await paint();
  expect(gap()).toBeLessThan(1);
});

test("390: input cannot consume another session's pending position", async (ctx) => {
  const { scroll, work } = await restoringPage(ctx, false);
  const other = { sessionId: "ithaca", anchor: "19", offset: 60 };
  flushSync(() => work.restore.setState({ scroll: other }));
  scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
  await paint();
  expect(work.restore.getState().scroll).toEqual(other);
});

test("390: activating Show earlier without leaving the bottom keeps following", async (ctx) => {
  const s = await scene(ctx, 390, true);
  flushSync(() => deliverPage(s, 200));
  await showHeldMessages(s.host);
  await paint();
  const scroll = s.host.querySelector("[data-reading-column]")!.parentElement!;
  const gap = () => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  scroll.scrollTop = scroll.scrollHeight;
  await paint();
  expect(gap()).toBeLessThan(1);
  // Activate the control without the pointer moving the viewport to it.
  const button = page
    .getByRole("button", { name: "Show earlier messages", exact: true })
    .element() as HTMLElement;
  flushSync(() => button.click());
  expect(resumes(s).at(-1)?.beforeIndex).toBe(200);
  const height = scroll.scrollHeight;
  flushSync(() => s.ui.stores.chat.getState().addUserMessage(OGYGIA, DRAFT));
  await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(height + 20);
  await expect.poll(gap).toBeLessThan(1);
});

test("390: leaving a loading chat retires its own saved target", async (ctx) => {
  const { s, work } = await restoringPage(ctx, false);
  flushSync(() => s.ui.stores.chat.getState().setActiveSession("ithaca"));
  expect(work.restore.getState().scroll).toBeNull();
});

test("390: pressing Chat wins even if the outstanding page times out and then arrives", async (ctx) => {
  const s = await scene(ctx, 390, true, true);
  const work = s.ui.localWork!;
  await work.restoring();
  flushSync(() =>
    work.restore.setState({ scroll: { sessionId: OGYGIA, anchor: "19", offset: 60 } }),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    flushSync(() => deliverPage(s, 200));
    expect(resumes(s).at(-1)?.beforeIndex).toBe(200);
    flushSync(() => s.ui.stores.ui.getState().pressDestination("chat"));
    flushSync(() => vi.advanceTimersByTime(21_000));
    expect(s.ui.stores.chat.getState().buffers[OGYGIA]?.historyPage?.status).toBe("failed");
  } finally {
    vi.useRealTimers();
  }
  flushSync(() => deliverPage(s, 100));
  await paint();
  expect(resumes(s)).toHaveLength(2);
  expect(work.restore.getState().scroll).toBeNull();
});

const voyage = {
  fileId: "11111111-1111-4111-8111-111111111111",
  name: "ithaca-voyage.docx",
  path: ".brain-ui/attachments/11111111-1111-4111-8111-111111111111/ithaca-voyage.docx",
  mediaType: "application/octet-stream",
  bytes: 18000,
  sha256: "a".repeat(64),
  kind: "archive",
  reader: "none",
};

for (const failure of ["SESSION_LOAD_ERROR", "timeout", "timeout with late reply"] as const) {
  test(`390: handoff recovers in place after a prior ${failure}`, async (ctx) => {
    const s = await scene(ctx, 390, true);
    const socket = s.net.socket()!;
    flushSync(() => deliverPage(s, 200));
    await revealTail(s);
    s.ui.stores.provider.setState({
      available: [
        { id: "claude", label: "Claude", backendId: "claude" },
        { id: "codex", label: "Codex", backendId: "pi" },
      ],
      backends: {
        claude: {
          id: "claude",
          capabilities: { concurrentSessions: true, followUp: false, autonomous: true },
        },
        pi: {
          id: "pi",
          capabilities: { concurrentSessions: true, followUp: true, autonomous: false },
        },
      },
      pinnedId: "claude",
      loaded: true,
    });
    s.ui.stores.chat.getState().setSessionBackend(OGYGIA, "claude");
    const earlier = page
      .getByRole("button", { name: "Show earlier messages" })
      .element() as HTMLElement;
    const refuse = () =>
      socket.deliver({
        type: "error",
        sessionId: OGYGIA,
        code: "SESSION_LOAD_ERROR",
        message: "Could not read",
      });
    const status = () => s.ui.stores.chat.getState().buffers[OGYGIA]?.historyPage?.status;
    const dialog = page.getByRole("dialog");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      flushSync(() => earlier.click());
      if (failure === "SESSION_LOAD_ERROR") flushSync(refuse);
      else flushSync(() => vi.advanceTimersByTime(21_000));
      expect(status()).toBe("failed");
      flushSync(() => s.ui.stores.handoff.getState().open(OGYGIA, "h-ogygia-review-0001"));
      await paint();
      flushSync(() => vi.advanceTimersByTime(60_000));
    } finally {
      vi.useRealTimers();
    }
    await expect.element(dialog).toBeVisible();
    const sheet = dialog.element();
    expect(resumes(s)).toHaveLength(2);
    const original = resumes(s)[1]!;
    expect(original.beforeIndex).toBe(200);
    const retry = dialog.getByRole("button", { name: "Retry earlier messages" });
    const start = dialog.getByRole("button", { name: /Start new chat on/ });
    const draft = sheet.querySelector("textarea")!;
    expect(draft.value).toBe("");
    const edit = failure !== "timeout";
    if (edit) await userEvent.fill(draft, DRAFT);
    expect.soft(sheet.textContent).not.toContain("the rest of this chat (0 messages)");
    expect.soft(start.element().getAttribute("aria-disabled")).toBe("true");
    expect(sheet.textContent).toContain("Retry earlier messages");
    if (failure !== "timeout with late reply") {
      await retry.click();
      expect(status()).toBe("loading");
      expect(resumes(s)).toHaveLength(3);
      expect(resumes(s)[2]!.beforeIndex).toBe(200);
      expect(resumes(s)[2]!.pageId).not.toBe(original.pageId);
      flushSync(() => deliverPage(s, 100, original));
      expect(status()).toBe("loading");
      flushSync(refuse);
      await paint();
      expect(status()).toBe("failed");
      expect(resumes(s)).toHaveLength(3);
      await retry.click();
      expect(resumes(s)).toHaveLength(4);
    }
    const before = resumes(s).length;
    flushSync(() => deliverPage(s, 100));
    expect(resumes(s)).toHaveLength(before + 1);
    expect(resumes(s).at(-1)?.beforeIndex).toBe(100);
    expect(start.element().getAttribute("aria-disabled")).toBe("true");
    flushSync(() => deliverPage(s, 0, resumes(s).at(-1)!, true));
    await expect.poll(() => sheet.textContent).toContain("the rest of this chat (300 messages)");
    expect(resumes(s)).toHaveLength(before + 1);
    expect(sheet.textContent).not.toContain("Retry earlier messages");
    expect(dialog.getByRole("checkbox").element().textContent).toContain(voyage.name);
    if (!edit) {
      expect(draft.value).toContain("Answer: Crossing 299");
      expect(socket.frames("handoff_prepare")).toMatchObject([
        { sourceSessionId: OGYGIA, turns: 150 },
      ]);
      return;
    }
    expect(draft.value).toBe(DRAFT);
    expect(socket.frames("handoff_prepare")).toHaveLength(0);
    await dialog.getByRole("button", { name: "Keep mine" }).click();
    await start.click();
    expect(socket.frames("chat_message")).toMatchObject([
      {
        text: DRAFT,
        source: "handoff",
        handoff: {
          sourceSessionId: OGYGIA,
          attachmentRefs: [{ kind: "attachment", fileId: voyage.fileId }],
        },
      },
    ]);
  });
}
