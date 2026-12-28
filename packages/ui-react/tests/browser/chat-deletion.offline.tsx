/// <reference types="@vitest/browser-playwright" />
import { afterAll, beforeAll, expect, test, vi, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import axe from "axe-core";
import type { ChatDeletionRequest, ChatDeletionOutcome } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { SessionDrawer } from "../../src/components/chat/session-drawer.js";
import { installFaultNetwork } from "./offline/fault-network.ts";
import { openScene } from "./offline/scene.ts";

let styles: HTMLStyleElement;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());

const marker = "Odysseus hides the oar";
const target = "ithaca";
const control = "pylos";
const owner = "odysseus-phone";
const hello = (principalKey = owner) => ({
  type: "server_hello",
  protocolRev: 5,
  capabilities: { chatDeletion: true },
  principalKey,
});
const gone = { type: "chat_retired", sessionId: target, historyOwnerIds: ["oar"], generation: 2 };
const row = (id: string, title: string) => ({
  id,
  title,
  backendId: "fixture",
  createdAt: Date.UTC(2026, 6, 12),
  lastActiveAt: Date.UTC(2026, 6, 12, 10),
  numTurns: 1,
  totalCostUsd: 0,
});
const missing = () =>
  Response.json({ error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" }, { status: 404 });
const receipt = (operationId: string, status: ChatDeletionOutcome) =>
  Response.json({
    operationId,
    status,
    generation: 2,
    stores: {
      native: status,
      dialogue: "removed",
      tasks: "removed",
      projections: "removed",
      drafts: "removed",
    },
    retained: [
      "independent_content",
      "effects_and_audit",
      "provider_copies",
      "backups",
      "offline_devices",
    ],
  });
const find = (sel: string) => document.querySelector<HTMLElement>(sel);
const byText = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('button,[role="button"]')].find(
    (el) => el.textContent?.trim() === label && el.getClientRects().length,
  );
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function press(label: string) {
  await expect.poll(() => !!byText(label), { message: "can reach " + label }).toBe(true);
  await userEvent.click(byText(label)!);
}
const indicator = () => find(".bk-status-indicator-btn");
const closeDetails = async () => userEvent.keyboard("{Escape}");
const current = () => document.activeElement?.textContent?.trim();

async function scene(ctx: TestContext, width = 1280) {
  const size = [window.innerWidth, window.innerHeight] as const;
  const outer = await commands.formViewport(width, 780);
  await page.viewport(width, 780);
  ctx.onTestFinished(async () => {
    await page.viewport(...size);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  const prefix = "ithaca-delete-" + crypto.randomUUID();
  const posts: ChatDeletionRequest[] = [];
  const reads: string[] = [];
  const model = {
    login: owner,
    signedOut: false,
    rows: [row(target, marker), row(control, "Telemachus returns")],
    post: (_request: ChatDeletionRequest): Response | Promise<Response> => {
      throw new TypeError("reply lost");
    },
    read: (_id: string): Response => new Response(null, { status: 404 }),
    history: (_id: string): Response | Promise<Response> =>
      Response.json({ id: _id, messages: [] }),
  };
  const notice = localStorage.getItem("brain-ui:notice-client");
  const globals = (
    [
      [globalThis, "WebSocket"],
      [globalThis, "fetch"],
      [XMLHttpRequest.prototype, "open"],
      [XMLHttpRequest.prototype, "send"],
      [navigator, "sendBeacon"],
      [navigator, "onLine"],
    ] as const
  ).map(([object, key]) => ({ object, key, own: Object.getOwnPropertyDescriptor(object, key) }));
  const net = installFaultNetwork({
    onOpen: (socket) => socket.deliver(hello(model.login)),
    routes: (url, init) => {
      const path = url.pathname;
      if (path.endsWith("/auth/principals"))
        return model.signedOut
          ? new Response(null, { status: 401 })
          : Response.json({
              principals: [{ id: model.login, label: "Odysseus", kind: "owner", is_own: true }],
            });
      if (path.endsWith("/sessions")) return Response.json({ sessions: model.rows });
      if (path.includes("/sessions/")) return model.history(path.split("/").at(-1)!);
      if (path.endsWith("/chat-deletions")) {
        const body = JSON.parse(String(init.body)) as ChatDeletionRequest;
        posts.push(body);
        return model.post(body);
      }
      if (path.includes("/chat-deletions/")) {
        reads.push(path.split("/").at(-1)!);
        return model.read(reads.at(-1)!);
      }
    },
  });
  const cleanups = new Set<() => void>();
  ctx.onTestFinished(() => {
    for (const cleanup of cleanups) cleanup();
    net.restore();
    if (notice === null) localStorage.removeItem("brain-ui:notice-client");
    else localStorage.setItem("brain-ui:notice-client", notice);
    for (const { object, key, own } of globals)
      if (own) Object.defineProperty(object, key, own);
      else Reflect.deleteProperty(object, key);
    for (const store of [localStorage, sessionStorage])
      for (const key of Object.keys(store)) if (key.includes(prefix)) store.removeItem(key);
    vi.useRealTimers();
  });
  async function tab() {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
    document.body.append(host);
    const ui = createBrainUiRoot({ request: net.request, storagePrefix: prefix });
    const renderer = createRoot(host);
    const dispose = () => {
      flushSync(() => renderer.unmount());
      ui.dispose();
      host.remove();
      cleanups.delete(dispose);
    };
    cleanups.add(dispose);
    function draw(open = true) {
      flushSync(() =>
        renderer.render(
          <BrainUiProvider root={ui}>
            <ChatPage />
            {width < 1280 && (
              <SessionDrawer open={open} onClose={() => draw(false)} onResume={() => {}} />
            )}
          </BrainUiProvider>,
        ),
      );
    }
    draw();
    await expect.poll(() => ui.stores.deletions.getState().principal).toBe(model.login);
    await expect.poll(() => ui.stores.sessions.getState().loaded).toBe(true);
    await frame();
    return { ui, host, dispose, draw, socket: net.socket()! };
  }
  const first = await tab();
  const storage = () => Object.entries(localStorage).filter(([key]) => key.startsWith(prefix));
  return { ...first, tab, model, posts, reads, net, storage };
}
async function review(id = target) {
  await expect.poll(() => !!find(`[data-session="${id}"] button`)).toBe(true);
  const button = find(`[data-session="${id}"] button`)!;
  await userEvent.click(button);
  await press("Delete chat…");
  await expect.poll(() => !!byText("Delete chat")).toBe(true);
  expect(current()).toBe("Cancel");
}
async function drop() {
  await review();
  await press("Delete chat");
  await expect.poll(() => document.body.textContent).toContain("Checking whether it was deleted");
}
async function details() {
  await expect.poll(() => !!indicator()).toBe(true);
  await userEvent.click(indicator()!);
  await expect.poll(() => document.activeElement?.tagName).toBe("H2");
}

test("29,31 – a lost reply fences immediately, history 200 cannot lift it and Check now is one read", async (ctx) => {
  const s = await scene(ctx, 320);
  await review();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await press("Delete chat");
  await frame();
  await vi.advanceTimersByTimeAsync(2000);
  vi.useRealTimers();
  expect(s.ui.stores.deletions.blocked(target), "history 200 keeps the chat fenced").toBe(true);
  expect(document.body.textContent).not.toContain(marker);
  await press("Close");
  await expect.poll(() => document.activeElement === indicator()).toBe(true);
  const action = indicator()!.getBoundingClientRect();
  const close = find('button[aria-label="Close Sessions"]')!.getBoundingClientRect();
  expect(action.width).toBe(44);
  expect(action.height).toBe(44);
  expect(close.left).toBe(action.right);
  expect(close.width).toBe(44);
  await details();
  expect(s.posts).toHaveLength(1);
  expect(s.reads).toEqual([]);
  expect(byText("Retry removal"), "O2 cannot replay a possible deletion").toBeUndefined();
  await press("Check now");
  expect(s.reads).toEqual([s.posts[0]!.operationId]);
  expect(
    s.net.requests.filter((r) => r.url.includes("/chat-deletions")).map((r) => r.method),
    "Check now is one GET and never another POST",
  ).toEqual(["POST", "GET"]);
  expect(s.posts).toHaveLength(1);
  expect(document.body.textContent).toContain("Deletion unconfirmed");
  s.model.read = missing;
  await press("Check now");
  await expect.poll(() => s.ui.stores.deletions.blocked(target)).toBe(false);
  await expect.poll(() => document.body.textContent).toContain("Not deleted.");
  expect(s.posts).toHaveLength(1);
  expect(s.storage().some(([key]) => key.includes("chat-deletions:"))).toBe(false);
  await expect.poll(() => document.body.textContent).toContain(marker);
  s.socket.deliver(gone);
  await expect.poll(() => document.body.textContent).not.toContain(marker);
});

test("desktop exact review, keyboard cancel, stale review, then removal restores focus and retains the control", async (ctx) => {
  const s = await scene(ctx);
  expect(s.socket.frames("client_hello")[0]?.capabilities).toMatchObject({ chatDeletion: true });
  await review();
  const dialog = find("[data-delete-review][open]")!;
  for (const copy of [
    marker,
    "your chat · Odysseus",
    "voice transcript",
    "what the model provider already received",
    "exports and backups",
    "offline",
    "can't be undone",
  ])
    expect(dialog.textContent).toContain(copy);
  expect(dialog.querySelector(".bk-overlay-surface")!.getBoundingClientRect().width).toBe(440);
  expect((await axe.run(dialog)).violations.map((v) => v.id)).toEqual([]);
  await userEvent.keyboard("{Enter}");
  expect(s.posts).toEqual([]);
  await review();
  s.model.rows[0]!.title = "Odysseus returns";
  await press("Delete chat");
  await expect.poll(current).toBe("Review again");
  expect(s.posts).toEqual([]);
  await press("Review again");
  await expect.poll(current).toBe("Cancel");
  s.model.post = (op) => receipt(op.operationId, "removed");
  await press("Delete chat");
  await expect
    .poll(() => document.activeElement?.closest<HTMLElement>("[data-session]")?.dataset.session)
    .toBe(control);
  expect(s.posts).toHaveLength(1);
  expect(s.posts[0]).toMatchObject({
    target: { sessionId: target },
    expected: { backendId: "fixture", generation: 1 },
  });
  expect(s.ui.stores.sessions.getState().sessions.map((s) => s.id)).toEqual([control]);
  await details();
  expect(document.body.textContent).toContain("Chat removed from this brain");
  await press("Done");
  expect(indicator()).toBeNull();
});

test("30,32 – retirement three seconds into checking, ten second bound, then same-operation retries", async (ctx) => {
  const s = await scene(ctx);
  await review();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await press("Delete chat");
  await frame();
  await vi.advanceTimersByTimeAsync(3000);
  s.socket.deliver(gone);
  await frame();
  expect(find("[data-delete-review]")?.textContent).toContain("Closed · removal not confirmed");
  await vi.advanceTimersByTimeAsync(6999);
  expect(find("[data-delete-review]")).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  await frame();
  vi.useRealTimers();
  expect(find("[data-delete-review]")).toBeNull();
  expect(document.activeElement).toBe(indicator());
  await details();
  s.model.post = (op) => receipt(op.operationId, s.posts.length === 2 ? "pending" : "removed");
  await press("Retry removal");
  await expect.poll(() => document.body.textContent).toContain("Removal not finished");
  await press("Retry removal");
  await expect
    .poll(() => document.body.textContent)
    .toContain(
      "saved notes and files · effects and audit · provider copies · backups · offline devices",
    );
  expect(s.posts).toEqual(Array(3).fill(s.posts[0]));
  expect(s.reads).toEqual([]);
});

for (const outcome of ["lost", "pending", "partial"] as const) {
  test("33 – reload restores just the operation, never the chat title: " + outcome, async (ctx) => {
    const s = await scene(ctx);
    if (outcome !== "lost") s.model.post = (op) => receipt(op.operationId, outcome);
    await review();
    await press("Delete chat");
    if (outcome === "lost") await press("Close");
    else
      await expect
        .poll(() => s.ui.stores.deletions.getState().operations[0]?.receipt?.status)
        .toBe(outcome);
    expect(s.storage().some(([key]) => key.includes("chat-deletions:"))).toBe(true);
    expect(JSON.stringify(s.storage()), "no title in recovery storage").not.toContain(marker);
    s.dispose();
    const restored = await s.tab();
    await expect.poll(() => s.reads.length).toBe(1);
    expect(restored.ui.stores.deletions.blocked(target)).toBe(true);
    await details();
    expect(
      document.body.innerHTML,
      "no marker including accessible names and live regions",
    ).not.toContain(marker);
    expect(document.body.textContent).toContain(
      outcome === "lost"
        ? "Deletion unconfirmed"
        : outcome === "pending"
          ? "Removal not finished"
          : "Some copies weren't removed",
    );
    expect(s.posts).toHaveLength(1);
    if (outcome === "lost") {
      s.model.read = (id) => receipt(id, "pending");
      await press("Check now");
      await expect.poll(() => document.body.textContent).toContain("Removal not finished");
      expect(s.posts).toHaveLength(1);
      expect(s.reads).toEqual(Array(2).fill(s.posts[0]!.operationId));
    }
  });
}

test("34 – authoritative refusals clear the handle and leave the row readable", async (ctx) => {
  const s = await scene(ctx);
  for (const [code, reason, copy] of [
    [409, "busy", "Something in this chat is still running or queued."],
    [409, "stale", "Review it again to delete the current version."],
    [409, "unsupported", "backend can't remove its history yet."],
    [404, "unavailable", "The chat may already be deleted"],
    [403, "unauthorized", "This sign-in can't delete chats on this brain."],
    [400, "invalid", "Something went wrong with the request."],
  ] as const) {
    s.model.post = () =>
      Response.json(
        { error: code === 400 ? "INVALID_CHAT_DELETION" : "CHAT_DELETION_REFUSED", reason },
        { status: code },
      );
    await review();
    await press("Delete chat");
    await expect.poll(() => find("[data-delete-review]")?.textContent).toContain(copy);
    expect(current()).toBe(reason === "stale" ? "Review again" : "Close");
    expect(indicator()).toBeNull();
    expect(s.storage().some(([key]) => key.includes("chat-deletions:"))).toBe(false);
    expect(s.ui.stores.deletions.blocked(target)).toBe(false);
    await press("Close");
    expect(document.body.textContent).toContain(marker);
  }
});

test("35 – signed out after the POST, only the previous login recovers the operation", async (ctx) => {
  const s = await scene(ctx);
  s.model.post = () => new Response(null, { status: 401 });
  await review();
  await press("Delete chat");
  await expect.poll(() => s.ui.authLock.state.getState().phase).toBe("locked");
  expect(s.ui.authLock.state.getState().deletionNotice).toBe("You were signed out.");
  s.dispose();
  s.model.login = "odysseus-tablet";
  s.model.rows = [row(control, "Telemachus returns")];
  const other = await s.tab();
  expect(indicator()).toBeNull();
  expect(document.body.textContent).not.toContain(marker);
  expect(s.reads).toEqual([]);
  other.dispose();
  s.model.login = owner;
  await s.tab();
  await details();
  expect(document.body.textContent).toContain("Deletion unconfirmed");
  expect(s.posts).toHaveLength(1);
});

test("36 – leaving Sessions cancels stale timer focus and announcements", async (ctx) => {
  const s = await scene(ctx, 320);
  await review();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await press("Delete chat");
  await frame();
  expect(find("[data-delete-review]")?.textContent).toContain("Checking whether");
  s.draw(false);
  await frame();
  s.draw();
  const next = find('[data-new-conversation] [role="button"]')!;
  next.focus();
  await vi.advanceTimersByTimeAsync(10000);
  await frame();
  vi.useRealTimers();
  expect(document.activeElement, "no stale timer focus").toBe(next);
  expect(find("[data-delete-review]")).toBeNull();
  expect(document.querySelector("[aria-live]")?.textContent ?? "").not.toContain(marker);
});

test("37 – two operations, Check only reads its own request and Retry posts only its own intent", async (ctx) => {
  const s = await scene(ctx);
  await drop();
  await closeDetails();
  s.model.post = (op) => receipt(op.operationId, "unknown");
  await review(control);
  await press("Delete chat");
  await details();
  expect(document.querySelectorAll("[data-status-operation]")).toHaveLength(2);
  expect(document.body.textContent).toContain("Removal not confirmed");
  await press("Check now");
  expect(s.reads).toEqual([s.posts[0]!.operationId]);
  expect(
    s.net.requests.filter((r) => r.url.includes("/chat-deletions")).map((r) => r.method),
    "Check now is one GET and never another POST",
  ).toEqual(["POST", "POST", "GET"]);
  await press("Retry removal");
  expect(s.posts).toHaveLength(3);
  expect(s.posts[2]).toEqual(s.posts[1]);
  expect(s.posts[0]!.operationId).not.toBe(s.posts[1]!.operationId);
  for (const post of s.posts) expect(document.body.innerHTML).not.toContain(post.operationId);
});

test("retiring an open chat clears Working and drafts in both clients before delayed frames, with no voice Start", async (ctx) => {
  const s = await scene(ctx);
  const peer = await s.tab();
  for (const { ui } of [s, peer]) {
    const { chat, drafts, trackers } = ui.stores;
    chat.getState().setActiveSession(target);
    chat.getState().addUserMessage(target, marker);
    drafts.getState().edit(drafts.getState().idFor(target), target, { text: marker });
    trackers.getState().track(target);
  }
  await frame();
  expect(find("[data-working-row]")).not.toBeNull();
  expect(find("[data-working-row] [aria-haspopup=menu]")).toBeNull();
  for (const { socket, ui } of [s, peer]) {
    socket.deliver(gone);
    const { chat, trackers, drafts } = ui.stores;
    const seen: string[] = [];
    const off = chat.subscribe((next) => {
      if (next.buffers[target]) seen.push(target);
    });
    socket.deliver({
      type: "session_history",
      sessionId: target,
      messages: [{ role: "user", content: marker, toolCalls: [] }],
    });
    socket.deliver({ type: "status", sessionId: target, status: "thinking" });
    socket.deliver({ type: "text_delta", sessionId: target, text: marker });
    ui.connection.flushChatDeltas();
    drafts.getState().edit(drafts.getState().idFor(target), target, { text: marker });
    off();
    expect(seen, "delayed frames may not recreate the buffer").toEqual([]);
    expect(trackers.getState().records[target], "retire Working").toBeUndefined();
    expect(chat.getState().buffers[target]).toBeUndefined();
    expect(JSON.stringify(drafts.getState())).not.toContain(marker);
    expect(ui.connection.send({ type: "session_resume", sessionId: target })).toBe(false);
    expect(socket.frames("conversation_open")).toHaveLength(0);
  }
  await frame();
  expect(document.body.textContent).not.toContain(marker);
  expect(document.body.textContent).toContain("This chat was deleted");
  expect(document.querySelectorAll("[data-composer]")).toHaveLength(0);
  expect(s.net.requests.some((r) => r.method === "PUT" && r.url.includes("/drafts"))).toBe(false);
});

test("two top-level tabs – offline queued answers and drafts stay gone through reconnect and reload", async (ctx) => {
  const first = await openScene(
    new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
  );
  ctx.onTestFinished(() => first.close());
  await expect.poll(() => first.call("ready")).toBe(true);
  const peer = await first.sibling();
  ctx.onTestFinished(() => peer.close());
  await expect.poll(() => peer.call("ready")).toBe(true);
  expect(await peer.call("stage")).toBe("admitted");
  await expect.poll(() => peer.call("evidence")).toMatchObject({ marker: true, queued: true });
  for (const name of ["More for " + marker, "Delete chat…", "Delete chat"])
    await expect.poll(() => first.call("click", name)).toBe(true);
  await expect
    .poll(() => first.call("evidence"))
    .toMatchObject({ local: true, marker: false, composer: true, started: 0, sent: 0 });
  await expect
    .poll(() => peer.call("evidence"))
    .toMatchObject({ closed: true, queued: false, marker: false, composer: false });
  await peer.call("reconnect");
  await expect.poll(() => peer.call("ready")).toBe(true);
  expect(await peer.call("evidence")).toMatchObject({
    queued: false,
    marker: false,
    republished: false,
    resumed: false,
    started: 0,
  });
  await peer.reload();
  await expect.poll(() => peer.call("ready")).toBe(true);
  expect(await peer.call("evidence")).toMatchObject({
    queued: false,
    marker: false,
    republished: false,
    resumed: false,
    started: 0,
  });
});

test("a login change during review or final verification cannot carry consent across logins", async (ctx) => {
  const s = await scene(ctx);
  await review();
  s.model.login = "odysseus-tablet";
  s.model.rows = [row(control, "Telemachus returns")];
  s.socket.deliver(hello(s.model.login));
  await expect.poll(() => document.body.textContent).not.toContain(marker);
  expect(find("[data-delete-review]")).toBeNull();
  expect(indicator()).toBeNull();
  expect(s.posts).toHaveLength(0);
  await review(control);
  s.model.signedOut = true;
  await press("Delete chat");
  await expect.poll(() => s.ui.authLock.state.getState().phase).toBe("locked");
  expect(s.ui.authLock.state.getState().deletionNotice).toBe(
    "You were signed out. Nothing was deleted.",
  );
  expect(s.posts).toHaveLength(0);
});

test("a task beginning during review offers the existing Working destination after busy refusal", async (ctx) => {
  const s = await scene(ctx);
  await review();
  s.ui.stores.trackers.getState().track(target);
  s.model.post = () =>
    Response.json({ error: "CHAT_DELETION_REFUSED", reason: "busy" }, { status: 409 });
  await press("Delete chat");
  await press("Open task");
  await expect.poll(() => s.ui.stores.chat.getState().activeSessionId).toBe(target);
  expect(s.ui.stores.deletions.blocked(target)).toBe(false);
  expect(s.posts).toHaveLength(1);
});

test("a missing row and generic 404 cannot retire Working, an exact retired-history 404 does", async (ctx) => {
  const s = await scene(ctx);
  const { chat, drafts, trackers, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  chat.getState().addUserMessage(target, marker);
  drafts.getState().edit(drafts.getState().idFor(target), target, { text: marker });
  trackers.getState().track(target);
  s.model.rows = [row(control, "Telemachus returns")];
  s.model.history = () => new Response(null, { status: 404 });
  await deletions.validate([target]);
  expect(deletions.known(target)).toBe(false);
  expect(trackers.getState().records[target]).toBeDefined();
  const gate = Promise.withResolvers<Response>();
  s.model.history = () => gate.promise;
  const check = deletions.validate([target]);
  const seen: string[] = [];
  const off = chat.subscribe((next) => {
    if (next.buffers[target]?.messages.some((m) => m.content === "Polyphemus")) seen.push(target);
  });
  s.socket.deliver({
    type: "session_history",
    sessionId: target,
    messages: [{ role: "user", content: "Polyphemus", toolCalls: [] }],
  });
  gate.resolve(Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 }));
  await check;
  off();
  expect(seen).toEqual([]);
  expect(deletions.known(target)).toBe(true);
  expect(trackers.getState().records[target]).toBeUndefined();
  expect(JSON.stringify(drafts.getState())).not.toContain(marker);
  expect(chat.getState().buffers[target]).toBeUndefined();
  await expect.poll(() => document.body.textContent).toContain("This chat was deleted");
  expect(s.posts).toHaveLength(0);
});

test("the current voice chat closes without authorizing another provider transfer or empty Enter", async (ctx) => {
  const s = await scene(ctx);
  const { chat } = s.ui.stores;
  const voice = s.ui.connection.conversation.state;
  chat.getState().setActiveSession(target);
  s.socket.deliver({
    type: "session_history",
    sessionId: target,
    messages: [{ role: "user", content: marker, toolCalls: [] }],
  });
  voice.setState({ active: true, sessionId: target, text: "Delete this chat" });
  await frame();
  expect(find("[data-delete-review]")).toBeNull();
  expect(s.posts).toHaveLength(0);
  await review();
  expect(find("[data-delete-review]")?.textContent).toContain("Live voice for this chat ends.");
  s.model.post = (op) => receipt(op.operationId, "removed");
  await press("Delete chat");
  await expect.poll(() => voice.getState().active).toBe(false);
  expect(voice.getState().text).toBe("");
  expect(chat.getState().activeSessionId).toBeNull();
  await expect.poll(() => !!find("textarea[data-composer]")).toBe(true);
  find("textarea[data-composer]")!.focus();
  await userEvent.keyboard("{Enter}");
  expect(s.socket.frames("chat_message")).toHaveLength(0);
  expect(s.socket.frames("conversation_open")).toHaveLength(0);
});

test("an unavailable recovery store stops before POST, with equal reachable phone actions", async (ctx) => {
  const s = await scene(ctx, 320);
  await review();
  const cancel = byText("Cancel")!.getBoundingClientRect();
  const confirm = byText("Delete chat")!.getBoundingClientRect();
  expect(cancel.width).toBe(confirm.width);
  expect(confirm.height).toBeGreaterThanOrEqual(44);
  expect(cancel.right).toBeLessThan(confirm.left);
  const original = Object.getOwnPropertyDescriptor(Storage.prototype, "setItem")!;
  try {
    Object.defineProperty(Storage.prototype, "setItem", {
      ...original,
      value: function (this: Storage, key: string, value: string) {
        if (key.includes("chat-deletions:")) throw new DOMException("Quota", "QuotaExceededError");
        return original.value.call(this, key, value);
      },
    });
    await press("Delete chat");
    await expect.poll(current).toBe("Try again");
  } finally {
    Object.defineProperty(Storage.prototype, "setItem", original);
  }
  expect(s.posts).toHaveLength(0);
  expect(indicator()).toBeNull();
  expect(s.ui.stores.deletions.blocked(target)).toBe(false);
});
