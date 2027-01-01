import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";

/**
 * Pending follow-ups in the real ChatPage (#1002): a message sent while the
 * session is busy waits as a pill in the right half above the composer, not in
 * the transcript; a reload rebuilds the pill from the host's report; and when
 * the agent takes it, the pill goes and the message enters the chat once.
 * Only the transport is a fixture: the host's frames are delivered over it.
 */
class FixtureSocket {
  static last: FixtureSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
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
  frames(type: string) {
    return this.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === type);
  }
}

let renderer: Root | undefined;
let ui: BrainUiRoot | undefined;
let host: HTMLDivElement | undefined;
let style: HTMLStyleElement | undefined;
let outerBefore: { width: number; height: number } | undefined;
let frameBefore: { width: number; height: number } | undefined;

beforeEach(() => {
  vi.stubGlobal("WebSocket", FixtureSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        entries: [],
        providers: [],
        backends: {},
        slugs: {},
        models: [],
        sessions: [],
        drafts: [],
      }),
    ),
  );
});

afterEach(async () => {
  unmount();
  style?.remove();
  style = undefined;
  vi.unstubAllGlobals();
  if (frameBefore) await page.viewport(frameBefore.width, frameBefore.height);
  if (outerBefore) await commands.formViewport(outerBefore.width - 100, outerBefore.height - 120);
});

function unmount() {
  if (renderer) flushSync(() => renderer!.unmount());
  ui?.dispose();
  host?.remove();
  renderer = undefined;
  ui = undefined;
  host = undefined;
}

const S = "sess-ithaca";
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Open the app on a session whose answer is still streaming. */
async function open(width: number, height: number, theme: string, capabilities: object = {}) {
  if (!frameBefore) {
    frameBefore = { width: window.innerWidth, height: window.innerHeight };
    outerBefore = await commands.formViewport(width, height);
  } else await commands.formViewport(width, height);
  await page.viewport(width, height);
  document.documentElement.dataset.theme = theme;
  if (!style) {
    style = document.createElement("style");
    style.textContent = await commands.formConsumerStyles();
    document.head.append(style);
  }
  host = document.createElement("div");
  host.style.cssText = `position:fixed;inset:0;display:flex;flex-direction:column;width:${width}px;height:${height}px`;
  document.body.append(host);
  ui = createBrainUiRoot({ storage: null });
  ui.stores.chat.getState().setActiveSession(S);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={ui}>
        <ChatPage />
      </BrainUiProvider>,
    ),
  );
  ui.connection.connect();
  const socket = FixtureSocket.last!;
  flushSync(() => socket.open());
  socket.deliver({
    type: "server_hello",
    protocolRev: 5,
    capabilities: { chatRequestAck: true, followUpQueue: true, ...capabilities },
  });
  socket.deliver({ type: "session_info", sessionId: S, isNew: false });
  socket.deliver({
    type: "session_history",
    sessionId: S,
    messages: [{ role: "user", content: "Chart the way home to Ithaca", toolCalls: [] }],
  });
  socket.deliver({ type: "status", sessionId: S, status: "thinking", turnId: "turn-1" });
  socket.deliver({
    type: "text_delta",
    sessionId: S,
    turnId: "turn-1",
    text: "Plotting the course past the Sirens",
  });
  await nextFrame();
  return socket;
}

const right = () => host!.querySelector<HTMLElement>('[data-row-half="right"]')!;
const left = () => host!.querySelector<HTMLElement>('[data-row-half="left"]')!;
const pills = () => [
  ...host!.querySelectorAll<HTMLElement>('[data-pending-follow-ups] [data-pill][role="button"]'),
];
const transcript = () => host!.querySelector<HTMLElement>("[data-reading-column]") ?? host!;
const composer = () => host!.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;

async function send(socket: FixtureSocket, text: string) {
  await userEvent.click(composer());
  await userEvent.fill(composer(), text);
  await userEvent.keyboard("{Enter}");
  await nextFrame();
  return socket.frames("chat_message").at(-1)!;
}

for (const [width, height] of [
  [320, 640],
  [1280, 800],
] as const) {
  for (const theme of ["dark", "light"]) {
    test(`${width}, ${theme}: two follow-ups wait as pills, survive a reload, and each enters the chat once`, async () => {
      let socket = await open(width, height, theme);
      const first = await send(socket, "Ask Aeolus about the west wind");
      expect(first.requestId, "the composer correlates its send").toBeTruthy();
      expect(pills(), "shown at once, before the host answers").toHaveLength(1);
      socket.deliver({
        type: "status",
        sessionId: S,
        status: "queued",
        requestId: first.requestId,
      });
      const winds = { id: "fu-winds", requestId: first.requestId, text: first.text, queuedAt: 1 };
      socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds] });
      const second = await send(socket, "Keep the bag of winds shut until we sight Ithaca");
      socket.deliver({
        type: "status",
        sessionId: S,
        status: "queued",
        requestId: second.requestId,
      });
      const bag = { id: "fu-bag", requestId: second.requestId, text: second.text, queuedAt: 2 };
      socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
      await nextFrame();

      // Two pills in the right half, oldest on top; neither is in the chat.
      expect(pills().map((p) => p.getAttribute("aria-label"))).toEqual([
        "Pending follow-up 1 of 2: Ask Aeolus about the west…. Not yet received by the agent.",
        "Pending follow-up 2 of 2: Keep the bag of winds…. Not yet received by the agent.",
      ]);
      const half = right().getBoundingClientRect();
      for (const pill of pills()) {
        const r = pill.getBoundingClientRect();
        expect(r.height).toBe(44);
        expect(r.left).toBeGreaterThanOrEqual(half.left);
        expect(r.right).toBeLessThanOrEqual(half.right + 0.5);
      }
      expect(half.left - left().getBoundingClientRect().right, "gutter").toBeGreaterThanOrEqual(8);
      expect(
        pills()[0]!.getBoundingClientRect().bottom,
        "the row sits on the composer",
      ).toBeLessThanOrEqual(composer().getBoundingClientRect().top);
      expect(transcript().textContent).not.toContain("Ask Aeolus");
      expect(composer().value, "the accepted draft is cleared").toBe("");

      // Reload: a new app on the same host, which re-reports the queue.
      unmount();
      socket = await open(width, height, theme);
      expect(pills(), "nothing is guessed before the host reports").toHaveLength(0);
      socket.deliver({ type: "session_queue", sessionId: S, followUps: [winds, bag] });
      await nextFrame();
      expect(pills()).toHaveLength(2);
      expect(transcript().textContent).not.toContain("Ask Aeolus");

      // The host's few-word label (#1004) arrives as a change to the queue
      // and replaces the start of the text in that pill alone.
      socket.deliver({
        type: "session_queue",
        sessionId: S,
        followUps: [{ ...winds, label: "West wind" }, bag],
      });
      await nextFrame();
      expect(pills().map((p) => p.getAttribute("aria-label"))).toEqual([
        "Pending follow-up 1 of 2: West wind. Not yet received by the agent.",
        "Pending follow-up 2 of 2: Keep the bag of winds…. Not yet received by the agent.",
      ]);
      expect(pills()[0]!.textContent).toContain("West wind");
      expect(pills()[0]!.getBoundingClientRect().height).toBe(44);

      // Hovering a pill shows its full text above it, inside the right half.
      await userEvent.hover(pills()[1]!);
      const full = host!.querySelector<HTMLElement>("[data-follow-up-text]:not([hidden])")!;
      expect(full.textContent).toBe(bag.text);
      const box = full.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(right().getBoundingClientRect().left - 0.5);
      expect(box.bottom).toBeLessThanOrEqual(pills()[1]!.getBoundingClientRect().top);
      await userEvent.unhover(pills()[1]!);

      // The agent takes the first: its pill goes and it enters the chat once.
      socket.deliver({
        type: "result",
        sessionId: S,
        turnId: "turn-1",
        outcome: "success",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
      socket.deliver({
        type: "session_queue",
        sessionId: S,
        followUps: [bag],
        started: { ...winds, turnId: "turn-2" },
      });
      socket.deliver({
        type: "session_info",
        sessionId: S,
        isNew: false,
        turnId: "turn-2",
        requestId: first.requestId,
      });
      socket.deliver({
        type: "text_delta",
        sessionId: S,
        turnId: "turn-2",
        text: "The west wind holds",
      });
      await nextFrame();
      expect(pills()).toHaveLength(1);
      const text = transcript().textContent!;
      expect(text.split("Ask Aeolus about the west wind").length - 1, "exactly once").toBe(1);
      expect(text, "the preceding answer is still rendered").toContain(
        "Plotting the course past the Sirens",
      );
      expect(text.indexOf("Plotting the course"), "after the turn it waited for").toBeLessThan(
        text.indexOf("Ask Aeolus"),
      );
      expect(document.querySelector("[data-pending-live]")!.textContent).toBe(
        "Follow-up sent to the agent",
      );

      // Then the second.
      socket.deliver({
        type: "result",
        sessionId: S,
        turnId: "turn-2",
        outcome: "success",
        isError: false,
        durationMs: 1,
        numTurns: 1,
      });
      socket.deliver({
        type: "session_queue",
        sessionId: S,
        followUps: [],
        started: { ...bag, turnId: "turn-3" },
      });
      await nextFrame();
      expect(pills()).toHaveLength(0);
      expect(
        host!.querySelector<HTMLElement>("[data-composer-row]")!.getBoundingClientRect().height,
        "the empty row is absent",
      ).toBe(0);
      expect(transcript().textContent!.split("Keep the bag of winds shut").length - 1).toBe(1);
    });
  }
}

// ── Deleting a pending follow-up (#6568) ────────────────────────────────────

const winds = { id: "fu-winds", text: "Ask Aeolus about the west wind", queuedAt: 1 };
const bag = { id: "fu-bag", text: "Keep the bag of winds shut until we sight Ithaca", queuedAt: 2 };
const oars = { id: "fu-oars", text: "Count the oars once more", queuedAt: 3 };
const sheet = () => document.querySelector<HTMLElement>("[data-pending-sheet]");
const rows = () => [
  ...document.querySelectorAll<HTMLElement>("[data-pending-sheet] [data-pending-row]"),
];
const remove = (n: number, of: number) =>
  document.querySelector<HTMLElement>(
    `[data-pending-sheet] button[aria-label^="Delete pending follow-up ${n} of ${of}: "]`,
  )!;
const texts = () => rows().map((row) => row.querySelector(".bk-pending-full")!.textContent);
const withdrawn = (entry: { id: string }) => ({ dropped: [{ id: entry.id, reason: "withdrawn" }] });
const refusal = (entry: { id: string }) => ({
  type: "follow_up_refused",
  sessionId: S,
  followUpId: entry.id,
  action: "withdraw",
  code: "started",
  message: "Its turn has already started.",
});

for (const [width, height] of [
  [320, 640],
  [900, 800],
] as const) {
  const deleting = async () => {
    // A pointer left on a pill by the test before keeps that pill's text open over the others.
    await commands.parkPointer();
    return open(width, height, "dark", { followUpActions: true });
  };
  const report = async (socket: FixtureSocket, followUps: object[], change: object = {}) => {
    socket.deliver({ type: "session_queue", sessionId: S, followUps, ...change });
    await nextFrame();
  };

  for (const [count, queue, target] of [
    ["the only follow-up", [winds], winds],
    ["the second of two", [winds, bag], bag],
    ["the middle one of three", [winds, bag, oars], bag],
  ] as const) {
    test(`${width}: ${count} can be deleted from its list, and a reload does not bring it back`, async () => {
      const socket = await deleting();
      await report(socket, [...queue]);
      const place = (queue as readonly object[]).indexOf(target);
      const left = queue.filter((entry) => entry !== target);
      const summary = host!.querySelector<HTMLElement>("[data-pending-summary]");
      expect(summary !== null, "a summary only from three on").toBe(queue.length > 2);
      await userEvent.click(summary ?? pills()[place]!);
      await expect.poll(rows).toHaveLength(queue.length);
      expect(texts()).toEqual(queue.map((entry) => entry.text));

      const button = remove(place + 1, queue.length);
      const box = button.getBoundingClientRect();
      expect([box.width, box.height], "44px target").toEqual([44, 44]);
      const row = rows()[place]!.getBoundingClientRect();
      expect(box.right).toBeLessThanOrEqual(row.right);
      expect(
        document.elementFromPoint(box.left + 2, box.top + 2)?.closest("button"),
        "nothing covers its corner",
      ).toBe(button);
      expect(document.documentElement.scrollWidth, "no sideways scroll").toBeLessThanOrEqual(width);

      await userEvent.click(button);
      expect(socket.frames("follow_up_withdraw")).toEqual([
        { type: "follow_up_withdraw", sessionId: S, followUpId: target.id },
      ]);
      await nextFrame();
      expect(texts(), "the host has the last word").toHaveLength(queue.length);
      expect(rows()[place]!.textContent).toContain("Deleting…");

      const order: string[] = [];
      const watch = new MutationObserver((records) => {
        for (const { target: at, addedNodes, removedNodes } of records) {
          const gone = [...removedNodes].filter((node) => node instanceof HTMLElement);
          if (gone.some((node) => node.matches("dialog") || node.querySelector("dialog")))
            order.push("list closed");
          if (addedNodes.length && (at as HTMLElement).matches("[data-pending-live]"))
            order.push("said");
        }
      });
      watch.observe(document.body, { childList: true, subtree: true });
      await report(socket, left, withdrawn(target));
      if (left.length) {
        await expect.poll(texts).toEqual(left.map((entry) => entry.text));
        expect(document.activeElement, "the row that took its place").toBe(
          rows()[Math.min(place, left.length - 1)],
        );
        expect(document.querySelector("[data-pending-sheet-live]")!.textContent).toBe(
          "Follow-up deleted",
        );
      } else {
        await expect.poll(sheet, { message: "an empty list closes" }).toBeNull();
        // Drawn after the list has gone, so it is not there yet in the same frame.
        await expect
          .poll(() => document.querySelector("[data-pending-live]")!.textContent)
          .toBe("Follow-up deleted");
        expect(pills()).toHaveLength(0);
        expect(order, "said once the page can be heard again").toEqual(["list closed", "said"]);
        const around = host!.querySelector<HTMLElement>("[data-composer-row]")!.parentElement;
        await expect
          .poll(() => document.activeElement, { message: "the row the pill was in" })
          .toBe(around);
      }
      watch.disconnect();
      expect(transcript().textContent).not.toContain(target.text);

      unmount();
      await report(await deleting(), left);
      expect(pills()).toHaveLength(left.length);
      expect(host!.textContent).not.toContain(target.text);
    });
  }

  test(`${width}: a deletion the agent was faster than is refused in the open list, and said there`, async () => {
    const socket = await deleting();
    await report(socket, [winds, bag]);
    await userEvent.click(pills()[0]!);
    await expect.poll(rows).toHaveLength(2);
    await userEvent.click(remove(1, 2));
    await report(socket, [bag], { started: { ...winds, turnId: "turn-2" } });
    socket.deliver(refusal(winds));
    const words = `“${"Ask Aeolus about the west…"}” was not deleted. Its turn has already started.`;
    const notice = () => document.querySelector<HTMLElement>("[data-pending-notice]");
    await expect.poll(() => notice()?.textContent).toContain(words);
    expect(document.querySelector("[data-pending-sheet-live]")!.textContent).toBe(words);
    expect(texts()).toEqual([bag.text]);
    expect(notice()!.getBoundingClientRect().bottom, "above the list").toBeLessThanOrEqual(
      rows()[0]!.getBoundingClientRect().top,
    );
    expect(transcript().textContent!.split(winds.text).length - 1, "in the chat once").toBe(1);

    // Closing the list that showed it is reading it.
    await userEvent.keyboard("{Escape}");
    await expect.poll(sheet).toBeNull();
    await nextFrame();
    expect(host!.querySelector("[data-follow-up-notice]")).toBeNull();
  });

  test(`${width}: a refusal after the list closed is shown above the row until dismissed`, async () => {
    const socket = await deleting();
    await report(socket, [winds]);
    await userEvent.click(pills()[0]!);
    await expect.poll(rows).toHaveLength(1);
    await userEvent.click(remove(1, 1));
    await userEvent.keyboard("{Escape}");
    await expect.poll(sheet).toBeNull();
    await report(socket, [], { started: { ...winds, turnId: "turn-2" } });
    socket.deliver(refusal(winds));
    const notice = () => host!.querySelector<HTMLElement>("[data-follow-up-notice]");
    await expect.poll(() => notice()?.textContent).toContain("was not deleted");
    expect(document.querySelector("[data-pending-live]")!.textContent).toContain("was not deleted");
    const box = notice()!.getBoundingClientRect();
    expect(box.bottom).toBeLessThanOrEqual(composer().getBoundingClientRect().top);
    const row = host!.querySelector<HTMLElement>("[data-composer-row]")!.parentElement!;
    expect(box.width, "no wider than the row's own column").toBeLessThanOrEqual(720);
    expect(box.left + box.right, "centred on it").toBeCloseTo(
      row.getBoundingClientRect().left + row.getBoundingClientRect().right,
      0,
    );
    const before = document.activeElement;
    await userEvent.click(notice()!.querySelector<HTMLElement>('button, [role="button"]')!);
    await expect.poll(notice).toBeNull();
    expect(document.activeElement, "focus moved on, not lost").not.toBe(document.body);
    expect(document.activeElement, "and no soft keyboard").not.toBe(composer());
    expect(before).not.toBeNull();
  });

  test(`${width}: a host that cannot delete keeps the read-only pills`, async () => {
    const socket = await open(width, height, "dark");
    await report(socket, [winds, bag, oars]);
    expect(pills()[0]!.getAttribute("aria-label")).not.toContain("Open list.");
    await userEvent.click(pills()[0]!);
    await nextFrame();
    expect(sheet()).toBeNull();
    await userEvent.click(host!.querySelector<HTMLElement>("[data-pending-summary]")!);
    await expect.poll(rows).toHaveLength(3);
    expect(sheet()!.querySelectorAll("button")).toHaveLength(0);
  });
}

// ── Editing a pending follow-up (#6571) ─────────────────────────────────────

const field = () => document.querySelector<HTMLTextAreaElement>(".bk-pending-input");
const action = (name: string) =>
  [
    ...document.querySelectorAll<HTMLElement>('[data-pending-edit] :is(button, [role="button"])'),
  ].find((el) => el.textContent === name || el.getAttribute("aria-label")?.startsWith(name))!;
const change = (n: number, of: number) =>
  document.querySelector<HTMLElement>(
    `[data-pending-sheet] button[aria-label^="Edit pending follow-up ${n} of ${of}: "]`,
  )!;
const box = (el: Element) => el.getBoundingClientRect();
const onTop = (el: HTMLElement) => {
  const at = box(el);
  return el.contains(document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2));
};

/** A visual viewport a soft keyboard takes `keyboard` px of. No platform reports one to a test. */
function softKeyboard() {
  const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
  let keyboard = 0;
  const listeners = new Set<() => void>();
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    get: () => ({
      height: window.innerHeight - keyboard,
      width: window.innerWidth,
      scale: 1,
      offsetTop: 0,
      addEventListener: (_: string, heard: () => void) => listeners.add(heard),
      removeEventListener: (_: string, heard: () => void) => listeners.delete(heard),
    }),
  });
  return {
    set(px: number) {
      keyboard = px;
      flushSync(() => listeners.forEach((heard) => heard()));
    },
    restore() {
      if (original) Object.defineProperty(window, "visualViewport", original);
      else delete (window as { visualViewport?: unknown }).visualViewport;
    },
  };
}

for (const [width, height] of [
  [320, 640],
  [900, 800],
] as const) {
  const editable = (entry: object) => ({ ...entry, editable: true });
  /** The app with `followUps` waiting, each of which may be edited. */
  const editing = async (followUps: object[]) => {
    await commands.parkPointer();
    const socket = await open(width, height, "dark", { followUpActions: true });
    const report = async (entries: object[], more: object = {}) => {
      socket.deliver({ type: "session_queue", sessionId: S, followUps: entries, ...more });
      await nextFrame();
    };
    await report(followUps.map(editable));
    return { socket, report };
  };

  test(`${width}: a follow-up's text is edited in its row and saved, and the row has the focus again`, async () => {
    const { socket, report } = await editing([winds, bag]);
    await userEvent.click(pills()[1]!);
    await expect.poll(rows).toHaveLength(2);
    const [pencil, bin] = [change(2, 2), remove(2, 2)];
    for (const control of [pencil, bin]) {
      expect([box(control).width, box(control).height], "44px target").toEqual([44, 44]);
      expect(onTop(control), "nothing covers it").toBe(true);
    }
    expect(box(pencil).right, "two targets, side by side").toBeLessThanOrEqual(box(bin).left);

    await userEvent.click(pencil);
    await expect.poll(() => document.activeElement).toBe(field());
    expect(field()!.value).toBe(bag.text);
    expect(field()!.selectionStart, "the caret at the end").toBe(bag.text.length);
    expect(socket.frames("follow_up_hold"), "the host is told at once").toEqual([
      expect.objectContaining({ sessionId: S, followUpId: bag.id }),
    ]);
    for (const name of ["Delete", "Cancel", "Save"]) {
      const at = box(action(name));
      expect(Math.min(at.width, at.height), `${name}: 44px target`).toBeGreaterThanOrEqual(44);
      expect(onTop(action(name)), `${name}: nothing covers it`).toBe(true);
      expect(at.right).toBeLessThanOrEqual(width);
    }
    expect(sheet()!.scrollWidth, "nothing runs off sideways").toBeLessThanOrEqual(
      sheet()!.clientWidth,
    );

    await userEvent.keyboard(". Tie it twice.");
    const text = `${bag.text}. Tie it twice.`;
    await userEvent.click(action("Save"));
    const [asked] = socket.frames("follow_up_replace");
    expect(asked).toMatchObject({ sessionId: S, followUpId: bag.id, textVersion: 0, text });
    expect(rows()[1]!.textContent, "the host has the last word").toContain("Saving…");
    await report([editable(winds), editable({ ...bag, text, textVersion: 1 })], {
      edited: { id: bag.id, editId: asked.editId },
    });
    await expect.poll(texts).toEqual([winds.text, text]);
    expect(document.activeElement).toBe(rows()[1]);
    expect(document.querySelector("[data-pending-sheet-live]")!.textContent).toBe(
      "Follow-up changed",
    );
    expect(transcript().textContent, "it is still pending").not.toContain("Tie it twice.");
  });

  test(`${width}: by keyboard alone a follow-up is opened, edited, given up, edited again and saved`, async () => {
    const { socket, report } = await editing([winds]);
    pills()[0]!.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(rows).toHaveLength(1);
    await expect.poll(() => document.activeElement).toBe(rows()[0]);
    const edit = async () => {
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).toBe(change(1, 1));
      await userEvent.keyboard("{Enter}");
      await expect.poll(() => document.activeElement).toBe(field());
      await userEvent.keyboard("s");
    };
    await edit();
    for (const name of ["Delete", "Cancel"]) {
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement, name).toBe(action(name));
    }
    await userEvent.keyboard("{Enter}");
    await expect.poll(field).toBeNull();
    expect(texts()).toEqual([winds.text]);
    expect(document.activeElement).toBe(rows()[0]);
    expect(socket.frames("follow_up_release")).toHaveLength(1);

    await edit();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    const [asked] = socket.frames("follow_up_replace");
    expect(asked.text).toBe(`${winds.text}s`);
    await report([editable({ ...winds, text: asked.text, textVersion: 1 })], {
      edited: { id: winds.id, editId: asked.editId },
    });
    await expect.poll(() => document.activeElement).toBe(rows()[0]);
    expect(texts()).toEqual([asked.text]);
  });

  test(`${width}: the text and its controls stay above a soft keyboard`, async (ctx) => {
    const keyboard = softKeyboard();
    ctx.onTestFinished(() => keyboard.restore());
    const long = { ...oars, text: "Count the oars once more. ".repeat(60).trim() };
    await editing([winds, bag, long]);
    await userEvent.click(host!.querySelector<HTMLElement>("[data-pending-summary]")!);
    await expect.poll(rows).toHaveLength(3);
    await userEvent.click(change(3, 3));
    await expect.poll(() => document.activeElement).toBe(field());
    keyboard.set(300);
    const top = height - 300;
    await expect
      .poll(() => box(action("Save")).bottom, { message: "Save is above it" })
      .toBeLessThanOrEqual(top);
    for (const el of [field()!, action("Cancel"), action("Save")]) {
      expect(box(el).top, "and inside the screen").toBeGreaterThanOrEqual(0);
      expect(onTop(el), "and nothing covers it").toBe(true);
    }
    expect(box(field()!).height, "room for two lines").toBeGreaterThanOrEqual(40);
    keyboard.set(0);
    await expect
      .poll(() => box(sheet()!).bottom, { message: "it comes down again" })
      .toBeGreaterThan(top);
  });

  test(`${width}: closing the list keeps what was typed, and a follow-up that started leaves its text`, async () => {
    const { report } = await editing([winds]);
    await userEvent.click(pills()[0]!);
    await expect.poll(rows).toHaveLength(1);
    await userEvent.click(change(1, 1));
    await expect.poll(() => document.activeElement).toBe(field());
    await userEvent.keyboard(", and the south wind");
    await userEvent.keyboard("{Escape}");
    await expect.poll(sheet).toBeNull();
    expect(pills()[0]!.textContent).toContain("unsaved");
    expect(box(pills()[0]!).height).toBe(44);

    await report([], { started: { ...winds, turnId: "turn-2" } });
    expect(pills().map((pill) => pill.getAttribute("aria-label"))).toEqual([
      "Unsaved edit. Your change was not saved. Its turn has already started. Open list.",
    ]);
    await userEvent.click(pills()[0]!);
    await expect.poll(() => field()?.value).toBe(`${winds.text}, and the south wind`);
    await userEvent.click(action("Move to composer"));
    await expect.poll(sheet).toBeNull();
    await expect.poll(() => composer().value).toBe(`${winds.text}, and the south wind`);
    await expect.poll(() => document.activeElement, { message: "ready to send" }).toBe(composer());
    expect(pills()).toHaveLength(0);
  });

  test(`${width}: while the queue waits for an edit made elsewhere, a new message joins it`, async () => {
    const { socket, report } = await editing([winds]);
    socket.deliver({
      type: "result",
      sessionId: S,
      turnId: "turn-1",
      outcome: "success",
      isError: false,
      durationMs: 1,
      numTurns: 1,
    });
    await report([editable(winds)], { waiting: { id: winds.id, remainingMs: 65_000 } });
    expect(pills()[0]!.textContent).toMatch(/editing · (1:0[0-5]|0:[3-5]\d)$/);
    expect(host!.querySelector("[data-composer-hint]")!.textContent).toContain(
      "Will queue · a follow-up is being edited",
    );
    const messages = () => ui!.stores.chat.getState().buffers[S]!.messages;
    const before = messages();
    await send(socket, bag.text);
    expect(pills()).toHaveLength(2);
    expect(transcript().textContent, "it waits behind the edit").not.toContain(bag.text);
    expect(messages(), "and no answer to it has begun").toEqual(before);
  });
}

// ── Reordering pending follow-ups (#6569) ───────────────────────────────────

const handle = (n: number, of: number) =>
  document.querySelector<HTMLElement>(
    `[data-pending-sheet] button[aria-label^="Move pending follow-up ${n} of ${of}: "]`,
  )!;
const moveSaid = () => document.querySelector("[data-pending-move-live]")!.textContent;
const countOf = (row: HTMLElement) => row.querySelector(".bk-pending-count")!.textContent;
const middle = (el: Element) => {
  const at = box(el);
  return { x: at.left + at.width / 2, y: at.top + at.height / 2 };
};
/** A finger from `from` to a height in the list, still down there. */
async function drag(from: { x: number; y: number }, y: number) {
  await commands.rankTouch("touchStart", [from]);
  for (const at of [0.25, 0.5, 0.75, 1])
    await commands.rankTouch("touchMove", [{ x: from.x, y: from.y + (y - from.y) * at }]);
}

for (const [width, height] of [
  [320, 640],
  [900, 800],
] as const) {
  /** The app with three follow-ups waiting and their list open. */
  const reordering = async (followUps: object[] = [winds, bag, oars]) => {
    await commands.parkPointer();
    const socket = await open(width, height, "dark", { followUpActions: true });
    const entries = followUps.map((entry) => ({ ...entry, editable: true }));
    const report = async (order: object[], more: object = {}) => {
      socket.deliver({ type: "session_queue", sessionId: S, followUps: order, ...more });
      await nextFrame();
    };
    await report(entries);
    await userEvent.click(
      host!.querySelector<HTMLElement>("[data-pending-summary]") ?? pills().at(-1)!,
    );
    await expect.poll(rows).toHaveLength(entries.length);
    expect(sheet()!.querySelectorAll("[data-pending-handle]"), "one on each row").toHaveLength(
      entries.length,
    );
    return { socket, report, entries };
  };
  const moves = (socket: FixtureSocket) =>
    socket.frames("follow_up_move").map(({ followUpId, to }) => ({ followUpId, to }));
  /** The host's name for this client's last move. */
  const mine = (socket: FixtureSocket) => {
    const { followUpId, moveId } = socket.frames("follow_up_move").at(-1)!;
    return { id: followUpId, moveId };
  };

  test(`${width}: a follow-up is dragged to the front by its handle, and the host's order stands`, async () => {
    const { socket, report, entries } = await reordering();
    for (const row of rows()) {
      const own = row.querySelector(".bk-pending-handle")!;
      expect([box(own).width, box(own).height], "a 44px target").toEqual([44, 44]);
      expect(row.scrollWidth, "nothing runs out of the row").toBeLessThanOrEqual(row.clientWidth);
    }
    const lifted = rows()[2]!;
    await drag(middle(handle(3, 3)), box(rows()[0]!).top + 4);
    await expect.poll(texts).toEqual([oars.text, winds.text, bag.text]);
    expect(countOf(lifted)).toBe("1 of 3 · Moving");
    expect(rows()[0], "the row itself moved").toBe(lifted);
    expect(box(lifted).top, "held at the finger").toBeLessThan(box(rows()[1]!).top);
    expect(moves(socket), "only shown until it is let go").toEqual([]);
    await commands.rankTouch("touchEnd", []);
    await expect.poll(moveSaid).toBe("Count the oars once more moved to 1 of 3.");
    expect(moves(socket)).toEqual([{ followUpId: oars.id, to: "first" }]);
    expect(texts()).toEqual([oars.text, winds.text, bag.text]);
    expect(lifted.style.transform, "back in its place").toBe("");
    expect(countOf(lifted)).toBe("1 of 3");

    // A report from before the move does not take it back; the host's answer settles it.
    await report(entries);
    expect(texts()).toEqual([oars.text, winds.text, bag.text]);
    await report([entries[2]!, entries[0]!, entries[1]!], { moved: mine(socket) });
    expect(texts()).toEqual([oars.text, winds.text, bag.text]);
    // Another client moves it back, and is followed.
    await report(entries, { moved: { id: oars.id, moveId: "mv-another-client" } });
    expect(texts()).toEqual([winds.text, bag.text, oars.text]);
    expect(document.querySelector("[data-pending-sheet-live]")!.textContent).toBe(
      "Follow-up moved",
    );
  });

  test(`${width}: the mouse drags one of two that wait as pills`, async () => {
    const { socket } = await reordering([winds, bag]);
    const last = rows()[1]!;
    await userEvent.dragAndDrop(handle(1, 2), last, {
      targetPosition: { x: 20, y: box(last).height - 4 },
    });
    await expect.poll(moveSaid).toBe("Ask Aeolus about the west… moved to 2 of 2.");
    expect(moves(socket)).toEqual([{ followUpId: winds.id, to: "last" }]);
    expect(texts()).toEqual([bag.text, winds.text]);
    await userEvent.keyboard("{Escape}");
    await expect.poll(sheet).toBeNull();
    expect(pills()[0]!.textContent, "the next to run is the first pill").toContain("Keep the bag");
  });

  test(`${width}: a tap on a handle picks the row up, and a tap gives it its place`, async () => {
    const { socket } = await reordering();
    await commands.rankTap(middle(handle(3, 3)));
    await expect.poll(() => countOf(rows()[2]!)).toBe("3 of 3 · Tap its new place");
    // The controls a tap could hit by mistake are away; the one row's text is not.
    expect(getComputedStyle(remove(1, 3)).visibility).toBe("hidden");
    expect(getComputedStyle(change(2, 3)).visibility).toBe("hidden");
    // On itself: it stays where it was.
    await commands.rankTap(middle(rows()[2]!.querySelector(".bk-pending-full")!));
    await expect.poll(moveSaid).toBe("Move cancelled. Count the oars once more stays at 3 of 3.");
    expect(moves(socket)).toEqual([]);
    await commands.rankTap(middle(handle(3, 3)));
    await expect.poll(() => countOf(rows()[2]!)).toBe("3 of 3 · Tap its new place");
    await commands.rankTap(middle(rows()[1]!));
    await expect.poll(moveSaid).toBe("Count the oars once more moved to 2 of 3.");
    expect(moves(socket)).toEqual([{ followUpId: oars.id, to: { before: bag.id } }]);
    expect(texts()).toEqual([winds.text, oars.text, bag.text]);
    expect(getComputedStyle(remove(1, 3)).visibility).toBe("visible");
  });

  test(`${width}: by keyboard alone a row is moved, put back, and moved at once`, async () => {
    const { socket, report, entries } = await reordering();
    await userEvent.keyboard("{Home}");
    handle(1, 3).focus();
    await userEvent.keyboard("{Enter}{ArrowDown}");
    expect(moveSaid()).toBe("Position 2 of 3.");
    expect(texts()).toEqual([bag.text, winds.text, oars.text]);
    expect(document.activeElement, "the focus moves with its row").toBe(handle(2, 3));
    await userEvent.keyboard("{Escape}");
    expect(moveSaid()).toBe("Move cancelled. Ask Aeolus about the west… stays at 1 of 3.");
    expect(sheet(), "Escape ended the move, not the list").not.toBeNull();
    expect(texts()).toEqual([winds.text, bag.text, oars.text]);
    expect(moves(socket)).toEqual([]);
    await userEvent.keyboard("{Enter}{End}{Enter}");
    expect(moveSaid()).toBe("Ask Aeolus about the west… moved to 3 of 3.");
    expect(moves(socket)).toEqual([{ followUpId: winds.id, to: "last" }]);
    await report([entries[1]!, entries[2]!, entries[0]!], { moved: mine(socket) });
    expect(document.activeElement).toBe(handle(3, 3));

    // On the row itself, in one step.
    rows()[2]!.focus();
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(moveSaid()).toBe("Ask Aeolus about the west… moved to 2 of 3.");
    expect(moves(socket).at(-1)).toEqual({ followUpId: winds.id, to: { before: oars.id } });
    expect(texts()).toEqual([bag.text, winds.text, oars.text]);
    expect(document.activeElement).toBe(rows()[1]);
  });

  test(`${width}: a refused move puts the row back and says why`, async () => {
    const { socket, report, entries } = await reordering();
    rows()[2]!.focus();
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(texts()).toEqual([winds.text, oars.text, bag.text]);
    // The agent took the one it was to run before.
    await report([entries[0]!, entries[2]!], { started: { ...bag, turnId: "turn-2" } });
    socket.deliver({
      type: "follow_up_refused",
      sessionId: S,
      followUpId: oars.id,
      action: "move",
      moveId: mine(socket).moveId,
      code: "anchor_gone",
      message: "The follow-up it was to run before has already started.",
    });
    await nextFrame();
    const words =
      "“Count the oars once more” was not moved. The follow-up it was to run before has already started.";
    await expect
      .poll(() => document.querySelector("[data-pending-notice]")?.textContent)
      .toContain(words);
    expect(document.querySelector("[data-pending-sheet-live]")!.textContent).toBe(words);
    expect(texts()).toEqual([winds.text, oars.text]);
    expect(document.activeElement).toBe(rows()[1]);
  });
}
