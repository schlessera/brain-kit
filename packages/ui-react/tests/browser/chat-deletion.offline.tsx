/// <reference types="@vitest/browser-playwright" />
import { afterAll, beforeAll, expect, test, vi, type TestContext } from "vitest";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import axe from "axe-core";
import type { ChatDeletionRequest, ChatDeletionOutcome } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { primeDictation } from "../fixtures/dictation-discovery.js";
import { providerEnded } from "../../src/voice/dictation-capture.js";
import { PROFILE, scene as voiceScene } from "./conversation-scene.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { endGoogleReadGrant } from "../../src/components/chat/google-read-grants-panel.js";
import { ConnectionGate } from "../../src/components/connectivity/connection-gate.js";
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
  capabilities: { chatDeletion: true, askReceipts: true },
  principalKey,
});
const gone = { type: "chat_retired", sessionId: target, historyOwnerIds: ["oar"], generation: 2 };
const row = (id: string, title: string, generation = 1) => ({
  generation,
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
type TopLevel = Awaited<ReturnType<typeof openScene>>;
/** Before the page closes, also after a failure. Call it after registering the close. */
function restoresGlobals(ctx: TestContext, page: TopLevel) {
  ctx.onTestFinished(async () => {
    expect(await page.call("restoreAll"), "GLOBALS_STAY_REPLACED").toEqual([]);
  });
}
async function press(label: string) {
  await expect.poll(() => !!byText(label), { message: "can reach " + label }).toBe(true);
  await userEvent.click(byText(label)!);
}
const indicator = () => find(".bk-status-indicator-btn");
const closeDetails = async () => userEvent.keyboard("{Escape}");
const current = () => document.activeElement?.textContent?.trim();

async function scene(ctx: TestContext, width = 1280, gated = false) {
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
    /** An older host names the login without offering chat deletion. */
    capable: true,
    /** The oldest hosts do not name the login either. */
    named: true,
    /** Holds the first frame of the sockets that open until it resolves. */
    greeting: null as null | Promise<void>,
    saves: [] as string[],
    account: null as null | (() => Response | Promise<Response>),
    principals: null as null | ((init: RequestInit) => Promise<Response>),
    list: null as null | (() => Response | Promise<Response>),
    endGrant: null as null | (() => Promise<Response>),
    grants: null as null | (() => Response | Promise<Response>),
    voice: false,
    speech: null as null | ((init: RequestInit) => Response | Promise<Response>),
    rows: [row(target, marker), row(control, "Telemachus returns")],
    post: (_request: ChatDeletionRequest): Response | Promise<Response> => {
      throw new TypeError("reply lost");
    },
    read: (_id: string): Response | Promise<Response> => new Response(null, { status: 404 }),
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
    onOpen: (socket) => {
      const greet = () =>
        socket.deliver(
          model.voice
            ? voiceHello()
            : model.capable
              ? hello(model.login)
              : {
                  ...hello(model.login),
                  capabilities: { askReceipts: true },
                  ...(model.named ? {} : { principalKey: undefined }),
                },
        );
      if (model.greeting) void model.greeting.then(greet);
      else greet();
    },
    routes: (url, init) => {
      const path = url.pathname;
      if (path.includes("/drafts/") && init.method === "PUT") model.saves.push(String(init.body));
      if (path.endsWith("/voice/session")) return model.speech?.(init);
      if (path.endsWith("/voice/overrides")) return Response.json({ overrides: [] });
      if (path.endsWith("/auth/principals") && model.principals) return model.principals(init);
      if (path.endsWith("/auth/principals"))
        return model.signedOut
          ? new Response(null, { status: 401 })
          : Response.json({
              principals: [{ id: model.login, label: "Odysseus", kind: "owner", is_own: true }],
            });
      if (path.endsWith("/sessions"))
        return model.list?.() ?? Response.json({ sessions: model.rows });
      if (path.endsWith("/google/read-grants/end") && model.endGrant) return model.endGrant();
      if (path.endsWith("/google/read-grants") && model.grants) return model.grants();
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
  const initialKeys = new Set(Object.keys(localStorage));
  ctx.onTestFinished(() => {
    for (const cleanup of cleanups) cleanup();
    net.restore();
    for (const key of Object.keys(localStorage))
      if (/^brain-ui:[a-f0-9-]{36}:/.test(key) && !initialKeys.has(key))
        localStorage.removeItem(key);
    if (notice === null) localStorage.removeItem("brain-ui:notice-client");
    else localStorage.setItem("brain-ui:notice-client", notice);
    for (const { object, key, own } of globals)
      if (own) Object.defineProperty(object, key, own);
      else Reflect.deleteProperty(object, key);
    for (const store of [localStorage, sessionStorage])
      for (const key of Object.keys(store)) if (key.includes(prefix)) store.removeItem(key);
    vi.useRealTimers();
  });
  async function tab(
    beforeConnect?: (ui: ReturnType<typeof createBrainUiRoot>) => Promise<void>,
    ephemeral = false,
    storage?: null,
  ) {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
    document.body.append(host);
    const ui = createBrainUiRoot({
      // The fault network answers the account probe itself, and names no account.
      request: async (url, init) =>
        model.account && url.endsWith("/vpn-check") ? model.account() : net.request(url, init),
      storagePrefix: ephemeral ? undefined : prefix,
      ...(storage === null ? { storage } : {}),
    });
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
            {gated ? (
              <ConnectionGate>
                <ChatPage />
              </ConnectionGate>
            ) : (
              <ChatPage />
            )}
            {width < 1280 && (
              <SessionDrawer open={open} onClose={() => draw(false)} onResume={() => {}} />
            )}
          </BrainUiProvider>,
        ),
      );
    }
    await beforeConnect?.(ui);
    draw();
    if (model.capable)
      await expect.poll(() => ui.stores.deletions.getState().principal).toBe(model.login);
    else await expect.poll(() => ui.stores.deletions.awaitingHello()).toBe(false);
    await expect.poll(() => ui.stores.sessions.getState().loaded).toBe(true);
    await frame();
    return { ui, host, dispose, draw, socket: net.socket()! };
  }
  const first = await tab();
  const storage = () => Object.entries(localStorage).filter(([key]) => key.startsWith(prefix));
  return { ...first, tab, model, posts, reads, net, storage, prefix };
}
const sessionMenu = (id: string) => find(`[data-session="${id}"] button[aria-haspopup="menu"]`);
async function review(id = target) {
  await expect.poll(() => !!sessionMenu(id)).toBe(true);
  const button = sessionMenu(id)!;
  await userEvent.click(button);
  await press("Delete chat…");
  await expect.poll(() => !!byText("Delete chat")).toBe(true);
  expect(current()).toBe("Cancel");
}
async function drop() {
  await review();
  await press("Delete chat");
  await waitForChecking();
}
async function waitForChecking() {
  // A frame need not complete review, the POST and the React commit.
  // Nonzero poll intervals would advance the checking sheet's fake clock.
  await expect
    .poll(() => find("[data-delete-review]")?.textContent, { interval: 0 })
    .toContain("Checking whether it was deleted");
}
async function delayedDrop(s: Awaited<ReturnType<typeof scene>>) {
  await review();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const reply = Promise.withResolvers<Response>();
  s.model.post = () => reply.promise;
  await press("Delete chat");
  let tick = false;
  const timer = setTimeout(() => {
    tick = true;
  }, 1);
  requestAnimationFrame(() =>
    requestAnimationFrame(() => reply.reject(new TypeError("reply lost"))),
  );
  await waitForChecking();
  expect(tick, "the fake clock must stay still").toBe(false);
  clearTimeout(timer);
}
async function details() {
  await expect.poll(() => !!indicator()).toBe(true);
  await userEvent.click(indicator()!);
  await expect.poll(() => document.activeElement?.tagName).toBe("H2");
}

test("29,31 – a lost reply fences immediately, history 200 cannot lift it and Check now is one read", async (ctx) => {
  const s = await scene(ctx, 320);
  await delayedDrop(s);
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
  const controlRow = find(`[data-session="${control}"] button.bk-row`)!;
  expect(controlRow).not.toBeNull();
  await expect.poll(() => document.activeElement === controlRow).toBe(true);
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
  await expect.poll(() => document.activeElement === controlRow).toBe(true);
});

// The host's copy and this browser's fence are separate facts. The review may
// not promise that a restored host brings the chat back everywhere.
for (const width of [320, 1280])
  test(`the review says what an older backup restores and where the chat stays hidden – ${width}`, async (ctx) => {
    const s = await scene(ctx, width);
    await review();
    const sheet = find("[data-delete-review][open]")!;
    const text = () => sheet.textContent!.replace(/\s+/g, " ");
    expect(text(), "ONLY_THE_TEXT_ON_THIS_BRAIN").toContain(
      "An older backup can restore this chat's text on this brain.",
    );
    expect(text(), "DEVICES_MAY_STILL_HIDE_IT").toContain(
      "Devices that saw the deletion may still hide it.",
    );
    expect(text(), "NO_PROMISED_RETURN").not.toMatch(/brings? (this|the) chat back/i);
    expect(text(), "THE_OFFLINE_WARNING_STAYS").toContain(
      "Devices that are offline keep their copy until they reconnect. Older apps may keep copies. This can't be undone.",
    );
    expect(sheet.scrollWidth).toBeLessThanOrEqual(sheet.clientWidth);
    for (const label of ["Cancel", "Delete chat"]) {
      const box = byText(label)!.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(width);
      expect(box.bottom, label + " is on screen").toBeLessThanOrEqual(window.innerHeight);
    }
    expect((await axe.run(sheet)).violations.map((v) => v.id)).toEqual([]);

    s.model.post = (op) => receipt(op.operationId, "removed");
    await press("Delete chat");
    await expect.poll(() => s.ui.stores.deletions.known(target)).toBe(true);
    s.dispose();

    // An older backup: the host lists the chat and answers its text again.
    const messages = [{ role: "user", content: "Penelope sees the sail", toolCalls: [] }];
    s.model.history = (id) => Response.json({ id, messages });
    const shown = { type: "session_history", sessionId: target, messages };
    const again = await s.tab();
    const { deletions, sessions, chat } = again.ui.stores;
    await expect.poll(() => !!find(`[data-session="${control}"]`)).toBe(true);
    await sessions.getState().refresh();
    expect(sessions.getState().refreshFailed).toBe(false);
    chat.getState().setActiveSession(target);
    again.socket.deliver(shown);
    await frame();
    expect(
      sessions.getState().sessions.map((r) => r.id),
      "THE_SAME_STORAGE_STILL_HIDES_IT",
    ).toEqual([control]);
    expect(document.body.innerHTML).not.toContain(marker);
    expect(document.body.innerHTML).not.toContain("Penelope sees the sail");
    expect(chat.getState().buffers[target]).toBeUndefined();
    expect(deletions.blocked(target), "A_LIST_LIFTS_NO_FENCE").toBe(true);
    again.dispose();

    // The same host, seen by a browser that never saw the deletion.
    const other = await s.tab(undefined, true);
    await expect
      .poll(() => find(`[data-session="${target}"]`)?.textContent ?? "", {
        message: "INDEPENDENT_STORAGE_SHOWS_IT",
      })
      .toContain(marker);
    expect(other.ui.stores.deletions.blocked(target)).toBe(false);
    other.ui.stores.chat.getState().setActiveSession(target);
    other.draw(false);
    other.socket.deliver(shown);
    await expect
      .poll(() => document.body.textContent, { message: "its text is readable there" })
      .toContain("Penelope sees the sail");
    expect(s.posts, "nothing is sent again").toHaveLength(1);
  });

test("30,32 – retirement three seconds into checking, ten second bound, then same-operation retries", async (ctx) => {
  const s = await scene(ctx);
  await delayedDrop(s);
  await vi.advanceTimersByTimeAsync(3000);
  s.socket.deliver(gone);
  await frame();
  expect(find("[data-delete-review]")?.textContent).toContain("Closed · removal not confirmed");
  await vi.advanceTimersByTimeAsync(6999);
  await frame();
  expect(find("[data-delete-review]"), "still open at 9999 ms").not.toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  await frame();
  vi.useRealTimers();
  expect(find("[data-delete-review]"), "closed at 10000 ms").toBeNull();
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

for (const lock of ["an HTTP 401", "the socket's 1008"] as const)
  for (const login of [owner, "odysseus-tablet"])
    test(`an unanswered deletion stays out of use when ${lock} locks the page and ${login} returns`, async (ctx) => {
      const s = await scene(ctx, 1280, true);
      s.model.account = () => Response.json({ vpn: true, accountKey: "ithaca-household" });
      s.ui.stores.connection.getState().setVpnStatus("connected", "ithaca-household");
      s.model.post = () => new Response(null, { status: 503 });
      await drop();
      await press("Close");
      const { deletions, sessions } = s.ui.stores;
      const operation = s.posts[0]!.operationId;
      if (lock === "an HTTP 401") {
        s.model.principals = async () => new Response(null, { status: 401 });
        await s.ui.api.principals().catch(() => {});
        s.model.principals = null;
      } else s.socket.finish(1008, "Session expired", true);
      await expect.poll(() => s.ui.authLock.state.getState().phase).toBe("locked");
      await expect
        .poll(() => !!find("[data-session]"), { message: "the chats are gone" })
        .toBe(false);
      const greeting = Promise.withResolvers<void>();
      s.model.greeting = greeting.promise;
      s.model.login = login;
      s.reads.length = 0;
      const sockets = s.net.sockets.length;
      expect(await s.ui.authLock.signedIn("ithaca-household"), "SIGNED_IN_AGAIN").toBe(true);
      await expect.poll(() => s.net.sockets.length).toBeGreaterThan(sockets);
      await expect.poll(() => !!find(`[data-session="${control}"]`)).toBe(true);
      expect(document.body.textContent, "LISTED_BEFORE_THE_HELLO").not.toContain(marker);
      expect(find(`[data-session="${target}"]`)).toBeNull();
      expect(s.reads, "no login is named yet").toEqual([]);
      const list = Promise.withResolvers<Response>();
      s.model.list = () => list.promise.then((r) => r.clone());
      greeting.resolve();
      await expect.poll(() => deletions.getState().principal).toBe(login);
      await frame();
      expect(document.body.textContent, "this login's own list is awaited").not.toContain(marker);
      list.resolve(Response.json({ sessions: s.model.rows }));
      s.model.list = null;
      await expect.poll(() => sessions.getState().loading).toBe(false);
      if (login === owner) {
        await details();
        expect(document.body.textContent).toContain("Deletion unconfirmed");
        expect(document.body.textContent).not.toContain(marker);
        expect(s.reads).toContain(operation);
      } else {
        await expect.poll(() => document.body.textContent).toContain(marker);
        expect(indicator(), "nothing says another login asked for a deletion").toBeNull();
        expect(s.reads).toEqual([]);
        s.net.socket()!.deliver(gone);
        await expect.poll(() => document.body.textContent).not.toContain(marker);
      }
      expect(s.posts).toHaveLength(1);
      expect(find(`[data-session="${control}"]`)).not.toBeNull();
    });

test("36 – leaving Sessions cancels stale timer focus and announcements", async (ctx) => {
  const s = await scene(ctx, 320);
  await delayedDrop(s);
  s.draw(false);
  await frame();
  s.draw();
  const next = find("[data-new-conversation] [data-bk-button]")!;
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
    expect(socket.frames("conversation_start")).toHaveLength(0);
  }
  await frame();
  expect(document.body.textContent).not.toContain(marker);
  expect(document.body.textContent).toContain("This chat was deleted");
  expect(document.querySelectorAll("[data-composer]")).toHaveLength(0);
  expect(s.net.requests.some((r) => r.method === "PUT" && r.url.includes("/drafts"))).toBe(false);
});

test(
  "Check again brings a saved IndexedDB draft back into the composer without a second reload",
  async (ctx) => {
    const page = await openScene(
      new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
    );
    ctx.onTestFinished(() => page.close());
    await expect.poll(() => page.call("ready")).toBe(true);
    await page.call("holdDraft");
    await expect.poll(() => page.call("evidence")).toMatchObject({ draft: marker });
    await page.reload();
    await expect.poll(() => page.call("ready")).toBe(true);
    await expect
      .poll(() => page.call("evidence"))
      .toMatchObject({ draft: "", validating: true, review: "" });
    await page.call("snapshot");
    await page.call("allow");
    await expect.poll(() => page.call("click", "Check again")).toBe(true);
    await expect
      .poll(() => page.call("evidence"))
      .toMatchObject({
        draft: marker,
        editor: marker,
        selection: 2,
        validating: false,
        sent: 0,
      });
  },
  watchdogMs(60_000),
);

test(
  "a deferred IndexedDB voice review reaches only the validated composer",
  async (ctx) => {
    const page = await openScene(
      new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
    );
    ctx.onTestFinished(() => page.close());
    await expect.poll(() => page.call("ready")).toBe(true);
    await page.call("holdReview");
    expect(await page.call("evidence")).toMatchObject({
      review: "Wait for the sail",
      draft: marker,
      composer: false,
    });
    await page.reload();
    await expect.poll(() => page.call("ready")).toBe(true);
    await expect
      .poll(() => page.call("evidence"))
      .toMatchObject({ validating: true, draft: "", review: "" });
    await page.call("snapshot");
    await page.call("allow");
    await expect.poll(() => page.call("click", "Check again")).toBe(true);
    const recovered = marker + " Wait for the sail";
    await expect
      .poll(() => page.call("evidence"))
      .toMatchObject({
        validating: false,
        draft: recovered,
        editor: recovered,
        review: "",
        sent: 0,
        started: 0,
      });
  },
  watchdogMs(60_000),
);

test(
  "Check again rereads the held IndexedDB answer and asks status before any resend",
  async (ctx) => {
    const page = await openScene(
      new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
    );
    ctx.onTestFinished(() => page.close());
    await expect.poll(() => page.call("ready")).toBe(true);
    expect(await page.call("stage", true)).toBe("admitted");
    await page.reload();
    await expect.poll(() => page.call("ready")).toBe(true);
    await expect
      .poll(() => page.call("evidence"))
      .toMatchObject({ queued: true, answer: false, validating: true, statuses: 0, answers: 0 });
    await page.call("allow");
    await expect.poll(() => page.call("click", "Check again")).toBe(true);
    await expect
      .poll(() => page.call("evidence"))
      .toMatchObject({
        queued: true,
        answer: true,
        validating: false,
        statuses: 1,
        answers: 0,
        resumed: false,
      });
  },
  watchdogMs(60_000),
);

test(
  "a second tab keeps unsaved device work through reconnect, reload and a refused POST",
  async (ctx) => {
    const first = await openScene(
      new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
    );
    ctx.onTestFinished(() => first.close());
    await expect.poll(() => first.call("ready")).toBe(true);
    const peer = await first.sibling();
    ctx.onTestFinished(() => peer.close());
    await expect.poll(() => peer.call("ready")).toBe(true);
    expect(await peer.call("stage")).toBe("admitted");
    await first.call("holdPost");
    for (const name of ["More for " + marker, "Delete chat…", "Delete chat"])
      await expect.poll(() => first.call("click", name)).toBe(true);
    await expect.poll(() => first.call("evidence")).toMatchObject({ submitted: 1 });
    await peer.call("reconnect");
    await expect
      .poll(() => peer.call("evidence"))
      .toMatchObject({
        blocked: true,
        visible: false,
        draft: marker,
        queued: true,
        listed: false,
        statuses: 0,
      });
    await peer.reload();
    await expect.poll(() => peer.call("ready")).toBe(true);
    await expect
      .poll(() => peer.call("evidence"))
      .toMatchObject({
        blocked: true,
        checking: false,
        visible: false,
        draft: "",
        queued: true,
        answer: false,
        listed: false,
        statuses: 0,
      });
    await first.call("refusePost");
    await expect
      .poll(() => peer.call("evidence"))
      .toMatchObject({
        blocked: false,
        validating: false,
        draft: marker,
        reads: 2,
        queued: true,
        answer: true,
        listed: true,
        submitted: 0,
      });
    expect(await first.call("evidence")).toMatchObject({ submitted: 1 });
  },
  watchdogMs(90_000),
);

test(
  "two top-level tabs – offline queued answers and drafts stay gone through reconnect and reload",
  async (ctx) => {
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
  },
  watchdogMs(90_000),
);

for (const state of ["accepted", "closed", "retired"] as const)
  test(
    "two top-level tabs – a mirrored answer settles while its own tab checks the chat, " + state,
    async (ctx) => {
      const first = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      ctx.onTestFinished(() => first.close());
      await expect.poll(() => first.call("ready")).toBe(true);
      const peer = await first.sibling();
      ctx.onTestFinished(() => peer.close());
      await expect.poll(() => peer.call("ready")).toBe(true);
      restoresGlobals(ctx, first);
      await first.call("settleOrder", "row first");
      await first.call("ask");
      await peer.call("ask");
      expect(await first.call("answer")).toBe("admitted");
      await expect
        .poll(() => peer.call("card"))
        .toMatchObject({ drawn: "awaiting", mirror: true, stored: 1, frames: 0 });
      await peer.call("holdValidation");
      await expect.poll(() => peer.call("card")).toMatchObject({ validating: true, masked: true });
      await first.call("receipt", state === "closed" ? "closed" : "accepted");
      const drawn = state === "closed" ? "closed" : "answered";
      await expect.poll(() => first.call("card")).toMatchObject({ drawn, held: 0, stored: 0 });
      // The peer has the outcome once it no longer tracks the submission.
      await expect.poll(() => peer.call("card")).toMatchObject({ validating: true, held: 0 });
      if (state === "retired") {
        await peer.call("retire");
        await peer.call("releaseValidation");
        await expect.poll(() => peer.call("evidence")).toMatchObject({ closed: true });
        expect(await peer.call("card")).toMatchObject({ validating: false, stored: 0, frames: 0 });
        expect(await peer.call("evidence")).toMatchObject({ answer: false, marker: false });
        return;
      }
      await peer.call("releaseValidation");
      const settled = {
        drawn,
        state: drawn,
        heading: drawn === "answered" ? "ANSWERED" : "NOT DELIVERED · QUESTION CLOSED",
        mirror: true,
        masked: false,
        validating: false,
        held: 0,
        stored: 0,
        frames: 0,
      };
      await expect.poll(() => peer.call("card")).toEqual(settled);
      await peer.call("reconnect");
      await expect.poll(() => peer.call("ready")).toBe(true);
      await expect.poll(() => peer.call("card")).toMatchObject({ state: drawn, frames: 0 });
      expect(await first.call("replacedGlobals"), "BACK_ONCE_THE_LOCK_IS_FREE").toEqual([]);
    },
    watchdogMs(60_000),
  );

// The lock can also arrive while the row is still there. A tab that takes over
// during its own check owns a stored answer it may not touch until that check ends.
for (const end of ["accepted", "closed", "retired", "login"] as const)
  test(
    "two top-level tabs – a tab that takes over an answer during its check never sends it again, " +
      end,
    async (ctx) => {
      const first = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      ctx.onTestFinished(() => first.close());
      restoresGlobals(ctx, first);
      await expect.poll(() => first.call("ready")).toBe(true);
      const peer = await first.sibling();
      ctx.onTestFinished(() => peer.close());
      await expect.poll(() => peer.call("ready")).toBe(true);
      await first.call("settleOrder", "lock first");
      await first.call("ask");
      await peer.call("ask");
      expect(await first.call("answer")).toBe("admitted");
      await expect
        .poll(() => peer.call("card"))
        .toMatchObject({ drawn: "awaiting", mirror: true, stored: 1, frames: 0 });
      await peer.call("holdValidation");
      const state = end === "closed" ? "closed" : "accepted";
      const drawn = end === "closed" ? "closed" : "answered";
      await first.call("receipt", state);
      await expect.poll(() => first.call("card")).toMatchObject({ drawn, held: 0, stored: 1 });
      await expect
        .poll(() => peer.call("card"))
        .toMatchObject({ validating: true, masked: true, held: 1, frames: 0 });
      await expect.poll(() => peer.call("owned"), { message: "TAKEN_OVER" }).toBe(1);
      expect(await peer.call("card"), "NOTHING_LEAVES_DURING_THE_CHECK").toMatchObject({
        validating: true,
        frames: 0,
      });
      if (end === "login") {
        expect(await peer.call("checkEnded")).toBe(false);
        await peer.call("otherLogin");
        await expect
          .poll(() => peer.call("checkEnded"), {
            message: "A_LOGIN_CHANGE_CANCELS_THE_FROZEN_CHECK",
          })
          .toBe(true);
        await expect.poll(() => peer.call("card")).toMatchObject({ state: "signedOut", held: 0 });
      }
      if (end === "retired") await peer.call("retire");
      await first.call("letRowGo");
      expect(await first.call("replacedGlobals"), "BACK_ONCE_THE_ROW_MAY_GO").toEqual([]);
      // The list that was asked for before the change arrives last.
      await peer.call("releaseValidation");
      if (end === "accepted" || end === "closed") {
        await expect
          .poll(() => peer.call("card"), { message: "IT_ASKS_FIRST" })
          .toMatchObject({ validating: false, held: 1, frames: 1 });
        await peer.call("receipt", state);
        await expect
          .poll(() => peer.call("card"))
          .toMatchObject({ state: drawn, drawn, masked: false });
      }
      for (const tab of [first, peer])
        await expect.poll(() => tab.call("card")).toMatchObject({ held: 0, stored: 0 });
      const asked = Number(end === "accepted" || end === "closed");
      expect(await peer.call("card"), "NO_OTHER_FRAME").toMatchObject({ frames: asked });
      for (const tab of [first, peer]) await tab.call("reconnect");
      for (const tab of [first, peer]) {
        await expect.poll(() => tab.call("connected")).toBe(true);
        expect(await tab.call("answersSent"), "SENT_ONCE").toBe(Number(tab === first));
      }
      expect(await peer.call("card"), "after a reconnect").toMatchObject({ frames: asked });
    },
    watchdogMs(60_000),
  );

for (const [state, order] of [
  ["accepted", "row first"],
  ["closed", "row first"],
  ["accepted", "lock first"],
  ["closed", "lock first"],
] as const)
  test(
    `two top-level tabs – an answer stored while its chat is checked settles in both, ${state}, ${order}`,
    async (ctx) => {
      const first = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      ctx.onTestFinished(() => first.close());
      await expect.poll(() => first.call("ready")).toBe(true);
      restoresGlobals(ctx, first);
      await first.call("settleOrder", order);
      await first.call("ask");
      await first.call("answerHeld");
      await expect.poll(() => first.call("storing")).toBe(true);
      await first.call("holdValidation");
      expect(await first.call("finishStoring")).toBe("admitted");
      expect(await first.call("card")).toMatchObject({
        state: "saving",
        masked: true,
        stored: 1,
        frames: 0,
      });
      // A tab opened now finds the stored answer and restores it.
      const peer = await first.sibling();
      ctx.onTestFinished(() => peer.close());
      await expect.poll(() => peer.call("ready")).toBe(true);
      await expect.poll(() => peer.call("card")).toMatchObject({ held: 1 });
      await peer.call("ask");
      // Only the tab that drives the submission acts on its receipt.
      await peer.call("receipt", state);
      await first.call("releaseValidation");
      await expect.poll(() => first.call("card")).not.toMatchObject({ state: "saving" });
      await first.call("receipt", state);
      const drawn = state === "accepted" ? "answered" : "closed";
      if (order === "lock first") {
        // The other tab took over an answer it still found. It asks, and the host repeats itself.
        await expect
          .poll(() => peer.call("card"))
          .toMatchObject({ state: "queued", held: 1, frames: 1 });
        await first.call("letRowGo");
        await peer.call("receipt", state);
      }
      for (const tab of [first, peer])
        await expect
          .poll(() => tab.call("card"))
          .toMatchObject({ state: drawn, drawn, masked: false, held: 0, stored: 0 });
      // Only a tab that drives it asked where it stands. Neither sent the answer.
      const frames = await Promise.all([first.call("card"), peer.call("card")]);
      expect(frames.map((card) => (card as { frames: number }).frames)).toEqual([
        1,
        Number(order === "lock first"),
      ]);
      for (const tab of [first, peer])
        expect(await tab.call("evidence")).toMatchObject({ answers: 0 });
      await first.call("reconnect");
      await expect.poll(() => first.call("ready")).toBe(true);
      await expect.poll(() => first.call("card")).toMatchObject({ state: drawn, held: 0 });
      expect(await first.call("replacedGlobals"), "BACK_AFTER_THE_HANDOFF").toEqual([]);
    },
    watchdogMs(60_000),
  );

for (const end of ["none", "login", "login return", "retired"] as const)
  test("an answer stored while its chat is checked leaves Saving – " + end, async (ctx) => {
    const s = await scene(ctx);
    const { chat, deletions } = s.ui.stores;
    const store = s.ui.answerStorage!;
    const write = store.put;
    const hold = Promise.withResolvers<void>();
    const check = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    store.put = async (item) => {
      await write(item);
      started.resolve();
      await hold.promise;
    };
    try {
      const submitted = vi.spyOn(s.ui.answers, "submit");
      await sendText(s, true);
      await started.promise;
      s.model.list = () => check.promise;
      const checking = deletions.validate([target]);
      expect(deletions.getState().validating.has(target)).toBe(true);
      hold.resolve();
      expect(await submitted.mock.results[0]!.value).toBe("admitted");
      submitted.mockRestore();
      expect(chat.getState().deliveries.sail?.state).toBe("saving");
      expect(await store.load()).toHaveLength(1);
      s.model.list = null;
      if (end.startsWith("login")) switchLogin(s, "telemachus");
      if (end === "login return") switchLogin(s, owner);
      if (end === "retired") s.socket.deliver(gone);
      check.resolve(Response.json({ sessions: s.model.rows }));
      await checking;
      await expect.poll(() => deletions.getState().validating.size).toBe(0);
      const state = () => chat.getState().deliveries.sail?.state;
      if (end === "none") {
        await expect.poll(state).toBe("queued");
        await expect.poll(() => s.socket.frames("ask_answer_status").length).toBe(1);
      } else {
        await expect.poll(state).toBe(end === "retired" ? undefined : "signedOut");
        await expect.poll(async () => (await store.load()).length).toBe(0);
        expect(s.ui.answers.held()).toEqual([]);
        expect(s.socket.frames("ask_answer_status")).toEqual([]);
      }
      expect(s.socket.frames("ask_user_response")).toEqual([]);
    } finally {
      hold.resolve();
      check.resolve(Response.json({ sessions: [] }));
      store.put = write;
    }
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
  expect(s.net.sockets.flatMap((socket) => socket.frames("conversation_start"))).toHaveLength(0);
});

test(
  "a host restored from an older backup stays hidden after a reload of this browser and shows in another",
  async (ctx) => {
    const open = async () => {
      const page = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      ctx.onTestFinished(() => page.close());
      await expect.poll(() => page.call("ready")).toBe(true);
      return page;
    };
    const saw = await open();
    const peer = await saw.sibling();
    ctx.onTestFinished(() => peer.close());
    await expect.poll(() => peer.call("ready")).toBe(true);
    // This list is asked for while the chat exists and answers after it is gone.
    expect(await peer.call("holdList"), "the peer's list is on its way").toBe(true);
    for (const name of ["More for " + marker, "Delete chat…", "Delete chat"])
      await expect.poll(() => saw.call("click", name)).toBe(true);
    await expect.poll(() => saw.call("evidence")).toMatchObject({ local: true, listed: false });
    await expect.poll(() => peer.call("evidence")).toMatchObject({ closed: true });
    await peer.call("releaseValidation");
    expect(await peer.call("evidence"), "A_STALE_LIST_REVIVES_NOTHING").toMatchObject({
      listed: false,
      blocked: true,
      visible: false,
    });

    await saw.call("restoreHost");
    for (const page of [saw, peer]) {
      await page.reload();
      await expect.poll(() => page.call("ready")).toBe(true);
      expect(await page.call("readList")).toBe(true);
      expect(await page.call("evidence"), "THE_SAME_STORAGE_STILL_HIDES_IT").toMatchObject({
        listed: false,
        blocked: true,
        visible: false,
        old: false,
        republished: false,
        submitted: 0,
        started: 0,
        sent: 0,
      });
      expect(await page.call("fences"), "THE_FENCE_STAYS").toEqual([[target, "removed"]]);
    }

    // Another browser: its own storage, the same restored host.
    const fresh = await open();
    await fresh.call("restoreHost");
    await fresh.reload();
    await expect.poll(() => fresh.call("ready")).toBe(true);
    await expect
      .poll(() => fresh.call("evidence"), { message: "INDEPENDENT_STORAGE_SHOWS_IT" })
      .toMatchObject({ listed: true, blocked: false, visible: true, old: true, submitted: 0 });
    expect(await fresh.call("fences")).toEqual([]);
  },
  watchdogMs(90_000),
);

for (const withheld of [false, true])
  test(
    `another tab that reads the marker late cannot undo a finished deletion, ${withheld ? "told by the host first" : "told by the storage event"}`,
    async (ctx) => {
      const saw = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      ctx.onTestFinished(() => saw.close());
      await expect.poll(() => saw.call("ready")).toBe(true);
      const peer = await saw.sibling();
      ctx.onTestFinished(() => peer.close());
      await expect.poll(() => peer.call("ready")).toBe(true);
      restoresGlobals(ctx, peer);
      await peer.call("lagStorage", withheld);
      for (const name of ["More for " + marker, "Delete chat…", "Delete chat"])
        await expect.poll(() => saw.call("click", name)).toBe(true);
      await expect.poll(() => saw.call("evidence")).toMatchObject({ local: true, listed: false });
      expect(await saw.call("fences")).toEqual([[target, "removed"]]);
      if (withheld) await peer.call("retire");
      await expect.poll(() => peer.call("evidence")).toMatchObject({ closed: true });
      expect(await peer.call("markersWritten"), "WHAT_THE_LATE_TAB_WROTE").toBe(withheld ? 1 : 0);
      for (const page of [saw, peer])
        await expect
          .poll(() => page.call("fences"), { message: "THE_DELETION_STAYS_FINISHED" })
          .toEqual([[target, "removed"]]);
      expect(await peer.call("evidence")).toMatchObject({ listed: false, blocked: true });
    },
    watchdogMs(60_000),
  );

for (const first of ["the host's notice", "its own earlier read"] as const)
  test(
    `another tab learns a deletion is finished after the tab that asked has closed, ${first} first`,
    async (ctx) => {
      const saw = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      let asking = true;
      ctx.onTestFinished(() => (asking ? saw.close() : undefined));
      await expect.poll(() => saw.call("ready")).toBe(true);
      const peer = await saw.sibling();
      ctx.onTestFinished(() => peer.close());
      await expect.poll(() => peer.call("ready")).toBe(true);
      await saw.call("holdPost");
      for (const name of ["More for " + marker, "Delete chat…", "Delete chat"])
        await expect.poll(() => saw.call("click", name)).toBe(true);
      await expect.poll(() => peer.call("evidence")).toMatchObject({ handles: 1 });
      if (first !== "the host's notice") await peer.call("holdRead");
      restoresGlobals(ctx, peer);
      await peer.call("lagStorage", true);
      await saw.call("finishPost");
      await expect.poll(() => saw.call("fences")).toEqual([[target, "removed"]]);
      await expect.poll(() => peer.call("waiting")).toContain("removed");
      await saw.close();
      asking = false;
      await peer.call(first === "the host's notice" ? "retire" : "answerRead");
      await expect.poll(() => peer.call("evidence")).toMatchObject({ closed: true });
      expect(await peer.call("fences"), "the late tab wrote last").toEqual([[target, "1"]]);
      await peer.call("catchUp");
      expect(await peer.call("replacedGlobals"), "BACK_ONCE_IT_HAS_CAUGHT_UP").toEqual([]);
      // A finished request offers nothing to press.
      if (await peer.call("openDetails"))
        await expect.poll(() => peer.call("click", "Retry removal")).toBe(true);
      const end = { submitted: 0, handles: 0, listed: false, blocked: true, visible: false };
      expect(await peer.call("evidence"), "NOTHING_IS_ASKED_AGAIN").toMatchObject(end);
      const stored = async () => [await peer.call("fences"), await peer.call("requests")];
      expect(await stored(), "THE_DELETION_STAYS_FINISHED").toEqual([[[target, "removed"]], 0]);
      await peer.reload();
      await expect.poll(() => peer.call("ready")).toBe(true);
      expect(await peer.call("evidence"), "after a reload").toMatchObject({ ...end, reads: 0 });
      expect(await stored()).toEqual([[[target, "removed"]], 0]);
    },
    watchdogMs(60_000),
  );

test("a top-level page puts back every browser global it replaced, also when a hold is cut short", async (ctx) => {
  const page = await openScene(
    new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
  );
  ctx.onTestFinished(() => page.close());
  await expect.poll(() => page.call("ready")).toBe(true);
  expect(await page.call("replacedGlobals")).toEqual([]);
  const all = ["getItem", "setItem", "removeItem", "request", "postMessage", "timeout"];
  const replaceAll = async () => {
    await page.call("lagStorage", true);
    await page.call("settleOrder", "row first");
    await page.call("settleOrder", "lock first");
    await page.call("holdPost");
    expect(await page.call("replacedGlobals")).toEqual(all);
  };
  await replaceAll();
  await page.reload();
  expect(await page.call("leftReplaced"), "A_REAL_PAGEHIDE_RESTORES").toEqual([]);
  await expect.poll(() => page.call("ready")).toBe(true);
  await replaceAll();
  expect(await page.call("restoreAll"), "A_FAILED_TEST_RESTORES").toEqual([]);
  expect(await page.call("replaceControls")).toEqual({
    held: ["held", "held", "held"],
    later: "black",
    back: [true, true, true],
    own: ["fixed", "computed"],
  });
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

function voiceHello() {
  return {
    ...hello(),
    capabilities: {
      chatDeletion: true,
      liveConversation: true,
      conversationPause: true,
      sessionDialogue: true,
    },
    conversationProfile: {
      providerId: PROFILE.providerId,
      capabilities: PROFILE.capabilities,
      disclosure: PROFILE.disclosure,
    },
  };
}

for (const retained of [true, false]) {
  test(
    "validation gates voice and resumes a disclosed Start once for " +
      (retained ? "a history owner" : "a native session"),
    async (ctx) => {
      const s = await scene(ctx);
      const { chat, deletions } = s.ui.stores;
      const voice = s.ui.connection.conversation;
      const key = retained ? "dialogue:" + target : target;
      if (retained) chat.getState().setHistoryOwner(key, target);
      chat.getState().setActiveSession(key);
      s.model.voice = true;
      s.socket.deliver(voiceHello());
      voice.enter();
      expect(voice.state.getState().disclosureOpen).toBe(true);
      voice.start();
      expect(
        s.socket.frames("conversation_start"),
        "the disclosed Start reaches the socket",
      ).toHaveLength(1);
      const gate = Promise.withResolvers<void>();
      let listed = !retained;
      s.model.list = async () => {
        await gate.promise;
        return Response.json({
          sessions: retained ? [] : s.model.rows,
          retainedConversations: retained && listed ? [{ id: target, created_at: 1 }] : [],
        });
      };
      s.net.drop();
      s.net.recover();
      s.ui.connection.reconnectNow();
      await expect
        .poll(() => s.net.socket() !== s.socket && voice.state.getState().available)
        .toBe(true);
      const socket = s.net.socket()!;
      expect(deletions.getState().validating.has(key)).toBe(true);
      expect(
        socket.frames("conversation_start"),
        "no provider transfer during validation",
      ).toHaveLength(0);
      if (retained) {
        expect(
          s.ui.connection.send({ type: "chat_message", historyOwnerId: target, text: marker }),
          "no direct history-owner write",
        ).toBe(false);
        expect(
          s.ui.connection.send({ type: "chat_message", sessionId: key, text: marker }),
          "no aliased history-owner write",
        ).toBe(false);
      }
      const validated = deletions.validate([key]);
      gate.resolve();
      await validated;
      if (retained) {
        expect(socket.frames("conversation_start"), "missing retained owner waits").toHaveLength(0);
        listed = true;
        await deletions.validate([key]);
      }
      await expect.poll(() => deletions.getState().validating.has(key)).toBe(false);
      expect(
        socket.frames("conversation_start"),
        "validated voice resumes exactly once",
      ).toHaveLength(1);
      expect(socket.frames("conversation_start")[0]).toMatchObject(
        retained ? { historyOwnerId: target } : { sessionId: target },
      );
      await deletions.validate([key]);
      expect(socket.frames("conversation_start")).toHaveLength(1);
      socket.deliver({ ...gone, historyOwnerIds: [target] });
      await deletions.validate([key]);
      expect(voice.state.getState().active).toBe(false);
      expect(socket.frames("conversation_start")).toHaveLength(1);
    },
  );
}

test("a refused deletion still pending through reconnect preserves the draft and row", async (ctx) => {
  const s = await scene(ctx);
  const { chat, drafts, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  const id = drafts.getState().idFor(target);
  drafts.getState().edit(id, target, { text: marker });
  const gate = Promise.withResolvers<Response>();
  s.model.post = () => gate.promise;
  await review();
  await press("Delete chat");
  await expect.poll(() => s.posts.length).toBe(1);
  s.socket.deliver(hello());
  gate.resolve(Response.json({ error: "CHAT_DELETION_REFUSED", reason: "busy" }, { status: 409 }));
  await expect.poll(() => document.body.textContent).toContain("Can't delete yet");
  await press("Close");
  expect(drafts.getState().drafts[id]?.text, "busy refusal kept the original draft").toBe(marker);
  expect(chat.getState().activeSessionId).toBe(target);
  expect(find('[data-session="ithaca"]')).not.toBeNull();
  expect(deletions.getState().closedView).toBeNull();
  expect(deletions.getState().operations).toEqual([]);
  expect(s.posts).toHaveLength(1);
});

test("Review again reads the current restored generation before sending", async (ctx) => {
  const s = await scene(ctx);
  s.model.post = () =>
    Response.json({ error: "CHAT_DELETION_REFUSED", reason: "stale" }, { status: 409 });
  await review();
  await press("Delete chat");
  await expect.poll(current).toBe("Review again");
  s.model.rows = [row(target, marker, 4)];
  s.model.post = (op) => receipt(op.operationId, "removed");
  await press("Review again");
  await press("Delete chat");
  await expect.poll(() => s.posts.length).toBe(2);
  expect(
    s.posts.map((p) => p.expected.generation),
    "review used the restored generation",
  ).toEqual([1, 4]);
});

test("an empty history cannot expose a previous login's active chat or draft", async (ctx) => {
  const s = await scene(ctx);
  const { chat, drafts, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  chat.getState().addUserMessage(target, marker);
  drafts.getState().edit(drafts.getState().idFor(target), target, { text: marker });
  const held = Promise.withResolvers<Response>();
  s.model.list = () => held.promise.then((r) => r.clone());
  const old = deletions.validate([target]);
  s.model.login = "telemachus";
  s.model.rows = [row(control, "Telemachus returns")];
  s.model.list = null;
  s.socket.deliver(hello(s.model.login));
  held.resolve(Response.json({ sessions: [row(target, marker)] }));
  await old;
  await frame();
  await frame();
  expect(document.body.innerText, "previous login is absent after the empty 200").not.toContain(
    marker,
  );
  expect(find("textarea[data-composer]"), "old login's composer is unmounted").toBeNull();
  expect(deletions.getState().validating.has(target)).toBe(true);
  expect(find('[data-session="pylos"]')).not.toBeNull();
  expect(deletions.known(target)).toBe(false);
  expect(s.ui.connection.send({ type: "chat_message", sessionId: target, text: marker })).toBe(
    false,
  );
});

test("a held validation makes the transcript and composer inaccessible to keys and assistive technology", async (ctx) => {
  const s = await scene(ctx);
  const { chat, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  chat.getState().addUserMessage(target, marker);
  await frame();
  const gate = Promise.withResolvers<void>();
  s.model.list = async () => {
    await gate.promise;
    return Response.json({ sessions: s.model.rows });
  };
  const check = deletions.validate([target]);
  await expect.poll(() => !!byText("Check again")).toBe(true);
  const field = find("textarea[data-composer]")!;
  const button = byText("Check again")!;
  button.focus();
  field.focus();
  expect(document.activeElement, "masked composer cannot take focus").toBe(button);
  expect(field.closest("[inert]")).not.toBeNull();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  expect(document.activeElement?.closest("[inert]")).toBeNull();
  gate.resolve();
  await check;
  await frame();
  expect(field.closest("[inert]")).toBeNull();
  field.focus();
  expect(document.activeElement).toBe(field);
});

test("a read-grant reply after retirement cannot recreate its records", async (ctx) => {
  const s = await scene(ctx);
  const gate = Promise.withResolvers<void>();
  let asked = false;
  s.model.grants = async () => {
    asked = true;
    await gate.promise;
    return Response.json({ grants: [] });
  };
  const { chat } = s.ui.stores;
  chat.getState().setActiveSession(target);
  s.socket.deliver({
    type: "session_history",
    sessionId: target,
    messages: [{ role: "user", content: marker, toolCalls: [] }],
  });
  await expect.poll(() => asked).toBe(true);
  s.socket.deliver(gone);
  gate.resolve();
  await frame();
  await frame();
  expect(chat.getState().googleReadGrants[target], "late grant list stays gone").toBeUndefined();
});

test("an unopened retained history must be reviewed again if its generation changes during confirmation", async (ctx) => {
  const s = await scene(ctx);
  let generation = 3;
  s.model.list = () =>
    Response.json({
      sessions: s.model.rows,
      retainedConversations: [{ id: target, created_at: Date.UTC(2026, 6, 12), generation }],
    });
  await s.ui.stores.sessions.getState().refresh();
  await review("dialogue:" + target);
  generation++;
  await press("Delete chat");
  await expect.poll(current).toBe("Review again");
  expect(s.posts).toHaveLength(0);
  s.model.post = (op) => receipt(op.operationId, "removed");
  await press("Review again");
  await press("Delete chat");
  await expect.poll(() => s.posts.length).toBe(1);
  expect(s.posts[0]).toMatchObject({
    target: { historyOwnerId: target },
    expected: { generation, backendId: null },
  });
});

for (const status of [200, 503]) {
  test(
    "a grant end returning " + status + " after retirement leaves the chat cleared",
    async (ctx) => {
      const s = await scene(ctx);
      const gate = Promise.withResolvers<Response>();
      s.model.endGrant = () => gate.promise;
      const state = s.ui.stores.chat;
      const ending = endGoogleReadGrant(s.ui, target, "oar");
      expect(state.getState().googleReadGrants[target]?.ending).toContain("oar");
      s.socket.deliver(gone);
      gate.resolve(Response.json({ ended: status === 200 }, { status }));
      await ending;
      expect(state.getState().googleReadGrants[target]).toBeUndefined();
      state.getState().setNetworkGrants(target, []);
      state.getState().setGoogleReadGrants(target, []);
      expect(
        state.getState().networkGrants[target],
        "late network grant writes stay gone",
      ).toBeUndefined();
      expect(
        state.getState().googleReadGrants[target],
        "late Google grant writes stay gone",
      ).toBeUndefined();
      state.getState().setGoogleReadGrants(control, []);
      expect(state.getState().googleReadGrants[control]?.verified).toBe(true);
    },
  );
}

const END_GRANT = "End this chat's grant for searching your mail";
const endButton = () => find(`[data-bk-button][aria-label="${END_GRANT}"]`);
for (const how of ["refused 503", "lost", "answered ended"] as const)
  for (const during of ["an unconfirmed deletion", "a change of login"] as const)
    test(`an End ${how} during ${during}, with the chat still there, leaves no grant stuck`, async (ctx) => {
      const s = await scene(ctx);
      const { chat, deletions } = s.ui.stores;
      let live = true;
      let ends = 0;
      const first = Promise.withResolvers<Response>();
      s.model.grants = () =>
        Response.json({
          grants: live
            ? [
                {
                  id: "oar",
                  operation: "gmail.search",
                  grantedAt: Date.now() - 60_000,
                  expiresAt: Date.now() + 3_600_000,
                  answeredCount: 2,
                  limit: 100,
                },
              ]
            : [],
        });
      s.model.endGrant = async () => {
        if (++ends === 1) return first.promise;
        live = false;
        return Response.json({ ended: true });
      };
      const open = () => {
        chat.getState().setActiveSession(target);
        if (!chat.getState().buffers[target]?.messages.length)
          chat.getState().addUserMessage(target, "Who watches the loom?");
      };
      open();
      await expect.poll(() => !!endButton()).toBe(true);
      await userEvent.click(endButton()!);
      await expect.poll(() => ends).toBe(1);
      expect(chat.getState().googleReadGrants[target]!.ending).toEqual(["oar"]);

      if (during === "an unconfirmed deletion") {
        await drop();
        expect(deletions.blocked(target)).toBe(true);
        await press("Close");
      } else {
        s.model.login = "telemachus";
        s.socket.deliver(hello("telemachus"));
        await expect.poll(() => deletions.getState().principal).toBe("telemachus");
      }
      if (how === "lost") first.reject(new TypeError("reply lost"));
      else {
        live = how !== "answered ended";
        first.resolve(Response.json({ ended: !live }, { status: live ? 503 : 200 }));
      }
      await expect.poll(() => chat.getState().googleReadGrants[target]?.ending ?? []).toEqual([]);
      if (during === "an unconfirmed deletion") {
        s.model.read = missing;
        await deletions.check(deletions.getState().operations[0]!);
        await expect.poll(() => deletions.blocked(target)).toBe(false);
      }
      await expect.poll(() => deletions.getState().validating.has(target)).toBe(false);
      if (chat.getState().activeSessionId !== target) open();
      await expect
        .poll(() => chat.getState().googleReadGrants[target]?.verified, {
          message: "THE_LIST_IS_READ_AGAIN",
        })
        .toBe(true);
      await frame();
      if (how === "answered ended") {
        expect(endButton(), "AN_ENDED_GRANT_HAS_NO_END").toBeNull();
        expect(ends).toBe(1);
        return;
      }
      await expect.poll(() => !!endButton() && endButton()!.ariaDisabled !== "true").toBe(true);
      await userEvent.click(endButton()!);
      await expect.poll(() => ends, { message: "THE_NEXT_PRESS_REACHES_THE_HOST" }).toBe(2);
      await expect.poll(() => chat.getState().googleReadGrants[target]?.ending).toEqual([]);
      await expect.poll(() => endButton()).toBeNull();
    });

for (const change of ["changes", "is first named"] as const)
  test(`a grant list on its way when the login ${change} is read again for that login`, async (ctx) => {
    const s = await scene(ctx);
    let { ui, socket } = s;
    if (change === "is first named") {
      // The page opened on an older host, which offers no deletion and so names no login for it.
      s.dispose();
      s.model.capable = false;
      ({ ui, socket } = await s.tab());
    }
    const { chat, deletions } = ui.stores;
    const first = Promise.withResolvers<Response>();
    const grants = (id: string) =>
      Response.json({
        grants: [
          {
            id,
            operation: "gmail.search",
            grantedAt: Date.now() - 60_000,
            expiresAt: Date.now() + 3_600_000,
            answeredCount: 2,
            limit: 100,
          },
        ],
      });
    let lists = 0;
    s.model.grants = () => (++lists === 1 ? first.promise : grants("sail"));
    chat.getState().setActiveSession(target);
    chat.getState().addUserMessage(target, "Who watches the loom?");
    await expect.poll(() => lists).toBe(1);
    s.model.login = "telemachus";
    socket.deliver(hello("telemachus"));
    await expect.poll(() => deletions.getState().principal).toBe("telemachus");
    first.resolve(grants("oar"));
    await expect.poll(() => deletions.getState().validating.has(target)).toBe(false);
    if (chat.getState().activeSessionId !== target) chat.getState().setActiveSession(target);
    await expect
      .poll(() => chat.getState().googleReadGrants[target], {
        message: "THE_NEW_LOGIN_GETS_ITS_OWN_LIST",
      })
      .toMatchObject({ verified: true, grants: [{ id: "sail" }] });
    await expect.poll(() => !!endButton()).toBe(true);
  });

for (const opened of [true, false])
  test(
    "retirement ends voice before a fresh disclosed Start: " +
      (opened ? "stopped before retired" : "pending opening"),
    async (ctx) => {
      const s = await scene(ctx);
      const { chat } = s.ui.stores;
      const voice = s.ui.connection.conversation;
      chat.getState().setActiveSession(target);
      s.socket.deliver(voiceHello());
      voice.enter();
      voice.start();
      const first = s.socket.frames("conversation_start")[0]!;
      expect(first.sessionId).toBe(target);
      if (opened) {
        s.socket.deliver({ ...PROFILE, sessionId: target, requestId: first.requestId });
        expect(voice.state.getState().profile?.conversationId).toBe(PROFILE.conversationId);
        expect(voice.state.getState().disclosureOpen).toBe(false);
        s.socket.deliver({
          type: "conversation_closed",
          conversationId: PROFILE.conversationId,
          epoch: 1,
          reason: "stopped",
          requestId: first.requestId,
          message: "This chat was deleted. Nothing more was sent to the voice service.",
        });
        expect(
          s.socket.frames("conversation_start"),
          "stopped before retirement cannot start another epoch",
        ).toHaveLength(1);
      }
      s.socket.deliver(gone);
      if (!opened)
        s.socket.deliver({
          type: "error",
          sessionId: target,
          code: "SESSION_NOT_FOUND",
          message: "Chat missing",
          requestId: first.requestId,
        });
      expect(voice.state.getState().active).toBe(false);
      chat.getState().setActiveSession(control);
      voice.enter();
      expect(voice.state.getState().disclosureOpen).toBe(true);
      expect(s.socket.frames("conversation_start")).toHaveLength(1);
      voice.start();
      const starts = s.socket.frames("conversation_start");
      expect(starts, "retired opening must not block a fresh Start").toHaveLength(2);
      expect(starts[1]?.sessionId).toBe(control);
      expect(starts[1]?.conversationId).toBeUndefined();
      expect(starts[1]?.requestId).not.toBe(first.requestId);
    },
  );

test("retiring a pending opening after switching chats releases only the new disclosed Start", async (ctx) => {
  const s = await scene(ctx);
  const { chat } = s.ui.stores;
  const voice = s.ui.connection.conversation;
  chat.getState().setActiveSession(target);
  s.socket.deliver(voiceHello());
  voice.enter();
  voice.start();
  chat.getState().setActiveSession(control);
  voice.enter();
  expect(voice.state.getState().disclosureOpen).toBe(true);
  voice.start();
  expect(s.socket.frames("conversation_start")).toHaveLength(1);
  s.socket.deliver(gone);
  await frame();
  const starts = s.socket.frames("conversation_start");
  expect(starts.map((frame) => frame.sessionId)).toEqual([target, control]);
  expect(starts[1]?.conversationId).toBeUndefined();
  expect(voice.state.getState().active).toBe(true);
});

test("a resumable voice pause survives its stopped receipt on a deletion-capable host", async (ctx) => {
  const s = await scene(ctx);
  const voice = s.ui.connection.conversation;
  s.ui.stores.chat.getState().setActiveSession(control);
  s.socket.deliver(voiceHello());
  voice.enter();
  voice.start();
  const requestId = s.socket.frames("conversation_start")[0]!.requestId;
  s.socket.deliver({ ...PROFILE, sessionId: control, requestId });
  const closure = {
    type: "conversation_closed",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    requestId,
  };
  s.socket.deliver({ ...closure, reason: "provider_error" });
  expect(s.socket.frames("conversation_stop").at(-1)?.resumable).toBe(true);
  s.socket.deliver({ ...closure, reason: "stopped" });
  expect(s.socket.frames("conversation_start")).toHaveLength(1);
  expect(voice.state.getState().active).toBe(true);
  voice.resume();
  const starts = s.socket.frames("conversation_start");
  expect(starts).toHaveLength(2);
  expect(starts[1]?.conversationId).toBe(PROFILE.conversationId);
});

for (const chat of ["session", "voice-only"] as const)
  for (const meanwhile of ["kept", "deleted"] as const)
    test(
      "a host that stops voice as it shuts down resumes it only for a chat it still has – " +
        [chat, meanwhile].join(", "),
      async (ctx) => {
        const s = await scene(ctx);
        const { chat: chats, deletions } = s.ui.stores;
        const voice = s.ui.connection.conversation;
        const session = chat === "session";
        const key = session ? target : "dialogue:oar";
        chats.getState().setActiveSession(session ? target : null);
        s.model.voice = true;
        s.socket.deliver(voiceHello());
        voice.enter();
        voice.start();
        s.socket.deliver({
          ...PROFILE,
          sessionId: session ? target : undefined,
          historyOwnerId: "oar",
          requestId: s.socket.frames("conversation_start")[0]!.requestId,
        });
        const { capture } = voice.state.getState();
        s.socket.deliver({
          type: "conversation_closed",
          conversationId: PROFILE.conversationId,
          epoch: 1,
          reason: "stopped",
          message: "The server is shutting down.",
        });
        // The same frame opens a deletion, so nothing may restart on this socket.
        document.dispatchEvent(new Event("visibilitychange"));
        await frame();
        expect(s.socket.frames("conversation_start"), "NO_RESTART_ON_THIS_SOCKET").toHaveLength(1);
        expect(s.socket.frames("conversation_stop"), "NOTHING_LEFT_TO_STOP").toEqual([]);
        expect(voice.state.getState().active, "VOICE_WAITS_FOR_THE_HOST").toBe(true);
        expect(voice.state.getState().capture, "CONSENT_IS_KEPT").toBe(capture);

        const listing = Promise.withResolvers<void>();
        if (meanwhile === "deleted") {
          s.model.rows = [row(control, "Telemachus returns")];
          s.model.history = () => Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
        }
        s.model.list = async () => {
          await listing.promise;
          return Response.json({
            sessions: s.model.rows,
            retainedConversations:
              session || meanwhile === "deleted" ? [] : [{ id: "oar", created_at: 1 }],
          });
        };
        s.net.drop();
        s.net.recover();
        s.ui.connection.reconnectNow();
        await expect
          .poll(() => s.net.socket() !== s.socket && voice.state.getState().available)
          .toBe(true);
        const socket = s.net.socket()!;
        const starts = () => socket.frames("conversation_start");
        expect(starts(), "NOT_BEFORE_THE_CHECK").toEqual([]);
        listing.resolve();
        await deletions.validate([key]);
        if (meanwhile === "kept") {
          await expect
            .poll(starts, { message: "RESUMES_ONCE" })
            .toMatchObject([{ conversationId: PROFILE.conversationId }]);
          expect(voice.state.getState().active).toBe(true);
          return;
        }
        // A voice-only chat that left the list stays closed until its owner answers.
        if (!session) {
          expect(starts(), "NOT_WHILE_UNPROVEN").toEqual([]);
          socket.deliver({ type: "chat_retired", historyOwnerIds: ["oar"], generation: 2 });
        }
        await frame();
        expect(starts(), "NEVER_FOR_A_DELETED_CHAT").toEqual([]);
        expect(voice.state.getState().active).toBe(false);
      },
    );

test("voice the host stopped starts again on the same socket only when the user resumes it", async (ctx) => {
  const s = await scene(ctx);
  const voice = s.ui.connection.conversation;
  s.ui.stores.chat.getState().setActiveSession(control);
  s.socket.deliver(voiceHello());
  voice.enter();
  voice.start();
  s.socket.deliver({
    ...PROFILE,
    sessionId: control,
    requestId: s.socket.frames("conversation_start")[0]!.requestId,
  });
  voice.mute();
  s.socket.deliver({
    type: "conversation_closed",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    reason: "stopped",
  });
  expect(voice.state.getState().capture, "A_MUTED_MICROPHONE_STAYS_MUTED").toBe("muted");
  expect(s.socket.frames("conversation_start")).toHaveLength(1);
  voice.resume();
  expect(s.socket.frames("conversation_start"), "EXPLICIT_RESUME").toHaveLength(2);
});

test("voice in a chat nothing names ends when the host stops it", async (ctx) => {
  const s = await scene(ctx);
  const voice = s.ui.connection.conversation;
  s.ui.stores.chat.getState().clearMessages();
  s.model.voice = true;
  s.socket.deliver(voiceHello());
  voice.enter();
  voice.start();
  s.socket.deliver({
    ...PROFILE,
    sessionId: undefined,
    requestId: s.socket.frames("conversation_start")[0]!.requestId,
  });
  expect(voice.state.getState().profile?.conversationId).toBe(PROFILE.conversationId);
  s.socket.deliver({
    type: "conversation_closed",
    conversationId: PROFILE.conversationId,
    epoch: 1,
    reason: "stopped",
  });
  expect(voice.state.getState().active, "NOTHING_TO_CHECK_MEANS_NO_RESTART").toBe(false);
});

for (const ownerId of [target, "oar"])
  test(
    "a correlated retained-history read can adopt a live native session for owner " + ownerId,
    async (ctx) => {
      const s = await scene(ctx);
      const { chat, deletions } = s.ui.stores;
      const key = "dialogue:" + target;
      chat.getState().setHistoryOwner(key, target);
      chat.getState().setActiveSession(key);
      s.socket.deliver(voiceHello());
      await deletions.validate([key]);
      expect(deletions.getState().validating.has(key)).toBe(true);
      const previous = s.socket.frames("dialogue_read").at(-1)!;
      expect(previous.ownerId).toBe(target);
      await press("Check again");
      const read = s.socket.frames("dialogue_read").at(-1)!;
      expect(read.requestId).not.toBe(previous.requestId);
      expect(read.ownerId).toBe(target);
      const result = {
        type: "dialogue_history",
        sessionId: control,
        ownerId,
        generation: 4,
        coverage: "complete",
        records: [],
        through: 0,
      };
      s.socket.deliver({ ...result, requestId: "unrelated" });
      s.socket.deliver({ ...result, requestId: previous.requestId });
      expect(chat.getState().activeSessionId).toBe(key);
      expect(deletions.getState().validating.has(key)).toBe(true);
      s.socket.deliver({ ...result, requestId: read.requestId });
      expect(
        chat.getState().activeSessionId,
        "correlated adoption reopens the native session",
      ).toBe(control);
      expect(deletions.getState().validating.has(key)).toBe(false);
      expect(s.socket.frames("conversation_start")).toHaveLength(0);
    },
  );

for (const status of ["partial", "removed"] as const)
  test(
    "a reloaded owner retry verifies the latest receipt after a failed read: " + status,
    async (ctx) => {
      const s = await scene(ctx);
      s.model.list = () =>
        Response.json({
          sessions: s.model.rows,
          retainedConversations: [{ id: target, created_at: Date.UTC(2026, 6, 12), generation: 3 }],
        });
      await s.ui.stores.sessions.getState().refresh();
      s.model.post = (op) => receipt(op.operationId, "partial");
      await review("dialogue:" + target);
      await press("Delete chat");
      await expect
        .poll(() => s.ui.stores.deletions.getState().operations[0]?.receipt?.status)
        .toBe("partial");
      s.dispose();
      s.model.read = () => new Response(null, { status: 503 });
      const restored = await s.tab();
      await expect.poll(() => s.reads.length).toBe(1);
      await details();
      await press("Retry removal");
      const operation = () => restored.ui.stores.deletions.getState().operations[0];
      await expect.poll(() => operation()?.asking).toBe(false);
      expect(s.posts).toHaveLength(1);
      s.model.read = (id) => receipt(id, status);
      s.model.post = (op) => receipt(op.operationId, "removed");
      await press("Retry removal");
      expect(s.reads, "retry verifies a held owner receipt first").toEqual(
        Array(3).fill(s.posts[0]!.operationId),
      );
      await expect.poll(() => operation()?.receipt?.status).toBe("removed");
      expect(s.posts).toEqual(status === "partial" ? [s.posts[0], s.posts[0]] : [s.posts[0]]);
    },
  );

test("Check again replaces a stuck listing and superseded history cannot retire live work", async (ctx) => {
  const s = await scene(ctx);
  const { chat, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  chat.getState().addUserMessage(target, marker);
  const gate = Promise.withResolvers<void>();
  let attempts = 0;
  s.model.list = async () => {
    attempts++;
    if (attempts === 1) {
      await gate.promise;
      return Response.json({ sessions: [] });
    }
    return Response.json({ sessions: s.model.rows });
  };
  s.model.history = () => Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
  const old = deletions.validate([target, control]);
  try {
    await press("Check again");
    await expect
      .poll(() => deletions.getState().validating.has(target), {
        message: "retry releases the active chat",
      })
      .toBe(false);
    expect(attempts, "retry must not join a wedged request").toBeGreaterThan(1);
    expect(deletions.getState().validating.has(control), "retry releases the other chat").toBe(
      false,
    );
  } finally {
    gate.resolve();
    await old;
  }
  expect(deletions.known(target)).toBe(false);
  expect(deletions.known(control)).toBe(false);
  expect(chat.getState().activeSessionId).toBe(target);
});

test("a replaced history check cannot release queued frames or retire the verified chat", async (ctx) => {
  const s = await scene(ctx);
  const { chat, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  chat.getState().addUserMessage(target, marker);
  const history = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  s.model.list = () => Response.json({ sessions: [] });
  s.model.history = () => {
    started.resolve();
    return history.promise;
  };
  const old = deletions.validate([target]);
  await started.promise;
  let released = false;
  expect(
    deletions.defer(target, () => {
      released = true;
    }),
  ).toBe(true);
  try {
    s.model.list = null;
    await press("Check again");
    await expect.poll(() => deletions.getState().validating.has(target)).toBe(false);
  } finally {
    history.resolve(Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 }));
    await old;
  }
  expect(released).toBe(false);
  expect(deletions.known(target)).toBe(false);
  expect(chat.getState().activeSessionId).toBe(target);
});

test("retirement revokes accepted follow-up previews only for the target", async (ctx) => {
  const fetchBlob = globalThis.fetch.bind(globalThis);
  const s = await scene(ctx);
  const { followUp } = s.ui.stores;
  const urls = [target, control].map((id) => {
    const previewUrl = URL.createObjectURL(new Blob([id]));
    followUp.getState().addLocal(id, {
      requestId: id,
      text: marker,
      queuedAt: 1,
      source: "typed",
      attachments: [{ previewUrl, mediaType: "image/png" }],
    });
    followUp.getState().markAccepted(id);
    return previewUrl;
  });
  const read = (url: string) =>
    fetchBlob(url).then(
      (r) => r.text(),
      () => null,
    );
  try {
    expect(await read(urls[0]!)).toBe(target);
    s.socket.deliver(gone);
    expect(followUp.getState().local[target]).toBeUndefined();
    expect(await read(urls[0]!), "retired preview URL is revoked").toBeNull();
    expect(await read(urls[1]!)).toBe(control);
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
  }
});

test("the mounted desktop list revalidates a list-only row after a disconnected deletion", async (ctx) => {
  const s = await scene(ctx);
  expect(find('[data-session="ithaca"]')).not.toBeNull();
  expect(s.ui.stores.chat.getState().buffers[target]).toBeUndefined();
  s.net.drop();
  s.model.rows = [row(control, "Telemachus returns")];
  s.model.history = () => Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
  s.net.recover();
  s.ui.connection.reconnectNow();
  await expect
    .poll(
      () =>
        s.net.socket() !== s.socket && s.ui.stores.connection.getState().wsStatus === "connected",
    )
    .toBe(true);
  await expect
    .poll(() => s.ui.stores.deletions.known(target), {
      message: "list-only chat rechecked on reconnect",
    })
    .toBe(true);
  expect(s.ui.stores.sessions.getState().sessions.map((s) => s.id)).toEqual([control]);
  await expect.poll(() => find('[data-session="ithaca"]')).toBeNull();
  expect(document.body.innerHTML).not.toContain(marker);
});

for (const width of [1280, 390])
  test(`the mounted list keeps its rows through a reconnect whose reads are slow and then fail, ${width} px`, async (ctx) => {
    const s = await scene(ctx, width);
    const { sessions, connection } = s.ui.stores;
    const rows = () =>
      [...document.querySelectorAll<HTMLElement>("[data-session]")]
        .filter((el) => el.getClientRects().length)
        .map((el) => el.dataset.session);
    const says = (words: string) => document.body.textContent!.includes(words);
    await expect.poll(rows).toEqual([target, control]);
    // Whatever the pane shows between two frames counts, not only the end.
    const seen = new Set<string>();
    const watch = new MutationObserver(() => {
      seen.add(rows().join());
      if (says("No sessions")) seen.add("placeholder");
    });
    const slow = Promise.withResolvers<Response>();
    const next = Promise.withResolvers<Response>();
    s.model.list = () => slow.promise;
    void sessions.getState().refresh();
    await frame();
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    try {
      s.net.drop();
      await expect.poll(() => connection.getState().wsStatus).not.toBe("connected");
      s.model.list = () => next.promise;
      s.net.recover();
      s.ui.connection.reconnectNow();
      await expect.poll(() => connection.getState().wsStatus).toBe("connected");
      await frame();
      expect(sessions.getState().loading, "still waiting for the earlier read").toBe(true);
      expect(rows()).toEqual([target, control]);
      slow.resolve(Response.json({ sessions: [row(target, "Read before the drop")] }));
      next.resolve(new Response(null, { status: 503 }));
      await expect.poll(() => says("Could not refresh sessions. Please retry.")).toBe(true);
      expect(rows()).toEqual([target, control]);
    } finally {
      watch.disconnect();
      slow.resolve(new Response(null, { status: 503 }));
      next.resolve(new Response(null, { status: 503 }));
    }
    expect([...seen], "EMPTIED_BETWEEN_FRAMES").toEqual([`${target},${control}`]);
    expect(says("Read before the drop")).toBe(false);
    s.model.list = () => Response.json({ sessions: [row(control, "Telemachus returns")] });
    await sessions.getState().refresh();
    await expect.poll(rows).toEqual([control]);
    // Another login starts from nothing, and says it is loading rather than empty.
    const other = Promise.withResolvers<Response>();
    s.model.list = () => other.promise;
    s.net.socket()!.deliver(hello("telemachus"));
    await expect.poll(rows).toEqual([]);
    expect(says("No sessions"), "not an empty account yet").toBe(false);
    other.resolve(Response.json({ sessions: [] }));
    await expect.poll(() => says("No sessions yet")).toBe(true);
  });

test("final confirmation has a deadline for the principal read and ignores its late success", async (ctx) => {
  const s = await scene(ctx);
  await review();
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
  const deadline = new AbortController();
  const held = Promise.withResolvers<Response>();
  const limits: number[] = [];
  let signal: AbortSignal | undefined;
  let asked = false;
  s.model.principals = async (init) => {
    asked = true;
    signal = init.signal ?? undefined;
    return held.promise;
  };
  try {
    AbortSignal.timeout = (ms) => {
      limits.push(ms);
      return deadline.signal;
    };
    await press("Delete chat");
    await expect.poll(() => asked).toBe(true);
    expect(signal, "principal verification must have a deadline").toBeInstanceOf(AbortSignal);
    expect(limits).toContain(10_000);
    deadline.abort();
    await expect.poll(current).toBe("Try again");
    expect(signal?.aborted).toBe(true);
    expect(s.posts).toHaveLength(0);
    expect(indicator()).toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => find("[data-delete-review]")).toBeNull();
  } finally {
    Object.defineProperty(AbortSignal, "timeout", descriptor);
    held.resolve(
      Response.json({
        principals: [{ id: owner, label: "Odysseus", is_own: true, kind: "owner" }],
      }),
    );
  }
  await frame();
  expect(s.posts, "late owner reply cannot submit").toHaveLength(0);
  expect(s.storage().some(([key]) => key.includes("chat-deletions:"))).toBe(false);
});

for (const pending of [true, false])
  test(
    "a selected unbound draft replaces the closed view: " + (pending ? "unconfirmed" : "retired"),
    async (ctx) => {
      const s = await scene(ctx);
      const { chat, drafts, deletions } = s.ui.stores;
      const draft = drafts.getState().fresh;
      drafts.getState().edit(draft, null, { text: "Penelope waits" });
      chat.getState().setActiveSession(target);
      if (pending) {
        await drop();
        await press("Close");
      } else s.socket.deliver(gone);
      await expect.poll(() => !find("[data-composer]")).toBe(true);
      const button = find("[data-draft-row] button.bk-row")!;
      expect(button).not.toBeNull();
      await userEvent.click(button);
      expect(drafts.getState().fresh).toBe(draft);
      expect(
        deletions.getState().closedView,
        "draft selection must release the closed view",
      ).toBeNull();
      await expect
        .poll(() => document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.value)
        .toBe("Penelope waits");
      expect(deletions.blocked(target)).toBe(true);
      expect(s.socket.frames("chat_message")).toHaveLength(0);
    },
  );

test("another tab's retirement advances O2 even if a not-admitted read arrives afterward", async (ctx) => {
  const s = await scene(ctx);
  await drop();
  await press("Close");
  const { deletions } = s.ui.stores;
  const gate = Promise.withResolvers<Response>();
  const op = deletions.getState().operations[0]!;
  s.model.read = () => gate.promise;
  const checking = deletions.check(op);
  const key = s.prefix + ":retired-chat:v1:" + target;
  localStorage.setItem(key, "1");
  window.dispatchEvent(
    new StorageEvent("storage", { key, newValue: "1", storageArea: localStorage }),
  );
  gate.resolve(missing());
  await checking;
  expect(deletions.known(target)).toBe(true);
  expect(
    deletions.getState().operations[0]?.closed,
    "a peer fence records closure without a receipt",
  ).toBeDefined();
  await details();
  await expect.poll(() => document.body.textContent).toContain("Closed · removal not confirmed");
  expect(byText("Retry removal")).toBeDefined();
  expect(byText("Check now")).toBeUndefined();
  const verified = Promise.withResolvers<Response>();
  s.model.history = () => verified.promise;
  await press("Retry removal");
  await expect.poll(() => deletions.getState().operations[0]?.asking).toBe(true);
  verified.resolve(Response.json({ id: target, messages: [] }));
  await expect.poll(() => deletions.getState().operations[0]?.asking).toBe(false);
  expect(s.posts, "a peer fence alone cannot authorize a POST").toHaveLength(1);
});

test("a peer's early not-admitted read cannot lose a later partial POST on reload", async (ctx) => {
  const s = await scene(ctx);
  const post = Promise.withResolvers<Response>();
  s.model.post = () => post.promise;
  s.model.read = missing;
  await review();
  await press("Delete chat");
  await expect.poll(() => s.posts.length).toBe(1);
  const id = s.posts[0]!.operationId;
  const peer = await s.tab();
  await expect.poll(() => peer.ui.stores.deletions.getState().operations.length).toBe(0);
  expect(s.reads).toEqual([id]);
  peer.dispose();
  post.resolve(receipt(id, "partial"));
  await expect
    .poll(() => s.ui.stores.deletions.getState().operations[0]?.receipt?.status)
    .toBe("partial");
  s.dispose();
  s.model.read = () => new Response(null, { status: 503 });
  const restored = await s.tab();
  expect(
    restored.ui.stores.deletions.getState().operations[0]?.receipt?.status,
    "unfinished admission survives the earlier peer read",
  ).toBe("partial");
  await details();
  await expect.poll(() => !!byText("Retry removal")).toBe(true);
  expect(s.posts).toHaveLength(1);
});

test("a restored retained owner closed elsewhere settles an absent request without a POST", async (ctx) => {
  const s = await scene(ctx);
  s.model.list = () =>
    Response.json({
      sessions: s.model.rows,
      retainedConversations: [{ id: target, created_at: Date.UTC(2026, 6, 12), generation: 3 }],
    });
  await s.ui.stores.sessions.getState().refresh();
  const key = "dialogue:" + target;
  await review(key);
  await press("Delete chat");
  await waitForChecking();
  s.socket.deliver({ type: "chat_retired", historyOwnerIds: [target], generation: 4 });
  await expect.poll(() => s.ui.stores.deletions.known(key)).toBe(true);
  s.dispose();
  s.model.read = () => new Response(null, { status: 503 });
  const restored = await s.tab();
  const { deletions } = restored.ui.stores;
  await expect.poll(() => deletions.getState().operations[0]?.asking).toBe(false);
  s.model.read = missing;
  await details();
  await press("Retry removal");
  await expect.poll(() => s.reads.length).toBe(2);
  await expect.poll(() => deletions.getState().operations[0]?.asking !== true).toBe(true);
  expect(
    deletions.getState().operations,
    "the absent owner request has no cleanup to retry",
  ).toEqual([]);
  expect(deletions.known(key)).toBe(true);
  expect(s.posts).toHaveLength(1);
  restored.dispose();
  const again = await s.tab();
  expect(again.ui.stores.deletions.getState().operations).toEqual([]);
  expect(again.ui.stores.deletions.blocked(key)).toBe(true);
  expect(s.reads).toEqual([s.posts[0]!.operationId, s.posts[0]!.operationId]);
});

test("Check again replaces a discarded history once on the same socket", async (ctx) => {
  const s = await scene(ctx);
  const { chat, deletions } = s.ui.stores;
  const resumes = () => s.socket.frames("session_resume").filter((m) => m.sessionId === target);
  chat.getState().setActiveSession(target);
  await expect.poll(() => resumes().length).toBe(1);
  const held = Promise.withResolvers<Response>();
  s.model.list = () => held.promise;
  const check = deletions.validate([target]);
  const history = (content: string) =>
    s.socket.deliver({
      type: "session_history",
      sessionId: target,
      messages: [{ role: "user", content, toolCalls: [] }],
    });
  history(marker);
  s.socket.deliver({ type: "status", sessionId: target, status: "idle" });
  held.resolve(Response.json({ sessions: [] }));
  await check;
  expect(deletions.getState().validating.has(target)).toBe(true);
  expect(resumes()).toHaveLength(1);
  s.model.list = null;
  await press("Check again");
  await expect.poll(() => deletions.getState().validating.has(target)).toBe(false);
  expect(resumes(), "a discarded transcript needs one replacement read").toHaveLength(2);
  expect(JSON.stringify(chat.getState().buffers[target] ?? {})).not.toContain(marker);
  history("Penelope checks the sails");
  s.socket.deliver({ type: "status", sessionId: target, status: "idle" });
  await expect.poll(() => document.body.textContent).toContain("Penelope checks the sails");
  await deletions.validate([target]);
  expect(resumes()).toHaveLength(2);
  expect(s.socket.frames("chat_message")).toHaveLength(0);
});

const field = () => document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
type Mounted = Awaited<ReturnType<typeof scene>>;

async function sendText(s: Mounted, question = false) {
  s.ui.stores.chat.getState().setActiveSession(target);
  s.socket.deliver({ type: "session_history", sessionId: target, messages: [] });
  if (question)
    s.socket.deliver({
      type: "ask_user_request",
      sessionId: target,
      requestId: "sail",
      turnId: "voyage",
      questions: [
        {
          question: "Which harbour first?",
          header: "Harbour",
          multiSelect: false,
          options: [
            { label: "Ithaca", description: "Home" },
            { label: "Pylos", description: "Nestor" },
          ],
        },
      ],
    });
  await frame();
  await userEvent.fill(field(), marker);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => field()?.value).toBe("");
}

function switchLogin(s: Mounted, login: string) {
  s.model.login = login;
  s.socket.deliver(hello(login));
}

test("Arrow Up recalls a prompt in its own live draft", async (ctx) => {
  const s = await scene(ctx);
  await sendText(s);
  await userEvent.click(field());
  await userEvent.keyboard("{ArrowUp}");
  expect(field().value).toBe(marker);
});

for (const change of ["background retirement", "login return"] as const)
  test("Arrow Up cannot recall a prompt after " + change, async (ctx) => {
    const s = await scene(ctx);
    await sendText(s);
    expect(s.socket.frames("chat_message")).toHaveLength(1);
    const { chat, drafts, deletions } = s.ui.stores;
    if (change === "background retirement") {
      chat.getState().setActiveSession(control);
      await frame();
      s.socket.deliver(gone);
    } else {
      switchLogin(s, "telemachus");
      switchLogin(s, owner);
      await expect.poll(() => deletions.getState().validating.has(target)).toBe(false);
    }
    await frame();
    await userEvent.click(field());
    await userEvent.keyboard("{ArrowUp}");
    expect(field().value, "a recalled prompt belongs to the original chat and login").toBe("");
    expect(JSON.stringify(drafts.getState().drafts)).not.toContain(marker);
  });

for (const change of ["chat", "login return", "new draft"] as const)
  test("a queued insertion cannot cross a " + change, async (ctx) => {
    const s = await scene(ctx);
    const { chat, drafts } = s.ui.stores;
    if (change !== "new draft") chat.getState().setActiveSession(target);
    await frame();
    chat.getState().requestComposerInsert(marker);
    if (change === "chat") chat.getState().setActiveSession(control);
    else if (change === "new draft") drafts.getState().newChat();
    else {
      switchLogin(s, "telemachus");
      switchLogin(s, owner);
    }
    await frame();
    await frame();
    expect(
      JSON.stringify(drafts.getState().drafts),
      "discard stale insertion before editing",
    ).not.toContain(marker);
    expect(chat.getState().composerInsert).toBeNull();
    chat.getState().requestComposerInsert("Wait for the crew");
    await expect.poll(() => field()?.value).toBe("Wait for the crew");
  });

for (const change of ["chat", "login", "login return", "none"] as const)
  test(
    "a delayed typed answer returns only to its own draft and login – " + change,
    async (ctx) => {
      const s = await scene(ctx);
      const { chat, drafts, deletions } = s.ui.stores;
      const store = s.ui.answerStorage!;
      const write = store.put;
      const hold = Promise.withResolvers<void>();
      let waiting = false;
      store.put = async (item) => {
        waiting = true;
        await hold.promise;
        if (change === "chat" || change === "none") throw new Error("storage full");
        await write(item);
      };
      try {
        if (change === "login return" || change === "none") {
          drafts.setState({ snapshotsOn: true });
          s.ui.stores.connection.setState({ chatRequestAck: true });
        }
        const submitted = vi.spyOn(s.ui.answers, "submit");
        await sendText(s, true);
        await expect.poll(() => waiting).toBe(true);
        const original = drafts.getState().idFor(target);
        if (change === "chat" || change === "login") chat.getState().setActiveSession(control);
        if (change.startsWith("login")) switchLogin(s, "telemachus");
        if (change === "login return") switchLogin(s, owner);
        await expect.poll(() => deletions.getState().validating.size).toBe(0);
        await frame();
        hold.resolve();
        await submitted.mock.results[0]!.value;
        await frame();
        await frame();
        expect(field().value, "the current draft must not receive someone else's answer").toBe(
          change === "none" ? marker : "",
        );
        expect(drafts.getState().drafts[original]?.text ?? "").toBe(
          change === "none" || change === "chat" ? marker : "",
        );
        expect(s.socket.frames("ask_user_response")).toEqual([]);
        expect(s.socket.frames("ask_answer_status")).toEqual([]);
        expect(s.ui.answers.held()).toEqual([]);
        expect(await store.load()).toEqual([]);
        submitted.mockRestore();
      } finally {
        hold.resolve();
        store.put = write;
      }
    },
  );

for (const back of [false, true])
  test("a late POST 401 cannot expire a replacement login, return = " + back, async (ctx) => {
    const s = await scene(ctx);
    const response = Promise.withResolvers<Response>();
    s.model.post = () => response.promise;
    await review();
    await press("Delete chat");
    await expect.poll(() => s.posts.length).toBe(1);
    switchLogin(s, "telemachus");
    if (back) switchLogin(s, owner);
    await frame();
    expect(s.ui.stores.connection.getState().wsStatus).toBe("connected");
    response.resolve(new Response(null, { status: 401 }));
    await frame();
    expect(
      s.ui.authLock.state.getState().phase,
      "the old request cannot lock the newer sign-in",
    ).toBe("active");
    s.model.principals = async () => new Response(null, { status: 401 });
    await s.ui.api.principals().catch(() => {});
    await expect.poll(() => s.ui.authLock.state.getState().phase).toBe("locked");
    expect(s.posts).toHaveLength(1);
  });

for (const slow of [false, true])
  test(
    "first live hello rechecks the actual owner's skipped offline answer, prior validation pending = " +
      slow,
    async (ctx) => {
      const s = await scene(ctx);
      const store = s.ui.answerStorage!;
      await s.ui.answers.start();
      s.dispose();
      const id = crypto.randomUUID();
      await store.setPrincipalKey("telemachus");
      await store.put({
        v: 1,
        submissionId: id,
        requestId: "sail",
        turnId: "voyage",
        sessionId: target,
        principalKey: owner,
        payload: { kind: "ask_user", answers: { course: marker } },
        submittedAt: Date.now(),
        sent: false,
      });
      const earlier = Promise.withResolvers<Response>();
      if (slow) {
        await store.put({
          v: 1,
          submissionId: crypto.randomUUID(),
          requestId: "return",
          turnId: "harbour",
          sessionId: control,
          principalKey: "telemachus",
          payload: { kind: "ask_user", answers: { course: "Wait for the crew" } },
          submittedAt: Date.now(),
          sent: false,
        });
        s.model.list = () => earlier.promise;
      }
      s.model.rows = [row(control, "Telemachus returns")];
      const history = Promise.withResolvers<Response>();
      s.model.history = () => history.promise;
      const greeting = Promise.withResolvers<void>();
      s.model.greeting = greeting.promise;
      const made = Promise.withResolvers<typeof s.ui>();
      const opening = s.tab(async (ui) => made.resolve(ui));
      const ui = await made.promise;
      if (slow) {
        // The device's last login is restored while no host has named one.
        await expect.poll(() => ui.stores.deletions.getState().validating.has(control)).toBe(true);
        s.model.list = null;
      } else await ui.answers.start();
      expect(ui.answers.held()).toEqual([]);
      expect(ui.stores.chat.getState().deliveries.sail).toBeUndefined();
      expect(await store.load()).toHaveLength(slow ? 2 : 1);
      greeting.resolve();
      await expect.poll(() => ui.stores.deletions.getState().principal).toBe(owner);
      // The other login's answer arrives after the switch.
      earlier.resolve(Response.json({ sessions: s.model.rows }));
      const { socket } = await opening;
      await expect
        .poll(() => ui.stores.deletions.getState().validating.has(target), {
          message: "first live hello must validate the skipped queue",
        })
        .toBe(true);
      expect(ui.stores.chat.getState().deliveries.sail).toBeUndefined();
      expect(socket.frames("ask_answer_status")).toEqual([]);
      history.resolve(Response.json({ id: target, messages: [{ role: "user", content: marker }] }));
      await expect
        .poll(() => socket.frames("ask_answer_status"))
        .toEqual([
          { type: "ask_answer_status", sessionId: target, submissionId: id, requestId: "sail" },
        ]);
      expect(ui.answers.held()).toMatchObject([{ submissionId: id, owned: true }]);
      expect(ui.stores.chat.getState().deliveries.sail?.submissionId).toBe(id);
      expect(socket.frames("ask_user_response")).toEqual([]);
      expect(ui.stores.chat.getState().deliveries.return).toBeUndefined();
      expect(await store.load()).toMatchObject([{ submissionId: id }]);
    },
  );

for (const stage of ["request", "body"] as const)
  test(
    "an uncooperative POST " + stage + " enters recovery at exactly ten seconds",
    async (ctx) => {
      const s = await scene(ctx);
      await review();
      const held = Promise.withResolvers<Response>();
      const deadlines = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
      const { deletions } = s.ui.stores;
      let reading = false;
      s.model.post = (request) => {
        if (stage === "request") return held.promise;
        const response = receipt(request.operationId, "partial");
        response.json = async () => {
          reading = true;
          return (await held.promise).json();
        };
        return response;
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        AbortSignal.timeout = (ms) => {
          const deadline = new AbortController();
          setTimeout(() => deadline.abort(), ms);
          return deadline.signal;
        };
        await press("Delete chat");
        await expect
          .poll(() => (stage === "request" ? s.posts.length === 1 : reading), { interval: 0 })
          .toBe(true);
        await vi.advanceTimersByTimeAsync(9999);
        expect(deletions.getState().operations[0]?.asking).toBe(true);
        expect(deletions.blocked(target)).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(
          deletions.getState().operations[0]?.asking,
          "release the sending overlay at 10000 ms",
        ).toBe(false);
        expect(deletions.blocked(target)).toBe(true);
        await waitForChecking();
        await userEvent.keyboard("{Escape}");
        await expect.poll(() => find("[data-delete-review]"), { interval: 0 }).toBeNull();
      } finally {
        Object.defineProperty(AbortSignal, "timeout", deadlines);
        vi.useRealTimers();
        held.resolve(receipt(s.posts[0]!.operationId, "partial"));
      }
      await frame();
      await details();
      expect(byText("Retry removal")).toBeUndefined();
      await press("Check now");
      expect(s.reads).toEqual([s.posts[0]!.operationId]);
      expect(s.posts).toHaveLength(1);
    },
  );

test("late replies cannot reopen a removal completed by another tab", async (ctx) => {
  const s = await scene(ctx);
  const post = Promise.withResolvers<Response>();
  s.model.post = () => post.promise;
  await review();
  await press("Delete chat");
  await expect.poll(() => s.posts.length).toBe(1);
  const id = s.posts[0]!.operationId;
  s.model.read = () => receipt(id, "removed");
  const peer = await s.tab();
  await expect
    .poll(() => peer.ui.stores.deletions.getState().operations[0]?.receipt?.status)
    .toBe("removed");
  post.resolve(receipt(id, "partial"));
  await expect
    .poll(() => s.ui.stores.deletions.getState().operations[0]?.asking !== true)
    .toBe(true);
  expect(
    s.ui.stores.deletions.getState().operations,
    "the live tab drops the stale removal handle",
  ).toEqual([]);
  expect(peer.ui.stores.deletions.getState().operations[0]?.receipt?.status).toBe("removed");
  expect(s.storage().some(([key]) => key.includes("chat-deletions:"))).toBe(false);
  await frame();
  await expect.poll(() => !!peer.host.querySelector(".bk-status-indicator-btn")).toBe(true);
  expect(s.host.querySelector(".bk-status-indicator-btn")).toBeNull();
  expect(indicator()?.getAttribute("aria-label")).toContain("Chat removed from this brain");
  expect(byText("Retry removal")).toBeUndefined();
  peer.dispose();
  s.dispose();
  s.model.read = () => new Response(null, { status: 503 });
  const again = await s.tab();
  expect(
    again.ui.stores.deletions.getState().operations,
    "a stale partial POST does not reopen a peer's finished removal",
  ).toEqual([]);
  expect(again.ui.stores.deletions.blocked(target)).toBe(true);
  expect(s.posts).toHaveLength(1);
});

for (const notified of [false, true])
  test(
    "a completed peer removal bars a verified retry, storage event = " + notified,
    async (ctx) => {
      const s = await scene(ctx);
      s.model.post = (op) => receipt(op.operationId, "partial");
      await review();
      await press("Delete chat");
      const { deletions } = s.ui.stores;
      await expect.poll(() => deletions.getState().operations[0]?.receipt?.status).toBe("partial");
      const stale = deletions.getState().operations[0]!;
      s.model.read = (id) => receipt(id, "removed");
      const peer = await s.tab();
      await expect
        .poll(() => peer.ui.stores.deletions.getState().operations[0]?.receipt?.status)
        .toBe("removed");
      if (notified) {
        const key = s.prefix + ":retired-chat:v1:" + target;
        window.dispatchEvent(
          new StorageEvent("storage", { key, newValue: "removed", storageArea: localStorage }),
        );
        expect(
          deletions.getState().operations,
          "a completed peer removal ends the live retry",
        ).toEqual([]);
      }
      await deletions.retry(stale);
      expect(s.posts, "a stale verified retry cannot send another POST").toHaveLength(1);
      expect(deletions.getState().operations).toEqual([]);
      expect(peer.ui.stores.deletions.getState().operations[0]?.receipt?.status).toBe("removed");
      expect(s.storage().some(([key]) => key.includes("chat-deletions:"))).toBe(false);
    },
  );
test("an older not-admitted read cannot forget a peer's newly stored receipt", async (ctx) => {
  const s = await scene(ctx);
  const post = Promise.withResolvers<Response>();
  const check = Promise.withResolvers<Response>();
  s.model.post = () => post.promise;
  s.model.read = () => check.promise;
  await review();
  await press("Delete chat");
  await expect.poll(() => s.posts.length).toBe(1);
  const id = s.posts[0]!.operationId;
  const peer = await s.tab();
  await expect.poll(() => s.reads.length).toBe(1);
  post.resolve(receipt(id, "partial"));
  await expect
    .poll(() => s.ui.stores.deletions.getState().operations[0]?.receipt?.status)
    .toBe("partial");
  check.resolve(missing());
  await expect
    .poll(() => peer.ui.stores.deletions.getState().operations[0]?.asking !== true)
    .toBe(true);
  expect(
    peer.ui.stores.deletions.getState().operations[0]?.receipt?.status,
    "the late peer read keeps the newer receipt",
  ).toBe("partial");
  peer.dispose();
  s.dispose();
  s.model.read = () => new Response(null, { status: 503 });
  const again = await s.tab();
  expect(again.ui.stores.deletions.getState().operations[0]?.receipt?.status).toBe("partial");
  expect(s.posts).toHaveLength(1);
});

test("a live view recovers the saved composer focus after validation ends", async (ctx) => {
  const s = await scene(ctx);
  const { chat, drafts, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  s.socket.deliver({
    type: "session_history",
    sessionId: target,
    messages: [{ role: "user", content: marker, toolCalls: [] }],
  });
  const draftId = drafts.getState().idFor(target);
  drafts.getState().edit(draftId, target, { text: marker });
  await frame();
  const field = find("textarea[data-composer]") as HTMLTextAreaElement;
  const gate = Promise.withResolvers<Response>();
  s.model.list = () => gate.promise;
  const check = deletions.validate([target]);
  await expect.poll(() => field.closest("[inert]") !== null).toBe(true);
  s.ui.localWork!.restore.setState({
    selection: { draftId, start: 2, end: 6 },
    focusId: "composer",
  });
  await frame();
  expect(document.activeElement).not.toBe(field);
  gate.resolve(Response.json({ sessions: s.model.rows }));
  await check;
  await frame();
  expect(document.activeElement === field, "an inert field cannot consume the saved focus").toBe(
    true,
  );
  expect([field.selectionStart, field.selectionEnd]).toEqual([2, 6]);
});

test("validating an already restored composer does not steal focus or undo later navigation", async (ctx) => {
  const s = await scene(ctx);
  const { chat, drafts, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  s.socket.deliver({
    type: "session_history",
    sessionId: target,
    messages: [{ role: "user", content: marker, toolCalls: [] }],
  });
  const draftId = drafts.getState().idFor(target);
  drafts.getState().edit(draftId, target, { text: marker });
  await frame();
  const field = find("textarea[data-composer]") as HTMLTextAreaElement;
  field.focus();
  field.setSelectionRange(2, 6);
  for (const move of [false, true]) {
    expect(document.activeElement === field).toBe(true);
    const gate = Promise.withResolvers<Response>();
    s.model.list = () => gate.promise;
    const check = deletions.validate([target]);
    await expect.poll(() => document.activeElement !== field).toBe(true);
    const other = sessionMenu("pylos")!;
    if (move) other.focus();
    gate.resolve(Response.json({ sessions: s.model.rows }));
    await check;
    await frame();
    expect(
      document.activeElement === (move ? other : field),
      "the live validation respects the last focus choice",
    ).toBe(true);
    expect([field.selectionStart, field.selectionEnd]).toEqual([2, 6]);
  }
});

test("a closing recovery tab cannot overwrite the next view's device identity", async (ctx) => {
  const s = await scene(ctx);
  s.dispose();
  const key = "brain-ui:work-tab:root:" + s.prefix;
  const closing = createBrainUiRoot({ request: s.net.request, storagePrefix: s.prefix });
  const tab = sessionStorage.getItem(key);
  expect(tab).toBeTruthy();
  closing.dispose();
  sessionStorage.setItem(key, "pylos");
  // Queue behind the actual claim so its callback has run before we check.
  await navigator.locks.request(key + ":" + tab, () => {});
  expect(sessionStorage.getItem(key), "a disposed tab cannot reclaim the new view").toBe("pylos");
});

for (const end of ["live", "retired", "login", "background"] as const)
  test("a refused typed answer during validation waits for its own chat – " + end, async (ctx) => {
    const s = await scene(ctx);
    const { chat, drafts, deletions } = s.ui.stores;
    const store = s.ui.answerStorage!;
    const write = store.put;
    const hold = Promise.withResolvers<void>();
    const check = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    store.put = async () => {
      started.resolve();
      await hold.promise;
      failed.resolve();
      throw new Error("storage full");
    };
    try {
      await sendText(s, true);
      await started.promise;
      const original = drafts.getState().idFor(target);
      s.model.list = () => check.promise;
      const checking = deletions.validate([target]);
      expect(deletions.getState().validating.has(target)).toBe(true);
      hold.resolve();
      await failed.promise;
      await frame();
      await frame();
      expect(drafts.getState().drafts[original]?.text ?? "", "no insertion before validation").toBe(
        "",
      );
      expect(chat.getState().deliveries.sail?.state).toBe("saving");
      if (end === "retired") s.socket.deliver(gone);
      if (end === "background") chat.getState().setActiveSession(control);
      s.model.list = null;
      if (end === "login") {
        switchLogin(s, "telemachus");
        switchLogin(s, owner);
      }
      if (end === "live") await deletions.recheck();
      check.resolve(Response.json({ sessions: s.model.rows }));
      await checking;
      await expect.poll(() => deletions.getState().validating.has(target)).toBe(false);
      await frame();
      await frame();
      store.put = write;
      if (end === "live" || end === "background") {
        expect(
          chat.getState().deliveries.sail?.state,
          "recover a refusal hidden by validation",
        ).toBe("notSaved");
        expect(drafts.getState().drafts[original]?.text).toBe(marker);
        expect(field()?.value).toBe(end === "live" ? marker : "");
        // Retry belongs to the question in view.
        if (end === "background") chat.getState().setActiveSession(target);
        await s.ui.answers.retry("sail");
        await expect.poll(() => s.socket.frames("ask_user_response").length).toBe(1);
      } else {
        expect(chat.getState().deliveries.sail?.state).toBe(
          end === "login" ? "signedOut" : undefined,
        );
        expect(JSON.stringify(drafts.getState().drafts)).not.toContain(marker);
        await s.ui.answers.retry("sail");
        expect(s.socket.frames("ask_user_response")).toEqual([]);
      }
    } finally {
      hold.resolve();
      check.resolve(Response.json({ sessions: [] }));
      store.put = write;
    }
  });

for (const otherLogin of [false, true])
  test(
    "a connected peer honors only its own login's unanswered deletion, other login = " + otherLogin,
    async (ctx) => {
      const first = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      ctx.onTestFinished(() => first.close());
      await expect.poll(() => first.call("ready")).toBe(true);
      const peer = await first.sibling();
      ctx.onTestFinished(() => peer.close());
      await expect.poll(() => peer.call("ready")).toBe(true);
      if (otherLogin) {
        await peer.call("otherAccount");
        await peer.reload();
        await expect.poll(() => peer.call("ready")).toBe(true);
      }
      await peer.call("preparePeer");
      await expect
        .poll(() => peer.call("evidence"))
        .toMatchObject({
          account: otherLogin ? "telemachus" : "odysseus",
          validating: false,
          composer: true,
          draft: marker,
        });
      if (!otherLogin) await peer.call("holdValidation");
      await first.call("holdPost");
      for (const name of ["More for " + marker, "Delete chat…", "Delete chat"])
        await expect.poll(() => first.call("click", name)).toBe(true);
      await expect.poll(() => first.call("evidence")).toMatchObject({ submitted: 1 });
      await expect.poll(() => peer.call("evidence")).toMatchObject({ observed: true });
      if (!otherLogin) {
        await peer.call("releaseValidation");
        expect(await peer.call("editWhileClosed")).toBe(false);
      }
      await peer.call("lateFrame");
      const whilePending = await peer.call("evidence");
      expect(whilePending, "connected peer fences before another hello").toMatchObject({
        blocked: !otherLogin,
        composer: otherLogin,
        listed: otherLogin,
        submitted: 0,
        draft: marker,
        late: otherLogin,
        handles: Number(!otherLogin),
        started: 0,
      });
      expect(await peer.call("click", "Retry removal")).toBe(false);
      if (!otherLogin) {
        expect(await peer.call("check")).toBe("settled");
        expect(
          await peer.call("evidence"),
          "a failed read cannot lift the connected peer's fence",
        ).toMatchObject({ blocked: true, submitted: 0, handles: 1, reads: 1 });
      }
      await first.call("refusePost");
      await expect
        .poll(() => peer.call("evidence"))
        .toMatchObject({
          blocked: false,
          validating: false,
          listed: true,
          submitted: 0,
          draft: marker,
          handles: 0,
          reads: otherLogin ? 0 : 2,
          late: otherLogin,
        });
      await peer.call("lateOperation");
      expect(
        await peer.call("evidence"),
        "a superseded storage event cannot close the live chat",
      ).toMatchObject({ blocked: false, handles: 0, submitted: 0 });
      if (!otherLogin) {
        await peer.call("reopen");
        await expect
          .poll(() => peer.call("evidence"))
          .toMatchObject({ composer: true, editor: marker, late: false, old: false });
        await peer.call("lateFrame");
        await expect.poll(() => peer.call("evidence")).toMatchObject({ late: true, old: false });
      }
      expect(await first.call("evidence")).toMatchObject({ submitted: 1 });
    },
    watchdogMs(90_000),
  );

for (const stage of ["opening", "listening", "draining", "other"] as const)
  test("a retired dictation cannot reach the next composer – " + stage, async (ctx) => {
    const s = await scene(ctx);
    const { chat, drafts, voice, connection } = s.ui.stores;
    chat.getState().setActiveSession(target);
    s.socket.deliver({ type: "session_history", sessionId: target, messages: [] });
    connection.getState().setVpnStatus("connected", owner);
    const discovery = primeDictation(s.ui, "fixture");
    const gate = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    s.model.speech = async (init) => {
      signal = init.signal ?? undefined;
      if (stage === "opening") await gate.promise;
      return Response.json({
        providerId: "fixture",
        url: "",
        expiresAt: Date.now() + 60_000,
        capabilities: discovery.providers[0]!.capabilities,
      });
    };
    let starts = 0;
    let stops = 0;
    let heard: (text: string) => void = () => {};
    const client = {
      async start() {
        starts++;
      },
      stop() {
        stops++;
      },
      drainAndStop() {
        return drain.promise;
      },
    };
    s.ui.asr.register("fixture", ({ onEvent }) => {
      heard = (text) => {
        onEvent({ type: "final", text, endsTurn: false });
        onEvent({ type: "partial", text: "and sail" });
      };
      return client;
    });
    const mic = '[aria-label^="Dictate"]';
    await expect.poll(() => !!find(mic)).toBe(true);
    await userEvent.click(find(mic)!);
    await expect.poll(() => signal).toBeInstanceOf(AbortSignal);
    if (stage !== "opening") {
      await expect.poll(() => starts).toBe(1);
      heard(marker);
      expect(voice.getState()).toMatchObject({ finalText: marker, partial: "and sail" });
      if (stage === "draining") {
        await expect.poll(() => !!find('[aria-label="Finish dictation"]')).toBe(true);
        await userEvent.click(find('[aria-label="Finish dictation"]')!);
        expect(voice.getState().draining).toBe(true);
      }
    }
    const seen: string[] = [];
    const off = voice.subscribe((v) => {
      if (v.reviewText || v.finalText || v.partial)
        seen.push(v.reviewText || v.finalText || v.partial);
    });
    if (stage === "opening") {
      // The submitting tab keeps a mounted composer even after closure.
      s.model.post = (op) => receipt(op.operationId, "removed");
      await review();
      await press("Delete chat");
      await expect.poll(() => s.ui.stores.deletions.known(target)).toBe(true);
      expect(signal?.aborted, "retirement cancels the session request").toBe(true);
    } else s.socket.deliver(stage === "other" ? { ...gone, sessionId: control } : gone);
    if (stage === "other") {
      off();
      expect(stops).toBe(0);
      providerEnded(s.ui.stores, client);
      await expect
        .poll(() => drafts.getState().drafts[drafts.getState().idFor(target)]?.text)
        .toBe(marker + " and sail");
      return;
    }
    if (stage !== "opening") await press("New chat");
    gate.resolve();
    await frame();
    heard("Late words");
    providerEnded(s.ui.stores, client);
    drain.resolve();
    await frame();
    off();
    expect(starts, "a late session response cannot start capture").toBe(
      Number(stage !== "opening"),
    );
    expect(seen, "neither a late transcript nor a drained take reaches review").toEqual([]);
    expect(voice.getState()).toMatchObject({
      mode: "idle",
      connecting: false,
      draining: false,
      reviewText: "",
      partial: "",
      finalText: "",
    });
    if (stage !== "opening") expect(stops).toBeGreaterThan(0);
    expect(find("[data-composer]")).not.toBeNull();
    expect(JSON.stringify(drafts.getState().drafts)).not.toContain(marker);
    expect(JSON.stringify(drafts.getState().drafts)).not.toContain("Late words");
  });

for (const result of ["live", "adopted", "retired"] as const)
  test("a voice-only profile waits for its owner on reconnect – " + result, async (ctx) => {
    const s = await scene(ctx);
    const { deletions } = s.ui.stores;
    const voice = s.ui.connection.conversation;
    s.model.voice = true;
    s.socket.deliver(voiceHello());
    voice.enter();
    voice.start();
    const first = s.socket.frames("conversation_start")[0]!;
    s.socket.deliver({
      ...PROFILE,
      sessionId: undefined,
      historyOwnerId: "oar",
      requestId: first.requestId,
    });
    expect(voice.state.getState().sessionId).toBeNull();
    expect(voice.state.getState().profile?.historyOwnerId).toBe("oar");
    const listing = Promise.withResolvers<void>();
    s.model.list = async () => {
      await listing.promise;
      return Response.json({
        sessions: s.model.rows,
        retainedConversations: result === "adopted" ? [] : [{ id: "oar", created_at: 1 }],
      });
    };
    s.net.drop();
    s.net.recover();
    s.ui.connection.reconnectNow();
    await expect
      .poll(() => s.net.socket() !== s.socket && voice.state.getState().available)
      .toBe(true);
    const socket = s.net.socket()!;
    const starts = () => socket.frames("conversation_start");
    expect(
      starts(),
      "a voice-only reconnect cannot send the previous conversation before validation",
    ).toEqual([]);
    expect(
      deletions.getState().validating.has("dialogue:oar"),
      "a live profile joins the reconnect checks",
    ).toBe(true);
    if (result === "retired")
      socket.deliver({ type: "chat_retired", historyOwnerIds: ["oar"], generation: 2 });
    listing.resolve();
    await deletions.validate(["dialogue:oar"]);
    if (result === "live") {
      expect(starts()).toMatchObject([{ conversationId: PROFILE.conversationId }]);
      await deletions.validate(["dialogue:oar"]);
      expect(starts()).toHaveLength(1);
    } else if (result === "adopted") {
      const read = socket.frames("dialogue_read").at(-1)!;
      expect(read.ownerId).toBe("oar");
      expect(starts()).toHaveLength(0);
      socket.deliver({
        type: "dialogue_history",
        requestId: read.requestId,
        ownerId: "mast",
        sessionId: target,
        coverage: "complete",
        generation: 1,
        through: 0,
        records: [],
      });
      expect(starts()).toMatchObject([{ conversationId: PROFILE.conversationId }]);
      socket.deliver({ ...gone, historyOwnerIds: [] });
      expect(voice.state.getState().active).toBe(false);
      expect(deletions.known("dialogue:oar")).toBe(true);
    } else {
      expect(starts()).toHaveLength(0);
      expect(voice.state.getState().active).toBe(false);
    }
  });

for (const sameLogin of [true, false])
  test(`an older host's transcript releases a kept voice chat only to its own login, same login = ${sameLogin}`, async (ctx) => {
    const s = await scene(ctx);
    const { deletions } = s.ui.stores;
    const voice = await voiceOnly(s);
    const starts = () => s.socket.frames("conversation_start").length;
    const before = starts();
    // Its first native session has taken the conversation over, so the list lacks it.
    // An older host offers it to the other login, who opens it.
    s.model.list = () =>
      Response.json({
        sessions: s.model.rows,
        retainedConversations: sameLogin ? [] : [{ id: "oar", created_at: 1 }],
      });
    const { chatDeletion: _, ...older } = voiceHello().capabilities;
    s.socket.deliver({
      ...voiceHello(),
      capabilities: older,
      principalKey: sameLogin ? owner : "telemachus",
    });
    if (!sameLogin) {
      await expect.poll(() => !!find('[data-session="dialogue:oar"] button.bk-row')).toBe(true);
      await userEvent.click(find('[data-session="dialogue:oar"] button.bk-row')!);
    }
    await deletions.recheck();
    expect(deletions.getState().validating.has("dialogue:oar")).toBe(true);
    const read = s.socket.frames("dialogue_read").at(-1)!;
    expect(read.ownerId).toBe("oar");
    s.socket.deliver({
      type: "dialogue_history",
      requestId: read.requestId,
      ownerId: "mast",
      sessionId: "scylla",
      coverage: "complete",
      generation: 1,
      through: 0,
      records: [],
    });
    expect(deletions.getState().validating.has("dialogue:oar")).toBe(!sameLogin);
    if (!sameLogin) {
      expect(starts(), "no other login resumes the voice").toBe(before);
      expect(voice.state.getState().sessionId).toBeNull();
    }
    expect(s.net.requests.filter((r) => r.url.includes("/chat-deletions"))).toEqual([]);
  });

const RESTORING = /Restoring listening/;
/** A voice-only chat the host no longer lists and cannot answer about, after a reconnect. */
async function heldVoice(ctx: TestContext, muted: boolean, width = 1280) {
  const s = await scene(ctx, width);
  const { chat, deletions } = s.ui.stores;
  const voice = s.ui.connection.conversation;
  chat.getState().clearMessages();
  s.model.voice = true;
  s.socket.deliver(voiceHello());
  voice.enter();
  voice.start();
  s.socket.deliver({
    ...PROFILE,
    sessionId: undefined,
    historyOwnerId: "oar",
    requestId: s.socket.frames("conversation_start")[0]!.requestId,
  });
  if (muted) voice.mute();
  if (width < 1280) s.draw(false);
  const { capture } = voice.state.getState();
  const said: string[] = [];
  ctx.onTestFinished(
    voice.state.subscribe((next, previous) => {
      if (next.announcement !== previous.announcement) said.push(next.announcement);
    }),
  );
  const listing = {
    owners: [] as string[],
    reads: 0,
    gate: null as null | Promise<void>,
  };
  s.model.list = async () => {
    listing.reads++;
    await listing.gate;
    return Response.json({
      sessions: s.model.rows,
      retainedConversations: listing.owners.map((id) => ({ id, created_at: 1 })),
    });
  };
  s.net.drop();
  await expect.poll(() => said.length > 0).toBe(true);
  said.length = 0;
  s.net.recover();
  s.ui.connection.reconnectNow();
  await expect
    .poll(() => s.net.socket() !== s.socket && voice.state.getState().available)
    .toBe(true);
  const socket = s.net.socket()!;
  const owned = () =>
    socket.frames("dialogue_read").filter((read) => read.ownerId === "oar" && !read.sessionId);
  /** The host's one answer for a chat it deleted, or whose history it cannot read. */
  const unavailable = async (after = 0) => {
    await expect.poll(() => owned().length > after).toBe(true);
    socket.deliver({
      type: "error",
      code: "DIALOGUE_UNAVAILABLE",
      message: "Conversation history is unavailable.",
      requestId: owned().at(-1)!.requestId,
    });
    await frame();
  };
  const field = () => find("[data-conversation-field]")!;
  return {
    ...s,
    voice,
    deletions,
    socket,
    said,
    listing,
    capture,
    owned,
    unavailable,
    field,
    starts: () => socket.frames("conversation_start"),
    status: () => field().querySelector('[aria-live="polite"][aria-atomic="true"]')!.textContent,
    again: () => page.getByRole("button", { name: "Check again", exact: true }),
  };
}

for (const muted of [false, true])
  test(
    "voice waiting for an unconfirmed chat says so and resumes only once the host confirms it – " +
      (muted ? "muted" : "listening"),
    async (ctx) => {
      const h = await heldVoice(ctx, muted);
      await expect
        .poll(() => h.field().textContent, { message: "THE_FIELD_SAYS_WHY_IT_WAITS" })
        .toContain("The brain hasn’t confirmed this chat yet.");
      const paused = () => {
        const text = h.field().textContent!;
        expect(text, "NOTHING_IS_PROMISED").not.toMatch(/Restoring|Reconnecting|will recover/);
        expect(text, "THE_LABEL_IS_TRUE").toContain("Paused");
        expect(h.starts(), "NO_PROVIDER_OPENS").toEqual([]);
        const { active, capture, micOn } = h.voice.state.getState();
        expect([active, capture, micOn], "VOICE_WAITS").toEqual([true, h.capture, false]);
        expect(h.deletions.known("dialogue:oar"), "NO_DELETION_IS_INVENTED").toBe(false);
      };
      paused();
      expect(h.said, "THE_WAIT_IS_ANNOUNCED").toEqual([
        "Voice is paused until this chat is confirmed. Microphone off.",
      ]);
      await h.unavailable();
      expect(h.status(), "NO_ANSWER_IS_ANNOUNCED").toBe(
        "This chat couldn’t be confirmed. Voice stays paused. Microphone off.",
      );
      paused();

      // Mute and Unmute keep the reason in view and open nothing.
      for (const name of muted ? ["Unmute", "Mute"] : ["Mute", "Unmute"]) {
        await userEvent.click(page.getByRole("button", { name, exact: true }));
        expect(h.field().textContent, "THE_REASON_STAYS").toContain("hasn’t confirmed");
        expect(h.starts(), "UNMUTE_OPENS_NOTHING").toEqual([]);
        expect(h.voice.state.getState().micOn).toBe(false);
      }
      expect(h.voice.state.getState().capture).toBe(h.capture);

      const reads = h.listing.reads;
      const gate = Promise.withResolvers<void>();
      h.listing.gate = gate.promise;
      h.again().element().focus();
      await userEvent.keyboard("{Enter}");
      expect(h.status(), "THE_CHECK_IS_ANNOUNCED").toBe(
        "Checking whether this chat is still available. Microphone off.",
      );
      await expect.poll(() => h.listing.reads).toBe(reads + 1);
      paused();
      h.listing.owners = ["oar"];
      gate.resolve();
      await expect
        .poll(() => h.starts(), { message: "RESUMES_ONCE" })
        .toMatchObject([{ conversationId: PROFILE.conversationId }]);
      expect(h.said.at(-1), "THE_RESTART_IS_ANNOUNCED").toBe(
        muted ? "Chat confirmed. Microphone off." : "Chat confirmed. Restoring listening.",
      );
      await frame();
      expect(h.again().elements(), "NOTHING_LEFT_TO_CHECK").toEqual([]);
      expect(h.voice.state.getState().capture).toBe(h.capture);
      expect(h.listing.reads, "ONE_READ_FOR_ONE_PRESS").toBe(reads + 1);
    },
  );

test("an unanswered voice check is not repeated by itself, and End keeps the chat and its check", async (ctx) => {
  const h = await heldVoice(ctx, false, 320);
  await h.unavailable();
  const reads = [h.listing.reads, h.owned().length];
  document.dispatchEvent(new Event("visibilitychange"));
  for (let i = 0; i < 20; i++) await frame();
  expect([h.listing.reads, h.owned().length], "NO_CHECK_BY_ITSELF").toEqual(reads);
  expect(
    h.said.some((line) => RESTORING.test(line)),
    "NEVER_RESTORING",
  ).toBe(false);
  expect(h.field().textContent).toContain("Paused");
  const box = h.again().element().getBoundingClientRect();
  expect([box.width >= 44, box.height >= 44, box.right <= 320], "REACHABLE_AT_320").toEqual([
    true,
    true,
    true,
  ]);
  expect(h.field().scrollWidth, "NO_OVERFLOW_AT_320").toBeLessThanOrEqual(320);

  await userEvent.click(page.getByRole("button", { name: "End", exact: true }));
  await expect.poll(() => h.ui.stores.chat.getState().activeSessionId).toBe("dialogue:oar");
  expect(h.voice.state.getState().active).toBe(false);
  await expect
    .poll(() => !!byText("Check again"), { message: "THE_CHAT_CAN_STILL_BE_CHECKED" })
    .toBe(true);
  expect(h.deletions.known("dialogue:oar")).toBe(false);
  h.listing.owners = ["oar"];
  await press("Check again");
  await expect.poll(() => h.deletions.getState().validating.has("dialogue:oar")).toBe(false);
  await frame();
  expect(h.starts(), "ENDED_VOICE_STAYS_ENDED").toEqual([]);
});

for (const change of ["retired", "another login", "the socket drops", "another chat"] as const)
  test("an unconfirmed voice wait ends with its own facts – " + change, async (ctx) => {
    const h = await heldVoice(ctx, false);
    if (change === "another chat") {
      // Its own read has no answer yet. A failure about some other chat says nothing here.
      await expect.poll(() => h.owned().length).toBe(1);
      h.socket.deliver({
        type: "error",
        code: "DIALOGUE_UNAVAILABLE",
        message: "Conversation history is unavailable.",
        requestId: crypto.randomUUID(),
      });
      await frame();
      expect(h.status(), "ANOTHER_CHATS_ANSWER").toBe(
        "Voice is paused until this chat is confirmed. Microphone off.",
      );
      return;
    }
    await h.unavailable();
    if (change === "the socket drops") {
      h.net.drop();
      await expect.poll(() => h.ui.stores.connection.getState().wsStatus).not.toBe("connected");
      await frame();
      expect(h.field().textContent, "OFFLINE_IS_RECONNECTING").toContain("Reconnecting…");
      expect(h.again().elements(), "NOTHING_CAN_BE_ASKED").toEqual([]);
      return;
    }
    if (change === "retired")
      h.socket.deliver({ type: "chat_retired", historyOwnerIds: ["oar"], generation: 2 });
    else {
      h.model.login = "owner-telemachus";
      h.socket.deliver({ ...voiceHello(), principalKey: h.model.login });
    }
    await expect.poll(() => h.voice.state.getState().active).toBe(false);
    await frame();
    expect(find("[data-conversation-field]")).toBeNull();
    expect(h.deletions.known("dialogue:oar")).toBe(change === "retired");
    expect(h.starts()).toEqual([]);
    expect(
      h.said.some((line) => /Restoring|^Chat confirmed/.test(line)),
      "SAYS_NO_MORE",
    ).toBe(false);
  });

for (const proof of ["receipt", "history", "frame", "owner", "unconfirmed"] as const)
  test("retirement follows the original and canonical dialogue owners – " + proof, async (ctx) => {
    const s = await scene(ctx);
    const { chat, drafts, deletions } = s.ui.stores;
    const key = "dialogue:mast";
    chat.getState().setHistoryOwner(key, "mast");
    chat.getState().setActiveSession(key);
    chat.getState().addUserMessage(key, marker);
    const id = drafts.getState().idFor(key);
    drafts.getState().edit(id, key, { text: marker });
    s.socket.deliver(voiceHello());
    await deletions.validate([key]);
    const read = s.socket.frames("dialogue_read").at(-1)!;
    expect(read.ownerId).toBe("mast");
    s.socket.deliver({
      type: "dialogue_history",
      sessionId: target,
      ownerId: "oar",
      requestId: read.requestId,
      generation: 1,
      coverage: "complete",
      records: [],
      through: 0,
    });
    expect(chat.getState().activeSessionId).toBe(target);
    expect(chat.getState().buffers[key]?.messages[0]?.content).toBe(marker);
    expect(drafts.getState().drafts[id]?.text).toBe(marker);
    if (proof === "receipt") {
      s.model.post = (op) => receipt(op.operationId, "removed");
      await review();
      await press("Delete chat");
      await expect.poll(() => deletions.known(target)).toBe(true);
    } else if (proof === "history") {
      s.model.rows = [row(control, "Telemachus returns")];
      s.model.history = () => Response.json({ error: "SESSION_NOT_FOUND" }, { status: 404 });
      await deletions.validate([target]);
    } else if (proof === "owner") {
      s.socket.deliver({ type: "chat_retired", historyOwnerIds: ["oar"], generation: 2 });
    } else if (proof === "unconfirmed") {
      await drop();
      await press("Close");
      expect(deletions.blocked(key)).toBe(true);
      expect(deletions.blocked("dialogue:oar")).toBe(true);
      expect(deletions.known(key)).toBe(false);
      expect(drafts.getState().drafts[id]?.text).toBe(marker);
      s.model.read = missing;
      await deletions.check(deletions.getState().operations[0]!);
      expect(deletions.blocked(key)).toBe(false);
      expect(deletions.blocked("dialogue:oar")).toBe(false);
      expect(drafts.getState().drafts[id]?.text).toBe(marker);
      expect(s.posts).toHaveLength(1);
      return;
    } else s.socket.deliver(gone);
    expect(deletions.known(key), "the original owner cannot outlive its adopted chat").toBe(true);
    expect(deletions.known("dialogue:oar"), "the canonical owner is retired too").toBe(true);
    expect(deletions.known(target)).toBe(true);
    expect(chat.getState().buffers[key]).toBeUndefined();
    expect(drafts.getState().drafts[id]).toBeUndefined();
    chat.getState().setActiveSession(key);
    expect(chat.getState().activeSessionId).not.toBe(key);
    expect(deletions.blocked(control)).toBe(false);
    expect(
      s.ui.connection.send({ type: "chat_message", historyOwnerId: "mast", text: marker }),
    ).toBe(false);
    expect(s.posts).toHaveLength(Number(proof === "receipt"));
    if (proof === "receipt") {
      s.dispose();
      const next = await s.tab();
      for (const id of [key, "dialogue:oar", target])
        expect(next.ui.stores.deletions.blocked(id)).toBe(true);
      expect(next.ui.stores.deletions.blocked(control)).toBe(false);
    }
  });

test("an ephemeral root cannot promise recovery after reload", async (ctx) => {
  const s = await scene(ctx);
  s.dispose();
  const tab = await s.tab(undefined, true);
  await review();
  await press("Delete chat");
  await frame();
  expect(s.posts, "no POST without a stable recovery key").toEqual([]);
  await expect.poll(current).toBe("Try again");
  expect(indicator()).toBeNull();
  expect(tab.ui.stores.deletions.blocked(target)).toBe(false);
  tab.dispose();
  const next = await s.tab(undefined, true);
  expect(next.ui.stores.sessions.getState().sessions.some((r) => r.id === target)).toBe(true);
  expect(s.reads).toEqual([]);
});

for (const order of ["frame first", "receipt first"] as const)
  test(
    "a peer shows the receipt but requires New chat – " + order,
    async (ctx) => {
      const first = await openScene(
        new URL("./offline/scenes/chat-deletion.scene.tsx", import.meta.url),
      );
      ctx.onTestFinished(() => first.close());
      await expect.poll(() => first.call("ready")).toBe(true);
      const peer = await first.sibling();
      ctx.onTestFinished(() => peer.close());
      await expect.poll(() => peer.call("ready")).toBe(true);
      await first.call("holdPost");
      for (const name of ["More for " + marker, "Delete chat…", "Delete chat"])
        await expect.poll(() => first.call("click", name)).toBe(true);
      await expect
        .poll(() => peer.call("evidence"))
        .toMatchObject({
          observed: true,
          blocked: true,
          composer: false,
          handles: 1,
          submitted: 0,
        });
      if (order === "frame first") {
        await peer.call("retire");
        await expect
          .poll(() => peer.call("evidence"), { message: "the peer did not submit the request" })
          .toMatchObject({
            closed: true,
            composer: false,
            submitted: 0,
          });
      }
      await first.call("partial");
      await expect
        .poll(() => first.call("evidence"))
        .toMatchObject({ outcome: "partial", submitted: 1, composer: true });
      await expect
        .poll(() => peer.call("evidence"), {
          message: "an existing peer operation learns the latest receipt",
        })
        .toMatchObject({ outcome: "partial", native: "partial", submitted: 0 });
      if (order === "receipt first") await peer.call("retire");
      await expect
        .poll(() => peer.call("evidence"))
        .toMatchObject({ closed: true, composer: false, submitted: 0, reads: 0 });
      expect(await peer.call("click", "New chat")).toBe(true);
      await expect
        .poll(() => peer.call("evidence"))
        .toMatchObject({ composer: true, closed: false, submitted: 0, started: 0 });
    },
    watchdogMs(90_000),
  );

test("a peer receives newer per-store facts during an outstanding read without granting retry", async (ctx) => {
  const s = await scene(ctx);
  s.ui.stores.chat.getState().setActiveSession(target);
  await drop();
  await press("Close");
  const { deletions } = s.ui.stores;
  const op = deletions.getState().operations[0]!;
  const gate = Promise.withResolvers<Response>();
  s.model.read = () => gate.promise;
  const check = deletions.check(op);
  const key = s.storage().find(([k]) => k.endsWith(op.operationId))![0];
  const change = (value: unknown) => {
    localStorage.setItem(key, JSON.stringify(value));
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
  };
  const partial = await receipt(op.operationId, "partial").json();
  const stored = { ...op, closed: Date.now(), receipt: partial };
  const currentOp = () => deletions.getState().operations[0]!;
  change({ ...stored, expected: { ...op.expected, generation: 4 } });
  change({ ...stored, target: { sessionId: control } });
  change({ ...stored, receipt: { ...partial, operationId: "mast" } });
  change({ ...stored, receipt: { ...partial, stores: { ...partial.stores, native: undefined } } });
  expect(currentOp().receipt).toBeUndefined();
  change(stored);
  expect(currentOp().asking).toBe(true);
  expect(currentOp().receipt?.status).toBe("partial");
  gate.resolve(receipt(op.operationId, "pending"));
  await check;
  expect(currentOp().receipt?.status, "a stale GET cannot overwrite the peer's receipt").toBe(
    "partial",
  );
  expect(JSON.parse(localStorage.getItem(key)!).receipt.status).toBe("partial");
  await details();
  await expect.poll(() => document.body.textContent).toContain("Some copies weren't removed");
  expect(document.body.textContent).toContain("Backend history");
  change({ ...stored, receipt: await receipt(op.operationId, "unknown").json() });
  await expect.poll(() => document.body.textContent).toContain("Removal not confirmed");
  expect(document.body.textContent).toContain("Not confirmed");
  s.model.read = () => new Response(null, { status: 503 });
  await press("Retry removal");
  await expect.poll(() => currentOp().asking).toBe(false);
  expect(s.posts, "device-only facts cannot authorize retry").toHaveLength(1);
  expect(s.reads).toEqual([op.operationId, op.operationId]);
});

test("a request arriving after the peer saw retirement starts closed and stays read-only", async (ctx) => {
  const s = await scene(ctx);
  const { chat, deletions } = s.ui.stores;
  chat.getState().setActiveSession(target);
  s.socket.deliver(gone);
  expect(deletions.getState().closedView).toBe("other");
  const operationId = crypto.randomUUID();
  const key = s.prefix + ":chat-deletions:v1:" + encodeURIComponent(owner) + ":" + operationId;
  const op = {
    operationId,
    requestedAt: Date.now(),
    device: "this device",
    target: { sessionId: target },
    expected: { backendId: "fixture", generation: 1 },
  };
  localStorage.setItem(key, JSON.stringify(op));
  window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
  expect(
    deletions.getState().operations[0]?.closed,
    "a delayed operation inherits the peer's closure",
  ).toBeDefined();
  expect(deletions.getState().closedView).toBe("other");
  s.model.read = (id) => receipt(id, "removed");
  await deletions.check(deletions.getState().operations[0]!);
  expect(s.reads).toEqual([operationId]);
  expect(s.posts).toHaveLength(0);
  expect(deletions.getState().closedView, "a successful peer lookup never opens the editor").toBe(
    "other",
  );
  await expect.poll(() => find("[data-composer]")).toBeNull();
});

for (const sameLogin of [true, false])
  test(
    "an older host keeps an unanswered deletion hidden and shows it only to its login, same login = " +
      sameLogin,
    async (ctx) => {
      const s = await scene(ctx);
      await drop();
      const id = s.posts[0]!.operationId;
      s.dispose();
      s.model.capable = false;
      if (!sameLogin) s.model.login = "telemachus-phone";
      const old = await s.tab();
      const { deletions, sessions } = old.ui.stores;
      const listed = () => sessions.getState().sessions.map((row) => row.id);
      expect(listed(), "missing capability is not an answer").toEqual([control]);
      await sessions.getState().refresh();
      expect(listed()).toEqual([control]);
      expect(document.body.textContent).not.toContain(marker);
      expect(deletions.hidden(target)).toBe(true);
      expect(
        deletions.getState().operations.map((op) => op.operationId),
        "only the login that asked sees the request",
      ).toEqual(sameLogin ? [id] : []);
      if (sameLogin) {
        await details();
        expect(document.body.textContent).toContain("Deletion unconfirmed");
        expect(byText("Check now"), "an older host offers no lookup").toBeUndefined();
        expect(byText("Retry removal")).toBeUndefined();
        await closeDetails();
      } else expect(indicator()).toBeNull();
      const requests = () => s.net.requests.filter((r) => r.url.includes("/chat-deletions"));
      expect(requests()).toHaveLength(1);
      // The same socket's host can identify another login before it is upgraded.
      old.socket.deliver({ ...hello("penelope-phone"), capabilities: { askReceipts: true } });
      expect(deletions.getState().operations, "the next login sees no handle").toEqual([]);
      expect(deletions.hidden(target)).toBe(true);
      s.model.login = owner;
      s.model.capable = true;
      s.model.read = missing;
      old.socket.deliver(hello());
      await expect.poll(() => s.reads).toEqual([id]);
      await expect.poll(() => deletions.hidden(target)).toBe(false);
      await expect.poll(listed).toEqual([target, control]);
      expect(s.posts).toHaveLength(1);
    },
  );

for (const stored of [true, false])
  for (const next of ["the same login", "another login", "no login"] as const)
    test(`a page reconnecting to an older host shows its live chat only to its own login, ${next}, stored = ${stored}`, async (ctx) => {
      const s = await scene(ctx);
      s.dispose();
      const { ui, host } = await s.tab(undefined, false, stored ? undefined : null);
      const { chat, deletions } = ui.stores;
      chat.getState().setActiveSession(target);
      chat.getState().addUserMessage(target, "Oar over the shoulder");
      const composer = () => host.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
      await expect.poll(composer).not.toBeNull();
      await userEvent.fill(composer()!, "Row at dawn");
      const seen = () => {
        const words = [...host.querySelectorAll<HTMLElement>("*")].some(
          (el) =>
            el.childElementCount === 0 &&
            el.textContent?.includes("Oar over the shoulder") &&
            el.checkVisibility({ opacityProperty: true }),
        );
        return words && !composer()?.closest("[inert]");
      };
      await expect.poll(seen).toBe(true);
      const back = async (login: string | null) => {
        s.model.capable = false;
        s.model.named = login !== null;
        if (login) s.model.login = login;
        const { socketOpens } = ui.stores.connection.getState();
        s.net.drop();
        await expect.poll(() => ui.stores.connection.getState().wsStatus).not.toBe("connected");
        s.net.recover();
        ui.connection.reconnectNow();
        await expect
          .poll(() => {
            const now = ui.stores.connection.getState();
            return now.socketOpens > socketOpens && !now.awaitingFirstFrame;
          })
          .toBe(true);
        // The list this hello asked for has been answered and rendered.
        await expect.poll(() => ui.stores.sessions.getState().loading).toBe(false);
        await frame();
        await frame();
      };
      // The older host lists the chat to whoever asks.
      await back(next === "the same login" ? owner : next === "no login" ? null : "telemachus");
      if (next !== "the same login") {
        expect(host.textContent).toContain("Checking whether this chat is still available");
        expect(seen()).toBe(false);
        const lists = () =>
          s.net.requests.filter((r) => new URL(r.url, location.href).pathname.endsWith("/sessions"))
            .length;
        const before = lists();
        await press("Check again");
        await expect.poll(lists).toBeGreaterThan(before);
        await frame();
        await frame();
        expect(seen(), "a list of every account's chats proves nothing").toBe(false);
        expect(composer()?.value ?? "").not.toContain("Row at dawn");
        await back(owner);
      }
      await expect.poll(seen).toBe(true);
      expect(host.textContent).not.toContain("Checking whether this chat is still available");
      await expect.poll(() => composer()?.value).toBe("Row at dawn");
      expect(deletions.getState().principal).toBeNull();
      expect(s.net.requests.filter((r) => r.url.includes("/chat-deletions"))).toEqual([]);
      // Nothing of the chat was sent on the way.
      expect(s.net.frames.filter((f) => String(f.data).includes("Row at dawn"))).toEqual([]);
      if (next === "the same login") return;
      // Whoever is here can always leave the hidden chat.
      await back("telemachus");
      expect(seen()).toBe(false);
      await press("New chat");
      await expect.poll(() => chat.getState().activeSessionId).toBeNull();
      expect(host.textContent).not.toContain("Oar over the shoulder");
    });

for (const next of [owner, "telemachus"])
  test(`a hello that brings chat deletion to an open page keeps only its own login's chats, ${next}`, async (ctx) => {
    const s = await scene(ctx);
    s.dispose();
    s.model.capable = false;
    // Without storage nothing tells this page that a host here ever deleted chats.
    const { ui, host } = await s.tab(undefined, false, null);
    const { chat, deletions, sessions, connection } = ui.stores;
    chat.getState().setActiveSession(target);
    chat.getState().addUserMessage(target, "Oar over the shoulder");
    const composer = () => host.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
    await expect.poll(composer).not.toBeNull();
    await userEvent.fill(composer()!, "Row at dawn");
    const field = composer()!;
    expect(document.activeElement).toBe(field);
    expect(host.textContent).toContain(marker);
    const list = Promise.withResolvers<Response>();
    s.model.list = () => list.promise.then((r) => r.clone());
    s.model.capable = true;
    s.model.login = next;
    s.net.drop();
    await expect.poll(() => connection.getState().wsStatus).not.toBe("connected");
    s.net.recover();
    ui.connection.reconnectNow();
    await expect.poll(() => deletions.getState().principal).toBe(next);
    await frame();
    const titles = () => [...host.querySelectorAll("[data-session]")].length;
    if (next === owner) {
      expect(titles(), "the same login keeps its rows").toBe(2);
      list.resolve(Response.json({ sessions: s.model.rows }));
      await expect.poll(() => deletions.getState().validating.size).toBe(0);
      await expect.poll(() => sessions.getState().loading).toBe(false);
      expect(composer(), "the composer was not mounted anew").toBe(field);
      expect(field.value).toBe("Row at dawn");
      await expect.poll(() => document.activeElement === field).toBe(true);
      return;
    }
    expect(titles(), "ROWS_OF_THE_EARLIER_LOGIN").toBe(0);
    expect(host.textContent).not.toContain(marker);
    list.resolve(new Response(null, { status: 503 }));
    await expect.poll(() => sessions.getState().refreshFailed).toBe(true);
    await frame();
    expect(titles(), "a failed read brings none back").toBe(0);
    expect(host.textContent).not.toContain(marker);
    expect(host.textContent).not.toContain("Oar over the shoulder");
    expect(composer()?.value ?? "").not.toContain("Row at dawn");
    s.model.list = () => Response.json({ sessions: [row("sparta", "Menelaus remembers")] });
    await sessions.getState().refresh();
    await expect.poll(() => host.textContent).toContain("Menelaus remembers");
    expect(s.net.requests.filter((r) => r.url.includes("/chat-deletions"))).toEqual([]);
  });

/** A voice chat with no session of its own: only its opened profile names its owner. */
async function voiceOnly(s: Awaited<ReturnType<typeof scene>>) {
  const voice = s.ui.connection.conversation;
  s.model.voice = true;
  s.model.list = () =>
    Response.json({
      sessions: s.model.rows,
      retainedConversations: [{ id: "oar", created_at: Date.UTC(2026, 6, 12), generation: 1 }],
    });
  s.socket.deliver(voiceHello());
  await s.ui.stores.sessions.getState().refresh();
  voice.enter();
  voice.start();
  const { requestId } = s.socket.frames("conversation_start").at(-1)!;
  s.socket.deliver({ ...PROFILE, sessionId: undefined, historyOwnerId: "oar", requestId });
  expect(voice.state.getState()).toMatchObject({ active: true, sessionId: null });
  return voice;
}

test("reviewing a live voice-only chat says its voice ends", async (ctx) => {
  const s = await scene(ctx);
  await voiceOnly(s);
  const disclosure = "Live voice for this chat ends.";
  await review("dialogue:oar");
  expect(find("[data-delete-review]")?.textContent).toContain(disclosure);
  await press("Cancel");
  await review(control);
  expect(find("[data-delete-review]")?.textContent).not.toContain(disclosure);
});

for (const confirmed of [true, false])
  test(
    "a live voice-only chat closes its view when removed elsewhere, confirmed = " + confirmed,
    async (ctx) => {
      const s = await scene(ctx);
      const voice = await voiceOnly(s);
      const { chat, deletions } = s.ui.stores;
      expect(chat.getState().activeSessionId).toBeNull();
      if (confirmed)
        s.socket.deliver({ type: "chat_retired", historyOwnerIds: ["oar"], generation: 2 });
      else {
        const operationId = crypto.randomUUID();
        const key =
          s.prefix + ":chat-deletions:v1:" + encodeURIComponent(owner) + ":" + operationId;
        localStorage.setItem(
          key,
          JSON.stringify({
            operationId,
            requestedAt: Date.now(),
            device: "this device",
            target: { historyOwnerId: "oar" },
            expected: { backendId: null, generation: 1 },
          }),
        );
        window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
      }
      expect(voice.state.getState().active).toBe(false);
      expect(deletions.getState(), "the closed view names the voice chat").toMatchObject({
        closedKey: "dialogue:oar",
        closedView: confirmed ? "other" : "unconfirmed",
      });
      await expect.poll(() => find("[data-composer]")).toBeNull();
      if (!confirmed) {
        s.socket.deliver({ type: "chat_retired", historyOwnerIds: ["oar"], generation: 2 });
        expect(deletions.getState().closedView).toBe("other");
      }
      await press("New chat");
      await expect.poll(() => !!find("[data-composer]")).toBe(true);
      expect(s.socket.frames("conversation_start")).toHaveLength(1);
    },
  );

for (const action of ["check", "retry"] as const)
  test(
    "a slow reply cannot overwrite a receipt the submitter already stored – " + action,
    async (ctx) => {
      const s = await scene(ctx);
      const { deletions } = s.ui.stores;
      if (action === "check") await drop();
      else {
        s.model.post = (op) => receipt(op.operationId, "unknown");
        await review();
        await press("Delete chat");
        await expect
          .poll(() => deletions.getState().operations[0]?.receipt?.status)
          .toBe("unknown");
      }
      const op = deletions.getState().operations[0]!;
      const gate = Promise.withResolvers<Response>();
      s.model.read = () => gate.promise;
      s.model.post = () => gate.promise;
      const calls = () => s.reads.length + s.posts.length;
      const before = calls();
      const asking = deletions[action](op);
      await expect.poll(calls).toBe(before + 1);
      const key = s.storage().find(([k]) => k.endsWith(op.operationId))![0];
      const partial = await receipt(op.operationId, "partial").json();
      const stored = JSON.stringify({ ...op, closed: Date.now(), receipt: partial });
      // The peer committed its result. Its storage event has not arrived.
      localStorage.setItem(key, stored);
      gate.resolve(receipt(op.operationId, "pending"));
      expect(await asking).toBe("settled");
      expect(localStorage.getItem(key), "the durable receipt is left as the peer wrote it").toBe(
        stored,
      );
      expect(deletions.getState().operations[0]).toMatchObject({
        asking: false,
        receipt: { status: "partial" },
      });
      expect(deletions.getState().operations[0]?.closed).toBeDefined();
      s.model.read = (id) => receipt(id, "removed");
      await deletions.check(deletions.getState().operations[0]!);
      expect(deletions.getState().operations[0]?.receipt?.status).toBe("removed");
    },
  );

for (const end of ["released", "retired"] as const)
  for (const stage of ["listening", "draining"] as const)
    test("a take interrupted by an unanswered request – " + stage + ", " + end, async (ctx) => {
      const s = await scene(ctx);
      const { chat, drafts, voice, connection, deletions } = s.ui.stores;
      chat.getState().setActiveSession(target);
      s.socket.deliver({ type: "session_history", sessionId: target, messages: [] });
      connection.getState().setVpnStatus("connected", owner);
      const discovery = primeDictation(s.ui, "fixture");
      s.model.speech = () =>
        Response.json({
          providerId: "fixture",
          url: "",
          expiresAt: Date.now() + 60_000,
          capabilities: discovery.providers[0]!.capabilities,
        });
      const drain = Promise.withResolvers<void>();
      let heard: (text: string) => void = () => {};
      let stops = 0;
      const client = {
        async start() {},
        stop() {
          stops++;
        },
        drainAndStop: () => drain.promise,
      };
      s.ui.asr.register("fixture", ({ onEvent }) => {
        heard = (text) => {
          onEvent({ type: "final", text, endsTurn: false });
          onEvent({ type: "partial", text: "and sail" });
        };
        return client;
      });
      const id = drafts.getState().idFor(target);
      drafts.getState().edit(id, target, { text: "For Penelope:" });
      const mic = '[aria-label^="Dictate"]';
      await expect.poll(() => !!find(mic)).toBe(true);
      await userEvent.click(find(mic)!);
      await expect.poll(() => voice.getState().mode).toBe("dictate");
      heard(marker);
      await expect.poll(() => voice.getState().finalText).toBe(marker);
      if (stage === "draining") {
        await expect.poll(() => !!find('[aria-label="Finish dictation"]')).toBe(true);
        await userEvent.click(find('[aria-label="Finish dictation"]')!);
        expect(voice.getState().draining).toBe(true);
      }
      const operationId = crypto.randomUUID();
      const key = s.prefix + ":chat-deletions:v1:" + encodeURIComponent(owner) + ":" + operationId;
      const signal = () =>
        window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
      localStorage.setItem(
        key,
        JSON.stringify({
          operationId,
          requestedAt: Date.now(),
          device: "this device",
          target: { sessionId: target },
          expected: { backendId: "fixture", generation: 1 },
        }),
      );
      signal();
      expect(deletions.blocked(target)).toBe(true);
      expect(stops, "the capture ends").toBeGreaterThan(0);
      expect(voice.getState()).toMatchObject({ mode: "idle", finalText: "", partial: "" });
      heard("Late words");
      providerEnded(s.ui.stores, client);
      drain.resolve();
      await frame();
      expect(document.body.textContent).not.toContain(marker);
      const words = "For Penelope: " + marker + " and sail";
      expect(
        drafts.getState().drafts[id]?.text,
        "what was heard waits in the hidden chat's draft",
      ).toBe(words);
      if (end === "retired") {
        s.socket.deliver(gone);
        expect(JSON.stringify(drafts.getState().drafts)).not.toContain(marker);
        return;
      }
      s.model.read = missing;
      localStorage.removeItem(key);
      signal();
      await expect.poll(() => deletions.hidden(target)).toBe(false);
      await expect.poll(() => deletions.getState().validating.has(target)).toBe(false);
      chat.getState().setActiveSession(target);
      await expect
        .poll(() => find("textarea[data-composer]") as HTMLTextAreaElement | null)
        .toHaveProperty("value", words);
      expect(s.posts).toEqual([]);
    });

for (const closed of ["retired", "live"] as const)
  test("an image decoded after its chat closed leaves no preview – " + closed, async (ctx) => {
    const s = await scene(ctx);
    const { chat, drafts } = s.ui.stores;
    chat.getState().setActiveSession(target);
    s.socket.deliver({ type: "session_history", sessionId: target, messages: [] });
    await expect.poll(() => !!find('input[type="file"][accept^="image"]')).toBe(true);
    expect(
      drafts.getState().fileLimits,
      "the inline path serves hosts without originals",
    ).toBeNull();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    canvas.getContext("2d")!.fillRect(0, 0, 64, 64);
    const png = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!)));
    const decode = Promise.withResolvers<void>();
    const native = window.createImageBitmap;
    const bitmap = vi
      .spyOn(window, "createImageBitmap")
      .mockImplementation(async (...args: unknown[]) => {
        await decode.promise;
        return (native as (...a: unknown[]) => Promise<ImageBitmap>).apply(window, args);
      });
    ctx.onTestFinished(() => bitmap.mockRestore());
    const urls: string[] = [];
    const create = URL.createObjectURL.bind(URL);
    const made = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const url = create(blob);
      urls.push(url);
      return url;
    });
    ctx.onTestFinished(() => made.mockRestore());
    const input = find('input[type="file"][accept^="image"]') as HTMLInputElement;
    const files = new DataTransfer();
    files.items.add(new File([png], "sail.png", { type: "image/png" }));
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => bitmap.mock.calls.length).toBeGreaterThan(0);
    if (closed === "retired") s.socket.deliver(gone);
    decode.resolve();
    await expect.poll(() => urls.length, { timeout: watchdogMs(10_000) }).toBeGreaterThan(0);
    const readable = (url: string) =>
      fetch(url).then(
        (r) => r.ok,
        () => false,
      );
    if (closed === "live") {
      await expect
        .poll(() => drafts.getState().drafts[drafts.getState().idFor(target)]?.attachments.length)
        .toBe(1);
      expect(await readable(urls.at(-1)!)).toBe(true);
      return;
    }
    await expect
      .poll(async () => (await Promise.all(urls.map(readable))).some(Boolean), {
        message: "a refused edit releases its new preview",
      })
      .toBe(false);
    expect(Object.values(drafts.getState().drafts).flatMap((d) => d.attachments)).toEqual([]);
  });

for (const moment of ["closed", "left", "unconfirmed"] as const)
  test(
    "a voice-only chat's last words leave the draft they were mirrored to – " + moment,
    async (ctx) => {
      const v = await voiceScene(ctx);
      const { chat, drafts, deletions } = v.ui.stores;
      chat.getState().clearMessages();
      const id = drafts.getState().idFor(null);
      drafts.getState().edit(id, null, { text: "Typed before the voyage" });
      flushSync(() => v.client.enter());
      v.opened(1, undefined, { sessionId: undefined, historyOwnerId: "oar" });
      await expect.poll(() => !!byText("Start")).toBe(true);
      await userEvent.click(byText("Start")!);
      await expect.poll(() => v.client.state.getState().micOn).toBe(true);
      await expect
        .poll(() => v.socket.frames("conversation_audio").length, { timeout: 5000 })
        .toBeGreaterThan(0);
      v.input(marker, "final");
      const text = () => drafts.getState().drafts[drafts.getState().resolveId(id)]?.text;
      await expect.poll(text).toBe("Typed before the voyage\n\n" + marker);
      v.deliver({
        type: "conversation_closed",
        conversationId: PROFILE.conversationId,
        epoch: 1,
        reason: "stopped",
        requestId: v.socket.frames("conversation_start").at(-1)!.requestId as string,
      });
      if (moment === "left") {
        v.client.leave();
        chat.getState().clearMessages();
      }
      if (moment === "unconfirmed") {
        const key = "dialogue:oar";
        v.ui.connection.conversation.retire(key, false);
        expect(text(), "an unanswered request keeps the words").toContain(marker);
      }
      v.deliver({ type: "chat_retired", historyOwnerIds: ["oar"], generation: 2 });
      expect(deletions.known("dialogue:oar")).toBe(true);
      expect(text(), "only the words the chat put there go").toBe("Typed before the voyage");
      expect(JSON.stringify(drafts.getState())).not.toContain(marker);
      expect(JSON.stringify(v.client.state.getState())).not.toContain(marker);
    },
  );

for (const account of ["same", "unread"] as const)
  test(
    "another login never sees or sends the last one's unfinished new chat – " + account,
    async (ctx) => {
      const s = await scene(ctx);
      const wax = "Wax for the crew";
      const { chat, connection, drafts, voice } = s.ui.stores;
      connection.getState().setVpnStatus("connected", "account-ithaca");
      const drafting = { sessionDrafts: true, chatDeletion: true, askReceipts: true };
      const login = (key: string) => s.socket.deliver({ ...hello(key), capabilities: drafting });
      const answer = Promise.withResolvers<Response>();
      s.model.account = () => answer.promise;
      login(owner);
      chat.getState().clearMessages();
      await expect.poll(() => !!find("textarea[data-composer]")).toBe(true);
      const field = () => find("textarea[data-composer]") as HTMLTextAreaElement;
      await userEvent.fill(field(), wax);
      voice.setState({ finalText: "and the sail" });
      const { saves } = s.model;
      login("penelope-phone");
      await expect.poll(() => field().value).toBe("");
      expect(document.body.textContent, "no Draft row or save line names it").not.toContain(wax);
      expect(voice.getState().finalText).toBe("");
      await userEvent.fill(field(), "Unpick the shroud");
      await expect.poll(() => saves.join()).toContain("Unpick the shroud");
      expect(saves.join()).not.toContain(wax);
      if (account === "unread") {
        answer.resolve(new Response(null, { status: 503 }));
        await frame();
        expect(Object.values(drafts.getState().drafts).map((d) => d.text)).toEqual([
          "Unpick the shroud",
        ]);
        expect(document.body.textContent).not.toContain(wax);
        // Its own login again needs no account check.
        login(owner);
        expect(Object.values(drafts.getState().drafts).map((d) => d.text)).toEqual([
          wax + " and the sail",
        ]);
        await expect.poll(() => field().value).toBe(wax + " and the sail");
        return;
      }
      answer.resolve(Response.json({ vpn: true, accountKey: "account-ithaca" }));
      const mine = () =>
        Object.values(drafts.getState().drafts).find((d) => d.text.startsWith(wax));
      await expect.poll(() => mine()?.text).toBe(wax + " and the sail");
      expect(field().value, "what the person typed since stays in view").toBe("Unpick the shroud");
      await expect.poll(() => document.body.textContent).toContain(wax);
    },
  );
