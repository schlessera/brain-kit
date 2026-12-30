/// <reference types="@vitest/browser-playwright" />
/**
 * Reviewing a chat's inputs from the chat policy panel (D59, on the kit's
 * overview and inner views since #5983), in real Chromium against the real
 * owner HTTP and WS stack. The disc opens the panel; a step's mark opens it at
 * that step's rows; a row opens its detail, and every Accept there is one
 * explicit decision through the reviewer.
 */
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { commands, page, userEvent } from "vitest/browser";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { SettingsPanel } from "../../src/components/settings/settings-panel.js";
import { BrainUiProvider, useRootStore } from "../../src/root-context.js";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { ChatPolicyDisc } from "../../src/components/chat/chat-policy-disc.js";
import { eagerLazyChunk } from "../../src/lib/lazy-chunk.js";
import {
  ChatPolicySheet,
  ChatPolicyProvider,
  useChatPolicyController,
} from "../../src/components/chat/chat-policy.js";
import { inputHost } from "../../src/components/chat/chat-policy-groups.js";
import { createSafetyClient } from "../../src/lib/safety-client.js";
import { startFixture } from "./fixture-lifetime.js";
import { timelineHeaders } from "./timeline-headers.js";
import { ToolMessage } from "../tool-message.js";
import { turnToolIndexBuilds } from "../../src/components/chat/turn-tool-index.js";
import { ASK_USER_CONTRACT, visibleToolName } from "@schlessera/brain-ui-sdk/client";
import { SAFETY_READ_CAPABILITIES } from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import type { ChatMessage } from "../../src/stores/chat-store.js";
import type { ClientMessage, SafetyPage, SafetyRecord } from "@schlessera/brain-ui-sdk/protocol";
let fixture: { id: string; url: string; close?: () => Promise<void> } | undefined,
  ui: BrainUiRoot | undefined,
  socket: WebSocket | undefined,
  renderer: Root | undefined,
  host: HTMLDivElement | undefined;
let safetyClient: ReturnType<typeof createSafetyClient> | undefined;
let styles: HTMLStyleElement;
const oldTheme = document.documentElement.dataset.theme,
  viewport = { width: innerWidth, height: innerHeight };
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(async () => {
  styles.remove();
  await page.viewport(viewport.width, viewport.height);
});
async function disposeView() {
  safetyClient?.dispose();
  safetyClient = undefined;
  if (renderer) flushSync(() => renderer!.unmount());
  renderer = undefined;
  ui?.dispose();
  ui = undefined;
  socket?.close();
  socket = undefined;
  host?.remove();
  host = undefined;
}
afterEach(async () => {
  policySheet = ChatPolicySheet;
  withSettings = false;
  passkeyCount = 30;
  passkeyRead = undefined;
  trustRead = undefined;
  readHosts = undefined;
  hostStatusReply = undefined;
  statusBarrier = undefined;
  prepareBarrier = undefined;
  beforeCommit = undefined;
  commitBarrier = undefined;
  await disposeView();
  if (fixture?.close) await fixture.close();
  else if (fixture) await commands.safetyServer({ op: "stop", id: fixture.id });
  fixture = undefined;
  if (oldTheme === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = oldTheme;
});
const patch = (patch: Record<string, unknown> = {}) =>
  commands.safetyServer({ op: "set", id: fixture!.id, patch }) as Promise<{
    page: SafetyPage;
    commits: number;
    prepares: number;
    decisions: Array<{ occurrence_id: string }>;
  }>;
const noop = () => {};
const defaultMessage: ChatMessage = {
  id: "odysseus-answer",
  turnId: "voyage",
  role: "assistant",
  content: "Voyage notes retained.",
  isStreaming: false,
  timestamp: Date.UTC(2026, 6, 12, 10),
  toolCalls: [
    {
      id: "tool_a",
      name: "WebFetch",
      inputJson: "{}",
      input: { url: "https://example.com/odyssey" },
      output: "Odysseus voyage notes",
      status: "complete",
    },
    {
      id: "tool_c",
      name: "Grep",
      inputJson: "{}",
      input: { path: "workspaces/ithaca/voyage.md" },
      output: "Penelope voyage notes",
      status: "complete",
    },
  ],
  parts: [
    { kind: "tool", toolIndex: 0 },
    { kind: "tool", toolIndex: 1 },
    { kind: "text", text: "Voyage notes retained." },
  ],
};
let policySheet = ChatPolicySheet;
let withSettings = false;
let passkeyCount = 30;
let passkeyRead: Promise<void> | undefined;
let trustRead: (() => Promise<void>) | undefined;
function SecurityDestination() {
  const open = useRootStore("ui", (s) => s.settingsPanelOpen);
  return (
    <SettingsPanel
      open={open}
      onClose={() => ui!.stores.ui.getState().setSettingsPanelOpen(false)}
    />
  );
}
let readHosts: string[] | undefined;
let hostStatusReply: ((host: string) => Promise<Response>) | undefined;
let beforeCommit: (() => Promise<void>) | undefined;
let prepareBarrier: Promise<void> | undefined;
let commitBarrier: ((result: { status: number; body: unknown }) => Promise<void>) | undefined;
let statusBarrier:
  | ((body: Record<string, unknown>, result: { status: number; body: unknown }) => Promise<void>)
  | undefined;

/** The disc, the panel and one message, as Chat composes them, without the rest of the page. */
function Harness({ message, phone }: { message: ChatMessage; phone: boolean }) {
  const controller = useChatPolicyController();
  const show = (_turn: string, id: string) => {
    const mark = [...document.querySelectorAll<HTMLElement>("[data-safety-indicator]")].find(
      (n) => n.dataset.occurrences?.split(" ").includes(id) && n.getClientRects().length > 0,
    );
    mark?.querySelector<HTMLElement>("button")?.focus();
  };
  return (
    <ChatPolicyProvider value={controller}>
      <div style={{ position: "relative", paddingTop: 56 }}>
        <ChatPolicyDisc
          Sheet={policySheet}
          controller={controller}
          phone={phone}
          onNewChat={noop}
          canShow={() => true}
          onShow={show}
          style={{ position: "absolute", left: 16, top: 10 }}
        />
        <button type="button" style={{ position: "absolute", right: 16, top: 10 }}>
          Outside safety details
        </button>
        <MessageBubble
          message={message}
          journalVisible={false}
          onToolApproval={noop}
          onAskUserSubmit={noop}
          onAskUserCancel={noop}
          onAskUserListSubmit={noop}
        />
      </div>
    </ChatPolicyProvider>
  );
}

async function view(independentSocket = false, message = defaultMessage) {
  const f = fixture!;
  ui = createBrainUiRoot({
    storage: null,
    config: { backendUrl: f.url },
    request: async (url, init) => {
      if (withSettings && String(url).endsWith("/auth/passkey/list")) {
        if (passkeyRead) await passkeyRead;
        return Response.json({
          credentials: Array.from({ length: passkeyCount }, (_, i) => ({
            id: `key_${i}`,
            label: `Ship key ${i + 1}`,
            rpId: "ithaca.example",
            createdAt: message.timestamp,
            lastUsedAt: null,
            backedUp: false,
            deviceType: null,
            transports: null,
            aaguid: null,
          })),
        });
      }
      if (trustRead && String(url).endsWith("/trust-settings")) {
        await trustRead();
        return Response.json({
          revision: "1",
          policyHash: null,
          error: null,
          rules: [],
          origins: [],
          repositories: [],
          mutationAllowed: true,
          capabilities: { originRules: true },
        });
      }
      if (withSettings && !String(url).includes("/safety/reviews/"))
        return Response.json({ error: "Unavailable" }, { status: 404 });
      if (!String(url).includes("/safety/reviews/")) return Response.json({ providers: [] });
      if (readHosts && String(url).endsWith("/future/host/status")) {
        const host = JSON.parse(String(init?.body)).host;
        readHosts.push(host);
        return hostStatusReply ? hostStatusReply(host) : Response.json(null);
      }
      if (beforeCommit && String(url).endsWith("/commit")) await beforeCommit();
      const result = (await patch({
        action: "request",
        path: new URL(url).pathname,
        body: init?.body,
      })) as unknown as { status: number; body: unknown };
      if (String(url).endsWith("/future/status") && statusBarrier)
        await statusBarrier(JSON.parse(String(init?.body)), result);
      if (prepareBarrier && String(url).endsWith("/prepare")) await prepareBarrier;
      if (String(url).endsWith("/commit") && commitBarrier) await commitBarrier(result);
      if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return Response.json(result.body, { status: result.status });
    },
  });
  const frames: unknown[] = [],
    sent: unknown[] = [];
  const current = ui;
  current.stores.chat.setState({
    activeSessionId: "ithaca",
    buffers: {
      ithaca: {
        messages: [message],
        isStreaming: false,
        askUser: null,
        lastTouched: message.timestamp,
      },
    },
  });
  current.stores.connection.getState().setWsStatus("connected");
  socket = new WebSocket(f.url.replace("http:", "ws:") + "/ws");
  const ws = socket;
  current.connection.send = (m: ClientMessage) => {
    sent.push(m);
    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(m));
    return true;
  };
  const client = (safetyClient = createSafetyClient(current, (m) => {
    sent.push(m);
    const target = independentSocket ? ws : socket;
    if (target?.readyState !== WebSocket.OPEN) return false;
    target.send(JSON.stringify(m));
    return true;
  }));
  ws.onopen = () =>
    ws.send(
      JSON.stringify({
        type: "client_hello",
        protocolRev: 5,
        capabilities: { sessionSafetyHistory: true, chatDeletion: true },
      }),
    );
  ws.onmessage = (e) => {
    frames.push(JSON.parse(String(e.data)));
    const parsed = parseServerMessage(String(e.data));
    if (!parsed.ok) throw new Error(parsed.error);
    client.frame(parsed.message);
  };
  host = document.createElement("div");
  host.dataset.readingColumn = "";
  host.style.maxWidth = "100%";
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={current}>
        <Harness message={message} phone={innerWidth < 480} />
        {withSettings && <SecurityDestination />}
      </BrainUiProvider>,
    ),
  );
  try {
    await expect
      .poll(() => current.stores.safety.getState().status, { timeout: 5000 })
      .toBe("ready");
  } catch (error) {
    throw new Error(
      `${String(error)} Frames:${JSON.stringify(frames)} Sent:${JSON.stringify(sent)} Safety:${JSON.stringify(current.stores.safety.getState())} Session:${current.stores.chat.getState().activeSessionId}`,
    );
  }
}
async function scene(
  width: number,
  theme: string,
  independentSocket = false,
  message = defaultMessage,
) {
  await page.viewport(width, 900);
  document.documentElement.dataset.theme = theme;
  fixture = (await commands.safetyServer({ op: "start" })) as typeof fixture;
  await view(independentSocket, message);
}
const message = defaultMessage;

const discIn = (root: ParentNode = host!) =>
  root.querySelector<HTMLButtonElement>('button[aria-label^="Chat policy:"]')!;
const panel = () => document.querySelector<HTMLElement>("[data-policy-panel]");
/** The overview's rows: one per host (#5983), one per source, detector and turn for every other input (#6025). */
const rows = () =>
  [...(panel()?.querySelectorAll<HTMLElement>("[data-policy-row]") ?? [])].filter(
    (r) => r.dataset.policyRow !== "placeholder",
  );
const labelOf = (r: HTMLElement) => r.querySelector("[data-policy-row-label]")?.textContent ?? "";
const rowNamed = (label: string) => rows().find((r) => labelOf(r) === label) ?? null;
const rowButton = (label: string) =>
  rowNamed(label)?.querySelector<HTMLButtonElement>("button.bk-policy-row-main") ?? null;
/**
 * The row that has the focus, by its label. Read it, not `rowButton`, for a row
 * to come: while the panel reads the inputs again its rows have no button.
 */
const focusedRow = () => {
  const button = document.activeElement?.closest("button.bk-policy-row-main");
  const row = button?.closest<HTMLElement>("[data-policy-row]");
  return row ? labelOf(row) : null;
};
const reviewRows = () => rows().filter((r) => r.dataset.policyRow === "review");
const detail = () => panel()?.querySelector<HTMLElement>("[data-policy-detail]") ?? null;
const detailLabel = () =>
  detail()?.querySelector("[data-policy-detail-label]")?.textContent ?? null;
const action = (text: string) =>
  [
    ...(detail()?.querySelectorAll<HTMLElement>("[data-policy-detail-actions] [role=button]") ??
      []),
  ].find((b) => b.textContent === text) ?? null;
const enabled = (b: HTMLElement | null) => !!b && b.getAttribute("aria-disabled") !== "true";
const SOURCE_LABELS: Record<string, string> = {
  web_fetch: "Web fetch",
  egress_connection: "Network input",
  workspace_read: "Workspace read",
  mcp_document: "External tool input",
  staged_share: "Shared input",
  chat_attachment: "Chat attachment",
};
/** Where a search result's matches came from, in words (#6025). */
const SEARCH_WORDS: Record<string, string> = {
  workspace_read: "files in a workspace",
  staged_share: "a shared file",
  chat_attachment: "a chat attachment",
};
/** The row an input is drawn in: its host, or its source. */
function labelFor(id: string, root: BrainUiRoot = ui!) {
  const r = root.stores.safety.getState().records[id];
  if (r?.kind !== "occurrence") throw new Error(`Missing input ${id}`);
  const evidence = { occurrence: r, exposure: r.exposure, decision: null };
  return (
    inputHost(evidence) ??
    (r.detector === "tool_search_output"
      ? `Search result · ${SEARCH_WORDS[r.source]!}`
      : SOURCE_LABELS[r.source]!)
  );
}
async function back() {
  const button = panel()?.querySelector<HTMLElement>("[data-policy-back]");
  if (!button) return;
  await userEvent.click(button);
  await expect.poll(detail).toBeNull();
}
/** Opens a row's detail, from the overview or from another row's detail. */
async function openRow(label: string) {
  if (detail() && detailLabel() === label) return detail()!;
  await back();
  await expect
    .poll(() => rowButton(label), { message: `ROW_HAS_A_WAY_IN ${label}` })
    .not.toBeNull();
  await userEvent.click(rowButton(label)!);
  await expect.poll(detailLabel).toBe(label);
  return detail()!;
}
const marks = (root: ParentNode = host!) =>
  [...root.querySelectorAll<HTMLButtonElement>("[data-safety-indicator] > button")].filter(
    (b) => b.getClientRects().length > 0,
  );
const reviewCount = (b: HTMLElement) =>
  Number(/(\d+) inputs? to review/.exec(b.getAttribute("aria-label") ?? "")?.[1] ?? 0);
function markForTool() {
  return marks().find((b) => reviewCount(b) === 2)!;
}
async function openPanel(disc = discIn()) {
  await userEvent.click(disc);
  await expect.poll(() => panel(), { timeout: 5000 }).not.toBeNull();
  return panel()!;
}
async function closePanel() {
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => panel()).toBeNull();
}
/** Accept one row's input from its detail, as the owner does, and wait for
 * that verdict's own fresh read. A live update can lower the count before the
 * commit response asks for the read. The reviewer also cancels, sending
 * nothing, when the evidence changes under a review in flight; as the owner
 * would, the helper then refreshes and accepts once more, and says so if it
 * fails. */
async function accept(label: string, root: BrainUiRoot = ui!) {
  const state = () =>
    JSON.stringify({
      detail: detail()?.textContent,
      status: root.stores.safety.getState().status,
      reason: root.stores.safety.getState().reason,
      tick: root.stores.safety.getState().refreshTick,
      unresolved: root.stores.safety.getState().projection?.unresolvedCount,
    });
  for (let attempt = 0; ; attempt++) {
    const tick = root.stores.safety.getState().refreshTick;
    await expect
      .poll(() => root.stores.safety.getState().status, { timeout: watchdogMs(5000) })
      .toBe("ready");
    await openRow(label);
    await expect
      .poll(() => enabled(action("Accept")), {
        timeout: watchdogMs(5000),
        message: `ACCEPT_AVAILABLE ${state()}`,
      })
      .toBe(true);
    await userEvent.click(action("Accept")!);
    const settled = () =>
      root.stores.safety.getState().refreshTick > tick &&
      root.stores.safety.getState().status === "ready"
        ? "read"
        : /No decision was sent/.test(detail()?.textContent ?? "")
          ? "cancelled"
          : "";
    await expect
      .poll(settled, {
        timeout: watchdogMs(20000),
        message: `ACCEPT_GETS_ITS_FRESH_READ ${state()}`,
      })
      .not.toBe("");
    if (settled() === "read") return;
    if (attempt > 0) throw new Error(`ACCEPT_CANCELLED_TWICE ${state()}`);
    // The detail's own Refresh clears its result and reads the evidence again.
    await userEvent.click(action("Refresh")!);
  }
}

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    test(`${width} ${theme}: the panel lists every input, Accept records one verdict, focus moves on, and reload`, async () => {
      await scene(width, theme);
      const disc = discIn();
      expect(disc.getAttribute("aria-label"), "DISC_NAMES_STATE_AND_COUNT").toBe(
        "Chat policy: 3 inputs to review",
      );
      const box = disc.getBoundingClientRect();
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBe(44);
      await commands.rankTap({ x: box.x + 22, y: box.y + 22 });
      await expect
        .poll(() => panel()?.dataset.policyPanel, { timeout: 5000 })
        .toBe(width < 480 ? "sheet" : "popover");
      expect(disc.getAttribute("aria-expanded")).toBe("true");
      expect(document.querySelectorAll("[data-chat-policy-live]"), "ONE_LIVE_REGION").toHaveLength(
        1,
      );
      if (width < 480)
        expect(
          panel()!.querySelector("[data-chat-policy-live]"),
          "LIVE_REGION_MOVES_INTO_THE_MODAL_SHEET",
        ).not.toBeNull();
      expect(reviewRows(), "PANEL_LISTS_EVERY_UNRESOLVED_INPUT").toHaveLength(3);
      if (width >= 480) {
        const popoverLayer = getComputedStyle(document.documentElement)
          .getPropertyValue("--bk-z-popover")
          .trim();
        expect(getComputedStyle(panel()!).zIndex, "PANEL_USES_NAMED_POPOVER_LAYER").toBe(
          popoverLayer,
        );
      }
      expect(
        (await openRow("Network input")).textContent,
        "INPUT_WITH_NO_STEP_IS_LISTED",
      ).toContain("could not identify which tool opened it");
      const searchDetail = await openRow("Workspace read"),
        search = searchDetail.textContent;
      // The input names its step as the transcript labels it (#6025).
      expect(
        searchDetail.querySelector("[data-occurrence-tool]")?.textContent,
        "REVIEW_NAMES_LINKED_SEARCH",
      ).toBe("Grep");
      expect(search).toContain("The host did not record a verified origin");
      expect(
        panel()!.querySelectorAll("[data-chat-policy-live]"),
        "ONE_LIVE_REGION_IN_A_DETAIL",
      ).toHaveLength(width < 480 ? 1 : 0);
      await back();
      const order = rows().map(labelOf);
      await openRow(order[0]!);
      expect((await patch()).prepares, "OPENING_A_DETAIL_SENDS_NOTHING").toBe(0);
      expect(panel()!.textContent).not.toMatch(
        /Mark as safe|Marked safe|trust this origin|future repositories|Verified safe/i,
      );
      await userEvent.click(action("Accept")!);
      await expect
        .poll(() => ui!.stores.safety.getState().projection?.unresolvedCount, { timeout: 5000 })
        .toBe(2);
      const state = await patch();
      expect(state.commits, "ONE_EXPLICIT_VERDICT").toBe(1);
      expect(state.decisions).toHaveLength(1);
      await expect.poll(() => reviewRows().length, { timeout: 5000 }).toBe(2);
      await expect.poll(focusedRow, { message: "FOCUS_MOVES_TO_NEXT_ROW" }).toBe(order[1]!);
      // The panel may still be about to read the inputs again after the verdict.
      await expect
        .poll(() => rowNamed(order[0]!)?.querySelector("[data-policy-row-meta]")?.textContent, {
          message: "THE_ACCEPTED_ROW_SAYS_SO",
        })
        .toContain("accepted by you");
      await expect
        .poll(() => panel()!.querySelector('[data-filter="cleared"]')?.getAttribute("aria-label"), {
          message: "ACCEPTED_COUNT",
        })
        .toBe("1 cleared");
      await expect
        .poll(() => disc.getAttribute("aria-label"))
        .toBe("Chat policy: 2 inputs to review");
      await page.screenshot({
        element: panel()!,
        path: `../../.vitest-attachments/safety-review/${theme}-${width}.png`,
      });
      const bounds = panel()!.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      await closePanel();
      await expect
        .poll(() => document.activeElement, { message: "ESCAPE_RETURNS_FOCUS_TO_DISC" })
        .toBe(disc);
      if (width >= 480) {
        await openPanel();
        await userEvent.click(page.getByRole("button", { name: "Outside safety details" }));
        await expect.poll(() => panel(), { message: "OUTSIDE_PRESS_CLOSES" }).toBeNull();
      }
      await disposeView();
      await view();
      expect((await patch()).commits, "RELOAD_NEVER_REPLAYS_A_VERDICT").toBe(1);
      expect(ui!.stores.safety.getState().projection?.unresolvedCount).toBe(2);
    });

test("a step mark opens the panel at its inputs; a resolved step opens at its accepted rows", async () => {
  await scene(1280, "light");
  const mark = markForTool();
  expect(mark.getAttribute("aria-label"), "MARK_NAMES_ITS_INPUTS_AND_ACT").toBe(
    "2 inputs to review · Opens chat policy",
  );
  const ids = mark.parentElement!.dataset.occurrences!.split(" ");
  const labels = ids.map((id) => labelFor(id));
  // Opened from the disc first: a mark pressed while the panel is open still moves focus to its input.
  await openPanel();
  await expect.poll(() => document.activeElement?.hasAttribute("data-policy-heading")).toBe(true);
  mark.focus();
  await userEvent.keyboard("{Enter}");
  const highlighted = () =>
    rows()
      .filter((r) => r.hasAttribute("data-highlighted"))
      .map(labelOf);
  await expect.poll(highlighted, { message: "MARK_HIGHLIGHTS_ITS_ROWS" }).toEqual(
    rows()
      .map(labelOf)
      .filter((l) => labels.includes(l)),
  );
  await expect
    .poll(() => highlighted().indexOf(focusedRow()!), { message: "MARK_FOCUSES_ITS_FIRST_ROW" })
    .toBe(0);
  expect(document.querySelector("[data-safety-details]"), "NO_PER_STEP_DIALOG").toBeNull();
  for (const [index, label] of labels.entries()) {
    await accept(label);
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === 2 - index &&
          rowNamed(label)?.dataset.policyRow === "cleared",
        { timeout: 5000 },
      )
      .toBe(true);
  }
  await expect
    .poll(() => markForToolResolved()?.getAttribute("aria-label"), {
      message: "MARK_UPDATES_WITHOUT_RELOAD",
    })
    .toBe("2 inputs accepted by you · Opens chat policy");
  await closePanel();
  await userEvent.click(markForToolResolved()!);
  await expect.poll(() => panel()).not.toBeNull();
  await expect
    .poll(
      () =>
        rows()
          .filter((r) => r.hasAttribute("data-highlighted"))
          .map((r) => r.dataset.policyRow),
      { message: "RESOLVED_STEP_OPENS_AT_ITS_ACCEPTED_ROWS" },
    )
    .toEqual(["cleared", "cleared"]);
  await expect
    .poll(() => labels.includes(labelOf(document.activeElement!.closest("li")!)), {
      message: "RESOLVED_STEP_FOCUSES_ITS_ACCEPTED_ROW",
    })
    .toBe(true);
  function markForToolResolved() {
    return marks().find((b) => b.parentElement?.dataset.occurrences === ids.join(" "));
  }
});

/** The installed runtime can reuse one tool-use ID for two differently named
 * calls in a turn (#4513): the input still shows once, at its first step. */
const reused: ChatMessage = {
  ...defaultMessage,
  toolCalls: [
    ...defaultMessage.toolCalls,
    {
      id: "tool_c",
      name: "Bash",
      inputJson: "{}",
      input: { command: "cat workspaces/ithaca/voyage.md" },
      output: "Penelope voyage notes",
      status: "complete",
    },
  ],
  parts: [
    { kind: "tool", toolIndex: 0 },
    { kind: "tool", toolIndex: 1 },
    { kind: "tool", toolIndex: 2 },
    { kind: "text", text: "Voyage notes retained." },
  ],
};
function transcriptCounts() {
  return marks().map(reviewCount);
}
/** The details a mark opens the panel at: its one row's detail, or each highlighted row's. */
async function details(button: HTMLButtonElement) {
  await userEvent.click(button);
  await expect.poll(() => panel()).not.toBeNull();
  const sections: string[] = [];
  if (detail()) sections.push(detail()!.textContent ?? "");
  else
    for (const label of rows()
      .filter((r) => r.hasAttribute("data-highlighted"))
      .map(labelOf))
      sections.push((await openRow(label)).textContent ?? "");
  await closePanel();
  return sections;
}
for (const width of [320, 1280])
  for (const hostSaw of ["id", "turn", false] as const)
    test(`${width}: a tool-use ID reused by differently named calls keeps one reviewable input${hostSaw === "id" ? ", unknown when the host saw both names" : hostSaw === "turn" ? ", unknown when the host could not check every ID" : ", labelled while the host saw one"}`, async () => {
      await scene(width, "light", false, reused);
      if (hostSaw) {
        await patch({ action: hostSaw === "id" ? "reuse" : "reuse-turn", id: "tool_c" });
        await expect
          .poll(() => ui!.stores.safety.getState().projection?.attributionUnknown?.length ?? 0, {
            timeout: 8000,
          })
          .toBeGreaterThan(0);
      }
      expect(transcriptCounts(), "REUSED_ID_COLLAPSED_COUNT").toEqual([2]);
      const sections = await details(marks()[0]!);
      expect(sections).toHaveLength(2);
      const search = sections.find((text) => text.includes("Workspace read"))!,
        fetch = sections.find((text) => text.includes("Web fetch"))!;
      const unknown =
        hostSaw === "id"
          ? "Unknown. More than one tool used this call ID"
          : "Unknown. The host could not verify that only one tool used this call ID in this turn.";
      if (hostSaw) {
        expect(search, "HOST_UNKNOWN_NAMES_NO_ACTION").not.toMatch(/(Local search|Bash|Grep)/);
        expect(search, "HOST_UNKNOWN_RENDERS_UNKNOWN").toContain(unknown);
      } else expect(search, "NO_HOST_FLAG_KEEPS_THE_LABEL").toContain("Grep");
      if (hostSaw === "turn")
        expect(fetch, "TURN_WIDE_COVERS_EVERY_INPUT").toContain(
          "Unknown. The host could not verify",
        );
      else expect(fetch, "UNIQUE_ID_KEEPS_ITS_ACTION").toContain("WebFetch");
      await userEvent.click(page.getByRole("button", { name: /^3 steps/ }));
      await expect.poll(() => host!.querySelectorAll("[data-tool-call]").length).toBe(3);
      expect(
        transcriptCounts().reduce((a, b) => a + b, 0),
        "REUSED_ID_EXPANDED_COUNT",
      ).toBe(2);
      const expanded = [...host!.querySelectorAll<HTMLElement>('[data-tool-call="tool_c"]')];
      expect(
        expanded.map((row) => row.querySelectorAll("[data-safety-indicator]").length),
        "REUSED_ID_ONE_REVIEWABLE_OCCURRENCE",
      ).toEqual([1, 0]);
      const only = await details(
        expanded[0]!.querySelector<HTMLButtonElement>("[data-safety-indicator] > button")!,
      );
      expect(only).toHaveLength(1);
      expect(only[0], "EXPANDED_VIEW_USES_THE_SAME_ATTRIBUTION").toContain(
        hostSaw ? unknown : "Grep",
      );
      expect(ui!.stores.safety.getState().projection?.unresolvedCount).toBe(3);
    });

/** A refresh clears the projection until its first page (#4513): the open
 * panel keeps the host verdict, including the refresh after an Accept. */
test("an open panel keeps the host attribution through a refresh", async () => {
  await scene(320, "light", false, reused);
  await patch({ action: "reuse", id: "tool_c" });
  await expect
    .poll(() => ui!.stores.safety.getState().projection?.attributionUnknown?.length ?? 0, {
      timeout: 8000,
    })
    .toBeGreaterThan(0);
  await openPanel();
  await openRow("Workspace read");
  const search = () => (detailLabel() === "Workspace read" ? (detail()?.textContent ?? "") : "");
  const seen: string[] = [];
  const observer = new MutationObserver(() => seen.push(search()));
  observer.observe(panel()!, { subtree: true, childList: true, characterData: true });
  try {
    flushSync(() => ui!.stores.safety.getState().begin("odyssey_refresh"));
    expect(ui!.stores.safety.getState().projection).toBeNull();
    expect(search(), "REFRESH_KEEPS_THE_HOST_VERDICT").toContain("Unknown.");
    ui!.stores.safety.getState().refresh();
    await expect.poll(() => ui!.stores.safety.getState().status, { timeout: 5000 }).toBe("ready");
    await accept("Web fetch");
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === 2,
        { timeout: 5000 },
      )
      .toBe(true);
    await openRow("Workspace read");
  } finally {
    observer.disconnect();
  }
  expect(
    seen.filter((text) => /(Local search|Bash|Grep)/.test(text)),
    "REVIEW_NEVER_NAMES_A_FLAGGED_ACTION",
  ).toEqual([]);
  expect(search()).toContain("Unknown.");
});

test("mounted step marks share one turn index per messages array", async () => {
  await scene(1280, "light", false, reused);
  await userEvent.click(page.getByRole("button", { name: /^3 steps/ }));
  await expect.poll(() => host!.querySelectorAll("[data-tool-call]").length).toBe(3);
  const chat = ui!.stores.chat.getState(),
    buffer = chat.buffers.ithaca!,
    before = turnToolIndexBuilds();
  flushSync(() =>
    ui!.stores.chat.setState({
      buffers: { ...chat.buffers, ithaca: { ...buffer, messages: [...buffer.messages] } },
    }),
  );
  // The panel's own index and every mark read the one cached build.
  expect(turnToolIndexBuilds() - before, "ONE_INDEX_BUILD_PER_MESSAGES_ARRAY").toBe(1);
});

/** An ask exchange draws no step: the Grep under the same ID carries the input. */
const asked: ChatMessage = {
  ...defaultMessage,
  toolCalls: [
    {
      id: "tool_c",
      name: visibleToolName(ASK_USER_CONTRACT.name, "mcp__brain-ui__"),
      inputJson: "{}",
      input: {},
      status: "complete",
    },
    ...defaultMessage.toolCalls,
  ],
  parts: [
    { kind: "tool", toolIndex: 0 },
    { kind: "tool", toolIndex: 1 },
    { kind: "tool", toolIndex: 2 },
    { kind: "text", text: "Voyage notes retained." },
  ],
  askUserExchanges: [
    {
      requestId: "tool_c",
      questions: [
        {
          question: "Sail past the sirens?",
          header: "Course",
          multiSelect: false,
          options: [
            { label: "Sail on", description: "Keep the course" },
            { label: "Turn back", description: "Return to Aeaea" },
          ],
        },
      ],
    },
  ],
};
test("an ask exchange reusing a search ID leaves the input on the search step", async () => {
  await scene(320, "light", false, asked);
  // The egress input has no step: only the panel lists it.
  expect(
    transcriptCounts().reduce((a, b) => a + b, 0),
    "EVERY_STEP_INPUT_HAS_A_MARK",
  ).toBe(ui!.stores.safety.getState().projection!.unresolvedCount - 1);
  await userEvent.click(page.getByRole("button", { name: /^2 steps/ }));
  await expect.poll(() => host!.querySelectorAll("[data-tool-call]").length).toBe(2);
  expect(
    host!.querySelector('[data-tool-call="tool_c"] [data-safety-indicator]'),
    "SEARCH_STEP_CARRIES_THE_INPUT",
  ).not.toBeNull();
  expect(transcriptCounts().reduce((a, b) => a + b, 0)).toBe(2);
});

test("calls under a reused ID and an ID that looks like a repeat keep distinct cards", async () => {
  const errors = vi.spyOn(console, "error");
  try {
    const calls = (["Grep", "Bash", "Glob"] as const).map((name, i) => ({
      id: i < 2 ? "x" : "x:1",
      name,
      inputJson: "{}",
      input: { pattern: "sirens" },
      output: "notes/loom.md",
      status: "complete" as const,
    }));
    await scene(320, "light", false, {
      ...defaultMessage,
      toolCalls: calls,
      parts: [
        ...calls.map((_, toolIndex) => ({ kind: "tool" as const, toolIndex })),
        { kind: "text", text: "Voyage notes retained." },
      ],
    });
    await userEvent.click(page.getByRole("button", { name: /^3 steps/ }));
    await expect
      .poll(() => host!.querySelectorAll("[data-tool-call]").length, {
        message: "BUBBLE_DRAWS_EVERY_CALL",
      })
      .toBe(3);
    expect(timelineHeaders(host!)).toHaveLength(3);
    const timeline = document.createElement("div");
    document.body.append(timeline);
    const extra = createRoot(timeline);
    try {
      flushSync(() =>
        extra.render(
          <BrainUiProvider root={ui!}>
            <ToolMessage live toolCalls={calls} onApproval={noop} />
          </BrainUiProvider>,
        ),
      );
      expect(timelineHeaders(timeline).length, "TIMELINE_DRAWS_EVERY_CALL").toBe(3);
    } finally {
      flushSync(() => extra.unmount());
      timeline.remove();
    }
    expect(
      errors.mock.calls.map((args) => String(args[0])).filter((text) => text.includes("same key")),
      "TOOL_KEYS_NEVER_COLLIDE",
    ).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});

test("accepting midway through a long input list keeps actions and scroll position stable", async () => {
  await scene(1024, "dark");
  for (let i = 0; i < 24; i++) await patch({ action: "add", id: `voyage_${i}` });
  await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(27);
  await openPanel();
  const view = await openRow("Web fetch");
  const items = view.querySelectorAll<HTMLElement>("[data-occurrence]");
  const accept = (i: number) =>
    items[i]!.querySelector<HTMLButtonElement>("[data-occurrence-accept]")!;
  const show = (i: number) =>
    items[i]!.querySelector<HTMLButtonElement>('button[aria-label^="Show"]')!;
  accept(20).scrollIntoView({ block: "center" });
  const position = () => [
    panel()!.scrollTop,
    show(20).getBoundingClientRect().left,
    show(21).getBoundingClientRect().left,
  ];
  const before = position();
  expect(before[0]).toBeGreaterThan(0);
  let release!: () => void;
  prepareBarrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await userEvent.click(accept(20));
    await expect.poll(() => items[20]!.dataset.occurrence).toBe("accepting");
    expect(position()).toEqual(before);
    expect(accept(21).disabled).toBe(true);
    expect(items[20]!.querySelector(".bk-action-spinner")).not.toBeNull();
  } finally {
    release();
  }
  await expect.poll(() => items[20]!.dataset.occurrence).toBe("accepted");
  await expect.poll(() => accept(21)?.disabled).toBe(false);
  expect(position()).toEqual(before);
  accept(21).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => items[21]!.dataset.occurrence).toBe("accepted");
  await expect.poll(() => document.activeElement === accept(22)).toBe(true);
  expect(position()).toEqual(before);
});

test("open delivery, pruning, recorder loss and explicit unavailable evidence remain restrictive", async () => {
  await scene(320, "dark");
  await patch({ action: "add", id: "tool_open", finalized: false });
  await expect
    .poll(() => ui!.stores.safety.getState().projection?.unresolvedCount, { timeout: 5000 })
    .toBe(4);
  // The earlier tool call remains in chat history outside the mounted transcript.
  const chat = ui!.stores.chat.getState(),
    buffer = chat.buffers.ithaca!;
  const earlier = {
    ...message,
    id: "earlier",
    toolCalls: [{ ...message.toolCalls[0]!, id: "tool_open" }],
  };
  flushSync(() =>
    ui!.stores.chat.setState({
      buffers: { ...chat.buffers, ithaca: { ...buffer, messages: [earlier, message] } },
    }),
  );
  expect(discIn().getAttribute("aria-label"), "OPEN_DELIVERY_IS_RECORDING").toBe(
    "Chat policy: recording input, 4 inputs to review",
  );
  await openPanel();
  // The open delivery is drawn with the turn's other fetches (#6025): its row
  // counts it as arriving, and its drill-in draws it arriving, with no Accept,
  // and says why.
  const arriving = rows().find((r) =>
    r.querySelector("[data-policy-row-meta]")?.textContent?.includes("arriving"),
  )!;
  expect(arriving, "OPEN_DELIVERY_IS_ARRIVING").toBeTruthy();
  await userEvent.click(arriving.querySelector<HTMLElement>("button")!);
  await expect.poll(detail).not.toBeNull();
  const section = () => detail()!;
  const open = section().querySelector<HTMLElement>('[data-occurrence="arriving"]');
  expect(open, "THE_OPEN_DELIVERY_IS_DRAWN_ARRIVING").not.toBeNull();
  expect(open!.querySelector("[data-occurrence-accept]"), "NO_ACCEPT_WHILE_ARRIVING").toBeNull();
  expect(section().textContent, "OPEN_DELIVERY_EXPLAINS_REFUSAL").toContain("Still arriving");
  expect(
    section().querySelectorAll('[data-occurrence="review"] [data-occurrence-accept]').length,
    "THE_DELIVERED_INPUT_KEEPS_ITS_ACCEPT",
  ).toBe(1);
  expect(section().textContent).toContain("WebFetch");
  expect(enabled(action("Accept")), "OPEN_DELIVERY_OFFERS_NO_GRANT").toBe(false);
  flushSync(() => ui!.stores.safety.getState().refresh());
  expect(section().textContent).toContain("Current evidence is unavailable or incomplete.");
  expect(section().textContent, "REFRESH_PRESERVES_DELIVERY_UNCERTAINTY").not.toContain(
    "never confirmed",
  );
  expect(action("New chat")).toBeNull();
  await expect.poll(() => section().textContent).toContain("Still arriving");
  const live = ui!.stores.safety.getState().projection!;
  flushSync(() =>
    ui!.stores.safety.setState({
      projection: { ...live, reasons: [...live.reasons, "recording_failed"] },
    }),
  );
  expect(section().textContent).toContain("Recording failed. This chat stays restricted");
  expect(enabled(action("New chat")), "RECORDER_LOSS_OFFERS_NEW_CHAT").toBe(true);
  expect(section().textContent).not.toContain("Still arriving");
  flushSync(() => ui!.stores.safety.setState({ projection: live }));
  await closePanel();
  await patch({ action: "prune" });
  ui!.stores.safety.getState().refresh();
  await expect.poll(() => ui!.stores.safety.getState().status).toBe("ready");
  expect(host!.querySelectorAll("[data-safety-indicator]").length).toBeGreaterThan(0);
  await patch({ action: "loss" });
  await expect
    .poll(() => ui!.stores.safety.getState().projection?.reasons, { timeout: 5000 })
    .toContain("recording_failed");
  await openPanel();
  expect(discIn().getAttribute("aria-label"), "RECORDER_LOSS_OUTRANKS_RECORDING").toMatch(
    /^Chat policy: restricted for this chat/,
  );
  expect(
    panel()!.querySelector("[data-policy-reason]")!.textContent,
    "RECORDER_LOSS_IS_THE_REASON",
  ).toContain("Recording is unavailable");
  expect(panel()!.querySelector("[data-policy-action]")!.textContent).toBe("New chat");
  expect(discIn().getAttribute("aria-label")).not.toContain("normal policy");
  expect((await patch()).commits).toBe(0);
});

test("only a complete healthy zero-trigger read restores normal; partial state never does", async () => {
  await scene(320, "light");
  await openPanel();
  for (let remaining = 3; remaining > 0; remaining--) {
    await accept(labelOf(reviewRows()[0]!));
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === remaining - 1,
        { timeout: 5000 },
      )
      .toBe(true);
  }
  await expect
    .poll(() => discIn().getAttribute("aria-label"), {
      message: "COMPLETE_ZERO_UNRESOLVED_RESTORES_NORMAL",
    })
    .toBe("Chat policy: normal policy");
  await expect
    .poll(() => document.activeElement?.hasAttribute("data-policy-heading"), {
      message: "LAST_ACCEPT_FOCUSES_THE_HEADER",
    })
    .toBe(true);
  expect(
    panel()!.querySelector("[data-policy-limits]"),
    "NORMAL_HAS_NO_RESTRICTION_EFFECTS",
  ).toBeNull();
  expect(panel()!.querySelector("[data-policy-band]")!.getAttribute("data-policy-band")).toBe(
    "normal",
  );
  expect((await patch()).commits).toBe(3);
  flushSync(() => ui!.stores.safety.setState({ status: "partial", normal: true }));
  expect(discIn().getAttribute("aria-label"), "PARTIAL_STATE_CANNOT_PRINT_NORMAL").not.toContain(
    "normal policy",
  );
});

test("read-only clients keep evidence without grant controls and retirement purges the open panel", async () => {
  await scene(320, "dark");
  flushSync(() =>
    ui!.stores.safety.setState({
      capabilities: {
        ...ui!.stores.safety.getState().capabilities!,
        review: false,
        readOnlyReason: "owner_required",
      },
    }),
  );
  await openPanel();
  await openRow(labelOf(rows()[0]!));
  expect(detail()!.textContent).toContain("Only the authenticated owner");
  flushSync(() =>
    ui!.stores.safety.setState({
      capabilities: {
        ...ui!.stores.safety.getState().capabilities!,
        readOnlyReason: "review_unavailable",
      },
    }),
  );
  expect(detail()!.textContent).toContain("This host has not enabled safety reviews");
  expect(
    panel()!.querySelector("[data-policy-detail-actions]"),
    "READ_ONLY_VIEW_OFFERS_NO_GRANT",
  ).toBeNull();
  await patch({ action: "retire" });
  await expect.poll(() => ui!.stores.safety.getState().reason, { timeout: 5000 }).toBe("retired");
  expect(rows(), "RETIRED_HISTORY_PURGES_OPEN_ROWS").toHaveLength(0);
  expect(detail(), "RETIRED_HISTORY_CLOSES_THE_OPEN_DETAIL").toBeNull();
  expect(discIn().getAttribute("aria-label")).toBe("Chat policy: policy state unknown");
  expect(host!.querySelectorAll("[data-safety-indicator]").length).toBe(0);
  expect(Object.keys(ui!.stores.safety.getState().records)).toEqual([]);
});

test("same-owner disconnect and replay keep read-only evidence without resuming a decision", async () => {
  await scene(320, "dark");
  const mark = markForTool(),
    disc = discIn();
  await openPanel();
  const count = rows().length;
  await openRow(labelOf(rows()[0]!));
  expect(enabled(action("Accept"))).toBe(true);
  const before = disc.getBoundingClientRect(),
    buttons = host!.querySelectorAll("[data-safety-indicator]").length;
  const client = safetyClient!,
    current = ui!;
  socket!.close();
  flushSync(() => client.disconnected());
  expect(
    host!.querySelectorAll("[data-safety-indicator]").length,
    "DISCONNECT_RETAINS_READ_ONLY_MARKS",
  ).toBe(buttons);
  expect(rows().length, "DISCONNECT_RETAINS_READ_ONLY_ROWS").toBe(count);
  expect(disc.getBoundingClientRect(), "DISCONNECT_RETAINS_DISC_GEOMETRY").toEqual(before);
  expect(disc.getAttribute("aria-label"), "DISCONNECTED_EVIDENCE_IS_UNKNOWN").toBe(
    "Chat policy: policy state unknown, 3 inputs to review",
  );
  expect(
    current.stores.safety.getState().normal,
    "DISCONNECTED_EVIDENCE_CANNOT_RESTORE_NORMAL",
  ).toBe(false);
  expect(detail()!.textContent).toContain("It will refresh on reconnect");
  expect(detail()!.textContent).not.toContain("Only the authenticated owner");
  expect(action("Refresh"), "NO_REFRESH_BUTTON_OFFLINE").toBeNull();
  expect(action("Accept"), "NO_ACCEPT_OFFLINE").toBeNull();
  client.refresh();
  expect(current.stores.safety.getState().reason).toBe("disconnected");
  socket = new WebSocket(fixture!.url.replace("http:", "ws:") + "/ws");
  const next = socket;
  next.onopen = () =>
    next.send(
      JSON.stringify({
        type: "client_hello",
        protocolRev: 5,
        capabilities: { sessionSafetyHistory: true, chatDeletion: true },
      }),
    );
  next.onmessage = (e) => {
    const parsed = parseServerMessage(String(e.data));
    if (!parsed.ok) throw new Error(parsed.error);
    client.frame(parsed.message);
  };
  await expect.poll(() => current.stores.safety.getState().status, { timeout: 5000 }).toBe("ready");
  expect(mark.isConnected, "REPLAY_RETAINS_ORIGINAL_MARK_NODE").toBe(true);
  await expect
    .poll(() => enabled(action("Accept")), { message: "RECONNECT_REFRESHES_WITHOUT_A_BUTTON" })
    .toBe(true);
  expect((await patch()).commits, "RECONNECT_DOES_NOT_SEND_A_DECISION").toBe(0);
});

test("two live owner views keep independent review scope and converge after every verdict", async () => {
  await scene(1280, "light", true);
  const first = {
    ui: ui!,
    socket: socket!,
    renderer: renderer!,
    host: host!,
    client: safetyClient!,
  };
  // A second root and socket, with separate caches and UI state, read the same
  // real writer. Disposal restores ownership so every resource is closed.
  ui = undefined;
  socket = undefined;
  renderer = undefined;
  host = undefined;
  safetyClient = undefined;
  try {
    await view(true);
    const second = { ui: ui!, host: host! };
    for (let remaining = 3; remaining > 0; remaining--) {
      const active = remaining % 2 === 1 ? first : second;
      await openPanel(discIn(active.host));
      await accept(labelOf(reviewRows()[0]!), active.ui);
      for (const current of [first, second]) {
        await expect
          .poll(
            () =>
              current.ui.stores.safety.getState().status === "ready" &&
              current.ui.stores.safety.getState().projection?.unresolvedCount === remaining - 1,
            { timeout: 5000 },
          )
          .toBe(true);
        await expect
          .poll(
            () => discIn(current.host).getAttribute("aria-label") === "Chat policy: normal policy",
            { message: "TWO_VIEWS_RESTORE_ONLY_AFTER_LAST_VERDICT" },
          )
          .toBe(remaining === 1);
      }
      await closePanel();
    }
    expect((await patch()).commits, "TWO_VIEWS_COMMIT_EXACTLY_ONE_VERDICT_PER_TRIGGER").toBe(3);
    await patch({ action: "add", id: "tool_d", finalized: false });
    for (const current of [first, second]) {
      await expect
        .poll(() => current.ui.stores.safety.getState().projection?.unresolvedCount, {
          timeout: 5000,
        })
        .toBe(1);
      expect(
        discIn(current.host).getAttribute("aria-label"),
        "TWO_VIEWS_FUTURE_INPUT_RESTRICTS_AGAIN",
      ).not.toContain("normal policy");
    }
  } finally {
    await disposeView();
    ui = first.ui;
    socket = first.socket;
    renderer = first.renderer;
    host = first.host;
    safetyClient = first.client;
  }
});

/** The detail a mark opens, or its first highlighted row's. */
async function markDetail(mark: HTMLButtonElement) {
  await userEvent.click(mark);
  await expect.poll(() => panel()).not.toBeNull();
  if (detail()) return detail()!;
  return openRow(labelOf(rows().find((r) => r.hasAttribute("data-highlighted"))!));
}

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    test(`${width} ${theme}: historical source admission is distinct from a human verdict`, async () => {
      await scene(width, theme);
      const initialWidth = document.documentElement.scrollWidth;
      const records = { ...ui!.stores.safety.getState().records };
      for (const [id, r] of Object.entries(records))
        if (r.kind === "occurrence")
          records[id] = {
            ...r,
            admission: {
              trusted: true as const,
              ruleId: "ithaca-source",
              policyHash: "a".repeat(64),
              trustRevision: "7",
              collectionRevision: "3",
            },
          };
      flushSync(() => ui!.stores.safety.setState({ records }));
      const mark = marks().find((b) =>
        b.getAttribute("aria-label")?.includes("trusted at admission"),
      )!;
      expect(mark, "SOURCE_DECISION_NEVER_READS_AS_UNRESOLVED_OR_HUMAN_VERDICT").toBeTruthy();
      const opened = await markDetail(mark);
      expect(opened.textContent).toContain("source rule ithaca-source · trust revision 7");
      expect(opened.textContent).toContain("grants no current recipient permission");
      expect(action("Accept")).toBeNull();
      await back();
      expect(
        rows().map((r) => r.querySelector("[data-policy-row-meta]")!.textContent),
        "ROWS_SAY_TRUSTED_AT_ADMISSION",
      ).toEqual(rows().map(() => expect.stringContaining("trusted at admission")));
      const bounds = panel()!.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      expect(
        document.documentElement.scrollWidth,
        "ADMISSION_DETAILS_ADD_NO_PAGE_OVERFLOW",
      ).toBeLessThanOrEqual(initialWidth);
    });

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    test(`${width} ${theme}: an immutable repository read trusted by its rule names its repository and commit`, async () => {
      await scene(width, theme);
      const initialWidth = document.documentElement.scrollWidth;
      const records = { ...ui!.stores.safety.getState().records };
      for (const [id, r] of Object.entries(records))
        if (r.kind === "occurrence")
          records[id] = {
            ...r,
            source: "workspace_read",
            detector: "tool_file_input",
            provenance: {
              kind: "github_read" as const,
              repository: {
                kind: "github_repository" as const,
                host: "github.com" as const,
                owner: "odysseus",
                repository: "ithaca",
                repositoryId: "101",
              },
              ownerId: "201",
              ref: "refs/heads/main",
              commit: "c".repeat(40),
              acquisitionId: "acquisition_ithaca",
              contentHash: "d".repeat(64),
              immutable: true as const,
              verifiedBy: "managed_acquisition" as const,
            },
            admission: {
              trusted: true as const,
              ruleId: "ithaca",
              policyHash: "a".repeat(64),
              trustRevision: "7",
              collectionRevision: "3",
            },
          };
      flushSync(() => ui!.stores.safety.setState({ records }));
      const mark = marks().find((b) =>
        b.getAttribute("aria-label")?.includes("trusted at admission"),
      )!;
      expect(mark, "REPOSITORY_READ_NEVER_READS_AS_UNRESOLVED").toBeTruthy();
      const opened = await markDetail(mark);
      expect(opened.textContent, "REPOSITORY_READ_NAMES_REPOSITORY_AND_COMMIT").toContain(
        "github.com/odysseus/ithaca @ cccccccccccc",
      );
      expect(opened.textContent).toContain("source rule ithaca · trust revision 7");
      expect(action("Accept")).toBeNull();
      const bounds = panel()!.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      expect(
        document.documentElement.scrollWidth,
        "REPOSITORY_DETAILS_ADD_NO_PAGE_OVERFLOW",
      ).toBeLessThanOrEqual(initialWidth);
    });

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    test(`${width} ${theme}: Trust this repository opens its rule screen from one verified read`, async () => {
      await scene(width, theme);
      const initialWidth = document.documentElement.scrollWidth;
      const state = ui!.stores.safety.getState();
      const [id, first] = Object.entries(state.records).find(([, r]) => r.kind === "occurrence")!;
      flushSync(() =>
        ui!.stores.safety.setState({
          records: {
            [id]: {
              ...first,
              source: "workspace_read",
              detector: "tool_file_input",
              exposure: "finalized",
              provenance: {
                kind: "github_read" as const,
                repository: {
                  kind: "github_repository" as const,
                  host: "github.com" as const,
                  owner: "odysseus",
                  repository: "ithaca",
                  repositoryId: "101",
                },
                ownerId: "201",
                ref: "refs/heads/main",
                commit: "c".repeat(40),
                acquisitionId: "acquisition_ithaca",
                contentHash: "d".repeat(64),
                immutable: true as const,
                verifiedBy: "managed_acquisition" as const,
              },
              admission: { trusted: false as const, policyHash: null, trustRevision: "7" },
            } as (typeof state.records)[string],
          },
          capabilities: { ...state.capabilities!, repositoryFutureRules: true },
        }),
      );
      await openPanel();
      await openRow("Workspace read");
      const always = action("Always allow…");
      expect(always?.getAttribute("aria-label"), "REPOSITORY_ROW_OFFERS_ITS_REPOSITORY_RULE").toBe(
        "Always allow github.com/odysseus/ithaca…",
      );
      await userEvent.click(always!);
      await expect.poll(() => panel()?.querySelector("[data-policy-rule]") ?? null).not.toBeNull();
      expect(
        panel()!.querySelector("[data-policy-rule]")!.textContent,
        "RULE_SCREEN_NAMES_THE_REPOSITORY",
      ).toContain("github.com/odysseus/ithaca");
      const bounds = panel()!.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      expect(
        document.documentElement.scrollWidth,
        "REPOSITORY_RULE_SCREEN_ADDS_NO_PAGE_OVERFLOW",
      ).toBeLessThanOrEqual(initialWidth);
    });

for (const theme of ["light", "dark"])
  test(`${theme}: a mixed reviewed group names its remaining input to review`, async () => {
    await scene(320, theme);
    const mark = markForTool();
    await userEvent.click(mark);
    await expect.poll(() => panel()).not.toBeNull();
    await accept("Web fetch");
    await expect
      .poll(
        () =>
          ui!.stores.safety.getState().status === "ready" &&
          ui!.stores.safety.getState().projection?.unresolvedCount === 2,
        { timeout: 5000 },
      )
      .toBe(true);
    await closePanel();
    expect(mark.getAttribute("aria-label"), "GROUP_NAMES_ITS_REMAINING_INPUT").toBe(
      "1 input to review of 2 · Opens chat policy",
    );
    await userEvent.click(mark);
    await expect.poll(() => panel()).not.toBeNull();
    await expect
      .poll(() => document.activeElement?.closest("li")?.textContent ?? "", {
        message: "GROUP_OPENS_AT_ITS_REMAINING_INPUT",
      })
      .toContain("Workspace read");
    expect(rowNamed("Web fetch")!.textContent).toContain("accepted by you");
  });

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    for (const mode of ["reviewed", "unresolved", "both"] as const)
      test(`${width} ${theme}: mixed trusted history keeps each verdict kind (${mode})`, async () => {
        await scene(width, theme);
        const state = ui!.stores.safety.getState(),
          occ = Object.values(state.records).filter((r) => r.kind === "occurrence");
        expect(occ.length).toBeGreaterThanOrEqual(3);
        const at = Date.UTC(2026, 6, 12, 10),
          hasReviewed = mode !== "unresolved",
          hasUnresolved = mode !== "reviewed";
        const base = (r: (typeof occ)[number]) => ({
          ...r,
          turnId: message.turnId!,
          entry: { kind: "tool" as const, toolUseId: "tool_a" },
          observedAt: at,
        });
        const trusted = {
          ...base(occ[0]!),
          source: "web_fetch" as const,
          admission: {
            trusted: true as const,
            ruleId: "ithaca-source",
            policyHash: "a".repeat(64),
            trustRevision: "7",
            collectionRevision: "3",
          },
        };
        const reviewed = {
          ...base(occ[1]!),
          source: "mcp_document" as const,
          admission: { trusted: false as const, policyHash: null, trustRevision: "0" },
        };
        const unresolved = {
          ...base(occ[2]!),
          source: "workspace_read" as const,
          admission: { trusted: false as const, policyHash: null, trustRevision: "0" },
        };
        const records: Record<string, SafetyRecord> = { [trusted.id]: trusted };
        if (hasReviewed) {
          records[reviewed.id] = reviewed;
          const identity = state.identity;
          if (!identity || !("sessionId" in identity)) throw new Error("Missing session");
          records.mixed_verdict = {
            id: "mixed_verdict",
            sequence: "999999",
            observedAt: at,
            turnId: message.turnId!,
            bindingId: reviewed.bindingId,
            occurrenceId: reviewed.id,
            detailPruned: false,
            kind: "safe_decision",
            session: identity,
            requestId: "mixed_request",
            principalId: "odysseus",
            verdict: "safe",
            channel: "owner_history",
          };
        }
        if (hasUnresolved) records[unresolved.id] = unresolved;
        flushSync(() =>
          ui!.stores.safety.setState({
            records,
            projection: {
              ...state.projection!,
              unresolvedCount: hasUnresolved ? 1 : 0,
              earliestUnresolvedId: hasUnresolved ? unresolved.id : null,
              restriction: hasUnresolved ? "restricted" : "normal",
              reasons: hasUnresolved ? ["unresolved"] : [],
            },
            normal: !hasUnresolved && state.projection?.coverage.state === "complete",
          }),
        );
        const mark = marks()[0]!;
        expect(mark).toBeTruthy();
        if (hasUnresolved)
          expect(
            mark.getAttribute("aria-label"),
            "MIXED_GROUP_COUNTS_ONLY_ITS_UNRESOLVED_INPUT",
          ).toMatch(/^1 input to review of [23] /);
        else
          expect(mark.getAttribute("aria-label"), "MIXED_HISTORY_IS_RESOLVED").toContain(
            "accepted, trusted or refused",
          );
        await userEvent.click(mark);
        await expect.poll(() => panel()).not.toBeNull();
        if (detail()) await back();
        const meta = (label: string) =>
          rowNamed(label)?.querySelector("[data-policy-row-meta]")?.textContent ?? "";
        expect(meta(labelFor(trusted.id)), "TRUSTED_AT_ADMISSION_ROW").toContain(
          "trusted at admission",
        );
        if (hasReviewed) {
          const human = labelFor(reviewed.id);
          expect(meta(human), "ACCEPTED_BY_YOU_ROW").toContain("accepted by you");
          expect((await openRow(human)).textContent, "HISTORY_KEEPS_THE_RECORDED_SOURCE").toContain(
            "The host did not record a verified origin",
          );
          await back();
        }
        expect(
          panel()!.querySelector('[data-filter="cleared"]')!.getAttribute("aria-label"),
          "CLEARED_COUNTS_SOURCE_AND_HUMAN",
        ).toBe(hasReviewed ? "2 cleared" : "1 cleared");
        const bounds = panel()!.getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(innerWidth);
      });

for (const width of [320, 1280])
  for (const theme of ["light", "dark"])
    for (const tunnel of [false, true])
      test(`${width} ${theme}: IPv6 safety authority stays unambiguous (tunnel ${tunnel})`, async () => {
        await scene(width, theme);
        const records = { ...ui!.stores.safety.getState().records };
        for (const [id, r] of Object.entries(records))
          if (r.kind === "occurrence")
            records[id] = {
              ...r,
              admission: {
                trusted: true,
                ruleId: "ithaca-source",
                policyHash: "a".repeat(64),
                trustRevision: "7",
                collectionRevision: "3",
              },
              provenance: tunnel
                ? {
                    kind: "tunnel_authority",
                    authority: { host: "::1", port: 443 },
                    verifiedBy: "host_proxy",
                  }
                : {
                    kind: "web_origin",
                    origin: { scheme: "http", host: "::1", port: 8080 },
                    verifiedBy: "host_transport",
                  },
            };
        flushSync(() => ui!.stores.safety.setState({ records }));
        await openPanel();
        const exact = tunnel ? "[::1]:443" : "http://[::1]:8080",
          port = tunnel ? "tunnel · :443" : "http · :8080";
        const shown: string[] = [];
        for (const label of rows().map(labelOf)) {
          shown.push(label, (await openRow(label)).textContent ?? "");
          await back();
        }
        const text = shown.join("\n");
        expect(text, "IPV6_ROWS_BRACKET_THE_HOST").toMatch(
          new RegExp(`\\[::1\\]|${exact.replace(/[[\]]/g, "\\$&")}`),
        );
        if (rows().some((r) => labelOf(r) === "[::1]"))
          expect(text, "A_HOST_ROW_NAMES_ITS_PORT").toContain(port);
        expect(text, "IPV6_NEVER_UNBRACKETED").not.toMatch(/(^|[^[])::1:/);
      });

test(
  "an individual live update precedes the commit response",
  { timeout: watchdogMs(20000) },
  async () => {
    await page.viewport(320, 900);
    fixture = (await commands.safetyServer({ op: "start" })) as typeof fixture;
    await view();
    await patch({ action: "add_verified" });
    await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
    await openPanel();
    await openRow("ithaca.invalid");
    let responseObserved = false;
    commitBarrier = async (result) => {
      const receipt = result.body as {
        receipt?: { stage: string };
        currentProjection: { evidenceRevision: string };
      };
      expect(result.status).toBe(200);
      expect(receipt.receipt?.stage).toBe("verdict_committed");
      await expect
        .poll(() => ui!.stores.safety.getState().revision, { timeout: watchdogMs(5000) })
        .toBe(receipt.currentProjection.evidenceRevision);
      responseObserved = true;
    };
    const tick = ui!.stores.safety.getState().refreshTick;
    await userEvent.click(action("Accept")!);
    // Response delivery has no one-second product deadline. First await the
    // real committed response with its own live update observed; then await
    // React's acknowledgement. Both are bounded hang watchdogs.
    await expect.poll(() => responseObserved, { timeout: watchdogMs(5000) }).toBe(true);
    // The live update already settled the input; no cancellation is reported.
    await expect
      .poll(() => rowNamed("ithaca.invalid")?.dataset.policyRow, { timeout: watchdogMs(5000) })
      .toBe("cleared");
    expect(panel()!.textContent).not.toContain("Review cancelled");
    expect(panel()!.textContent).not.toContain("result is unknown");
    // The row settled before the response; its reviewer still checks the receipt and reads afresh.
    await expect
      .poll(() => ui!.stores.safety.getState().refreshTick > tick, {
        timeout: watchdogMs(5000),
        message: "POST_COMMIT_READ_RUNS_AFTER_THE_ROW_MOVES",
      })
      .toBe(true);
    expect((await patch()).decisions).toHaveLength(1);
  },
);

for (const width of [320, 1280])
  test(`${width}: refused fetches need no verdict and ended unknown delivery explains recovery`, async () => {
    await scene(width, "light");
    const state = ui!.stores.safety.getState();
    const entry = Object.values(state.records).find(
      (r) => r.kind === "occurrence" && r.entry?.toolUseId === "tool_a",
    )!;
    const identity = state.identity!;
    const projection = { ...state.projection!, unresolvedCount: 2 };
    const exposure = {
      id: "refused_fetch",
      sequence: "999999",
      observedAt: entry.observedAt,
      turnId: entry.turnId,
      bindingId: entry.bindingId,
      occurrenceId: entry.id,
      detailPruned: false,
      kind: "exposure" as const,
      state: "not_delivered" as const,
    };
    flushSync(() =>
      ui!.stores.safety.setState({
        identity,
        records: { ...state.records, [exposure.id]: exposure },
        projection,
      }),
    );
    await openPanel();
    const label = labelFor(entry.id);
    expect(rowNamed(label)!.dataset.policyRow, "REFUSED_FETCH_IS_HISTORY").toBe("cleared");
    expect(rowNamed(label)!.textContent).toContain("refused before delivery");
    const section = await openRow(label);
    expect(section.textContent).toContain("refused before delivery");
    expect(action("Accept")).toBeNull();
    await back();
    flushSync(() =>
      ui!.stores.safety.setState({
        records: { ...state.records, [exposure.id]: { ...exposure, state: "interrupted_unknown" } },
        projection: state.projection,
      }),
    );
    expect(rowNamed(label)!.dataset.policyRow).toBe("blocked");
    expect((await openRow(label)).textContent).toContain("never confirmed as delivered");
    flushSync(() =>
      ui!.stores.safety.setState({
        records: { ...state.records, [exposure.id]: { ...exposure, state: "open" } },
        projection: { ...projection, coverage: { ...projection.coverage, epochs: [] } },
      }),
    );
    expect(detail()!.textContent).not.toContain("Still arriving");
    expect(detail()!.textContent).toContain("never confirmed as delivered");
    expect(enabled(action("New chat")), "ENDED_UNKNOWN_DELIVERY_OFFERS_NEW_CHAT").toBe(true);
    await back();
    expect(panel()!.querySelector("[data-policy-action]")!.textContent).toBe("New chat");
  });

test("a workspace search names the known source and a live recorder can still acknowledge coverage", async () => {
  await scene(320, "light");
  const state = ui!.stores.safety.getState();
  const projection = state.projection!;
  const epoch = {
    ...projection.coverage.epochs[0]!,
    status: "incomplete" as const,
    reason: "missing_detector_acknowledgement",
    endSequence: null,
  };
  const original = Object.values(state.records).find(
    (r) => r.kind === "occurrence" && r.entry?.toolUseId === "tool_c",
  );
  if (original?.kind !== "occurrence") throw new Error("Missing search");
  flushSync(() =>
    ui!.stores.safety.setState({
      records: {
        ...state.records,
        [original.id]: { ...original, source: "workspace_read", detector: "tool_search_output" },
      },
      projection: {
        ...projection,
        coverage: { ...projection.coverage, state: "incomplete", epochs: [epoch] },
      },
    }),
  );
  expect(discIn().getAttribute("aria-label"), "STARTING_RECORDER_IS_RECORDING").toMatch(
    /^Chat policy: recording input/,
  );
  await openPanel();
  expect(panel()!.querySelector("[data-policy-band] h2")!.textContent).toBe("Starting recording");
  expect(panel()!.querySelector("[data-policy-subtitle]")!.textContent).toBe(
    "Restricted until the host confirms recording",
  );
  expect(
    panel()!.querySelector("[data-policy-action]"),
    "STARTING_RECORDER_OFFERS_NO_NEW_CHAT",
  ).toBeNull();
  expect(panel()!.textContent).not.toContain("Earlier inputs were not fully recorded");
  const detailText = async (label = `Search result · ${SEARCH_WORDS.workspace_read}`) =>
    (await openRow(label)).textContent ?? "";
  expect(await detailText()).toContain("A matched path is in the workspace");
  expect(await detailText()).not.toContain("could not identify the source of every returned match");
  for (const source of ["staged_share", "chat_attachment"] as const) {
    flushSync(() =>
      ui!.stores.safety.setState({
        records: {
          ...state.records,
          [original.id]: { ...original, source, detector: "tool_search_output" },
        },
      }),
    );
    const label = `Search result · ${SEARCH_WORDS[source]!}`;
    expect(await detailText(label)).toContain(`The matches came from ${SEARCH_WORDS[source]}.`);
    expect(await detailText(label)).not.toContain("could not identify the source");
  }
});

/**
 * Show in chat in the real Chat page: the input's turn is behind "Show N
 * earlier messages", so the window opens as far as that turn and its step's
 * mark is focused and in view. Evidence is set on the store directly; the
 * page's own socket is not opened.
 */
for (const [width, paged] of [
  [390, false],
  [1280, false],
  [390, true],
] as const)
  test(`${width}: Show in chat reaches an input outside the ${paged ? "loaded history" : "rendered message window"}`, async () => {
    await page.viewport(width, 800);
    document.documentElement.dataset.theme = "light";
    ui = createBrainUiRoot({ storage: null });
    ui.connection.connect = () => () => {};
    const at = Date.UTC(2026, 6, 12, 4, 40);
    const early: ChatMessage = {
      ...defaultMessage,
      id: "early",
      // Two runs in this message reuse tool_c. Text separates the runs.
      toolCalls: [...defaultMessage.toolCalls, { ...defaultMessage.toolCalls[1]!, name: "Bash" }],
      parts: [...defaultMessage.parts, { kind: "tool", toolIndex: 2 }],
      turnId: "early-turn",
      timestamp: at,
    };
    const filler: ChatMessage[] = Array.from(
      { length: 60 },
      (_, i) =>
        ({
          id: `m${i}`,
          turnId: `t${i}`,
          role: i % 2 ? "assistant" : "user",
          content: `Day ${i + 1} at sea: the crew rows on.`,
          isStreaming: false,
          timestamp: at + (i + 1) * 60_000,
          toolCalls: [],
          parts: [{ kind: "text", text: `Day ${i + 1} at sea: the crew rows on.` }],
        }) as ChatMessage,
    );
    // A later use of the same ID in this turn is in the initial window.
    const reuse: ChatMessage = {
      ...early,
      id: "later",
      timestamp: at + 61 * 60_000,
      toolCalls: [{ ...early.toolCalls[1]!, name: "Bash" }],
      parts: [
        { kind: "tool", toolIndex: 0 },
        { kind: "text", text: "Later step." },
      ],
      content: "Later step.",
    };
    const messages = paged
      ? [...filler, { ...reuse, turnId: "latest" }]
      : [early, ...filler, reuse];
    const range = { startIndex: 200, totalMessages: 300, rangeDigest: "a".repeat(64) };
    const reads: number[] = [];
    if (paged) {
      ui.stores.connection.setState({ wsStatus: "connected" });
      ui.connection.send = (message) => {
        if (message.type !== "session_resume" || !message.beforeIndex) return false;
        reads.push(message.beforeIndex);
        ui!.stores.chat.setState(({ buffers }) => ({
          buffers: {
            ithaca: {
              ...buffers.ithaca!,
              historyPage: {
                ...range,
                startIndex: message.beforeIndex!,
                status: reads.length === 1 ? "failed" : "loading",
              },
            },
          },
        }));
        return true;
      };
    }
    ui.stores.chat.setState({
      activeSessionId: "ithaca",
      buffers: {
        ithaca: {
          messages,
          historyPage: paged ? range : undefined,
          isStreaming: false,
          askUser: null,
          lastTouched: messages.at(-1)!.timestamp,
        },
      },
    });
    const session = { sessionId: "ithaca", historyOwnerId: "odysseus", historyGeneration: "1" };
    const occurrence: SafetyRecord = {
      kind: "occurrence",
      id: "occ_early",
      sequence: "1",
      observedAt: at,
      turnId: "early-turn",
      bindingId: "binding_early",
      occurrenceId: "occ_early",
      detailPruned: false,
      epochId: "epoch_1",
      source: "web_fetch",
      operationId: null,
      signalId: null,
      exposureId: null,
      exposure: "finalized",
      summary: "Sailing notice",
      entry: { kind: "tool", toolUseId: "tool_c" },
      detector: "proxy_input",
      provenance: null,
    };
    ui.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      identity: session,
      normal: false,
      revision: "1",
      records: { occ_early: occurrence },
      capabilities: { ...SAFETY_READ_CAPABILITIES, review: true },
      projection: {
        session,
        evidenceRevision: "1",
        unresolvedCount: 1,
        earliestUnresolvedId: "occ_early",
        pendingCount: 0,
        restriction: "restricted",
        reasons: ["unresolved"],
        coverage: {
          detectorVersion: 1,
          state: "complete",
          epochs: [
            {
              id: "epoch_1",
              backendId: "claude",
              startSequence: "0",
              endSequence: null,
              mandatory: [],
              acknowledged: [],
              status: "complete",
              reason: null,
            },
          ],
          exclusions: [],
        },
      },
    });
    host = document.createElement("div");
    host.style.cssText = `position:fixed;inset:0;display:flex;flex-direction:column;width:${width}px;height:800px`;
    document.body.append(host);
    renderer = createRoot(host);
    flushSync(() =>
      renderer!.render(
        <BrainUiProvider root={ui!}>
          <ChatPage />
        </BrainUiProvider>,
      ),
    );
    await expect
      .poll(() => host!.querySelector("[data-safety-indicator]"), {
        message: "EARLY_TURN_STARTS_OUTSIDE_THE_WINDOW",
      })
      .toBeNull();
    expect(host!.textContent).toMatch(/Show \d+ earlier messages?/);
    expect(host!.textContent).toContain("Later step.");
    const disc = discIn();
    expect(disc.getAttribute("aria-label")).toBe("Chat policy: 1 input to review");
    // This project emulates the OS reduced-motion preference: recording draws a static ring.
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches, "REDUCED_MOTION_PREMISE").toBe(
      true,
    );
    const live = ui!.stores.safety.getState().projection!;
    flushSync(() => ui!.stores.safety.setState({ projection: { ...live, pendingCount: 1 } }));
    expect(disc.getAttribute("aria-label")).toBe("Chat policy: recording input, 1 input to review");
    expect(
      disc.firstElementChild!.getAnimations().filter((a) => a instanceof CSSAnimation),
      "OS_REDUCED_MOTION_STOPS_THE_PULSE",
    ).toHaveLength(0);
    flushSync(() => ui!.stores.safety.setState({ projection: live }));
    const discBox = disc.getBoundingClientRect(),
      area = disc.parentElement!.getBoundingClientRect();
    expect(discBox.left - area.left, "DISC_IS_TOP_LEFT").toBeLessThanOrEqual(16);
    expect(discBox.top - area.top, "DISC_IS_IN_THE_TOP_BAND").toBeLessThanOrEqual(10);
    await openPanel(disc);
    expect(panel()!.querySelector("[data-policy-total]")?.textContent).toBe("1total");
    await openRow("Web fetch");
    expect(detail()!.querySelectorAll("[data-occurrence]")).toHaveLength(1);
    if (paged) {
      expect(reads, "look for the missing input only when its detail opens").toEqual([200]);
      await userEvent.click(page.getByRole("button", { name: "Retry earlier messages" }));
      expect(reads).toEqual([200, 200]);
      flushSync(() =>
        ui!.stores.chat
          .getState()
          .applyOlderHistory("ithaca", [], false, { ...range, startIndex: 100 }),
      );
      expect(reads).toEqual([200, 200, 100]);
      flushSync(() => ui!.stores.chat.getState().applyOlderHistory("ithaca", [early], false));
    }
    await userEvent.click(page.getByRole("button", { name: /^Show .* in chat$/ }));
    await expect.poll(() => panel(), { message: "SHOW_IN_CHAT_CLOSES_THE_PANEL" }).toBeNull();
    await expect
      .poll(
        () =>
          document.activeElement
            ?.closest('[data-tool-call="tool_c"] [data-safety-indicator]')
            ?.getAttribute("data-occurrences"),
        { message: "SHOW_IN_CHAT_FOCUSES_THE_STEP_MARK" },
      )
      .toBe("occ_early");
    const original = document.activeElement!.closest("[data-arrival-key]")!;
    expect(original.textContent).toContain("Voyage notes retained.");
    const expanded = () =>
      [...original.querySelectorAll<HTMLElement>('[role="button"],button')].filter(
        (b) => b.textContent === "Hide steps",
      );
    const summary = (label: string) =>
      [...original.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label));
    expect(expanded().length, "ONLY_THE_ORIGINAL_RUN_EXPANDS").toBe(1);
    expect(
      [...original.querySelectorAll("[data-tool-call]")].filter((row) => row.checkVisibility()),
    ).toHaveLength(2);
    expect(summary("1 step")).toBeDefined();
    expect(summary("2 steps")).toBeUndefined();
    expect(disc.getAttribute("aria-label")).toBe("Chat policy: 1 input to review");
    const mark = document.activeElement!.getBoundingClientRect(),
      scroller = document.activeElement!.closest(".overflow-y-auto")!.getBoundingClientRect();
    expect(
      mark.top >= scroller.top && mark.bottom <= scroller.bottom,
      "SHOW_IN_CHAT_SCROLLS_THE_STEP_INTO_VIEW",
    ).toBe(true);

    // Manual toggles address the same run as Show in chat.
    await userEvent.click(summary("1 step")!);
    await expect.poll(() => expanded().length).toBe(2);
    await userEvent.click(expanded()[0]!);
    await expect.poll(() => expanded().length, { message: "COLLAPSE_ONLY_THE_FIRST_RUN" }).toBe(1);
    expect(summary("2 steps")).toBeDefined();
    expect(summary("1 step")).toBeUndefined();

    // Events with no step still reveal the turn itself.
    const { entry: _step, ...event } = occurrence;
    flushSync(() => ui!.stores.safety.setState({ records: { occ_early: event } }));
    await openPanel(disc);
    await openRow("Web fetch");
    await userEvent.click(page.getByRole("button", { name: /^Show .* in chat$/ }));
    await expect
      .poll(() => document.activeElement === original, { message: "TURN_EVENT_FOCUSES_TURN" })
      .toBe(true);
  });

/** "Save rule" from a host's detail (#5987), against the real combined host operation. */
for (const width of [320, 1280])
  test(`${width}: Always allow… saves the reviewed rule and accepts only the named input, and reload shows its receipt`, async () => {
    await scene(width, "light");
    await patch({ action: "add_verified" });
    await expect.poll(() => ui!.stores.safety.getState().projection?.unresolvedCount).toBe(4);
    expect(
      ui!.stores.safety.getState().capabilities?.hostFutureRules,
      "HOST_OFFERS_SAVE_RULE",
    ).toBe(true);
    await openPanel();
    await openRow("ithaca.invalid");
    await userEvent.click(action("Always allow…")!);
    const rule = () => panel()!.querySelector<HTMLElement>("[data-policy-rule]");
    await expect.poll(rule).not.toBeNull();
    const save = () => [...rule()!.querySelectorAll<HTMLElement>("[role=button]")].at(-1)!;
    await expect.poll(() => save().textContent, { timeout: watchdogMs(5000) }).toBe("Save rule");
    expect(rule()!.textContent, "THIS_WILL_ACCEPTS_THE_NAMED_INPUT").toContain(
      "Accept 1 input in this chat",
    );
    expect((await patch()).commits, "NOTHING_COMMITTED_BEFORE_SAVE").toBe(0);
    await userEvent.click(save());
    await expect
      .poll(() => ui!.stores.safety.getState().projection?.unresolvedCount, {
        timeout: watchdogMs(5000),
      })
      .toBe(3);
    expect((await patch()).decisions, "ONLY_THE_NAMED_INPUT_IS_ACCEPTED").toHaveLength(1);
    await expect
      .poll(() => rowNamed("ithaca.invalid")?.textContent ?? "", { timeout: watchdogMs(5000) })
      .toContain("trusted from now on");
    await disposeView();
    await view();
    await openPanel();
    await expect
      .poll(() => rowNamed("ithaca.invalid")?.textContent ?? "", { timeout: watchdogMs(5000) })
      .toContain("trusted from now on");
    expect((await patch()).commits, "RELOAD_STATUS_NEVER_REPLAYS").toBe(1);
  });

async function markedHosts(width: number, count: number, oneHost = false) {
  await scene(width, "light");
  const state = ui!.stores.safety.getState();
  const sample = Object.values(state.records).find((r) => r.kind === "occurrence");
  if (sample?.kind !== "occurrence") throw new Error("Missing occurrence");
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < count; i++) {
    const id = `isle_${i}`;
    records[id] = {
      ...sample,
      id,
      occurrenceId: id,
      observedAt: message.timestamp + i,
      sequence: String(i + 1),
      source: "web_fetch",
      detector: "proxy_input",
      entry: i < (oneHost ? 1 : 2) ? { kind: "tool", toolUseId: "tool_a" } : undefined,
      provenance: {
        kind: "web_origin",
        origin: {
          scheme: "https",
          host: oneHost ? "ithaca.example" : `isle-${i}.example`,
          port: 443,
        },
        verifiedBy: "host_transport",
      },
      turnId: i < 2 ? "voyage" : `turn_${i}`,
    };
  }
  flushSync(() =>
    ui!.stores.safety.setState({
      records,
      projection: { ...state.projection!, unresolvedCount: count },
    }),
  );
  readHosts = [];
  return marks().find((b) => b.parentElement?.dataset.occurrences?.split(" ").includes("isle_0"))!;
}

for (const width of [390, 1280])
  test(`${width}: a retained multi-group mark reveals the late row after refresh`, async () => {
    const mark = await markedHosts(width, 1000);
    const safety = ui!.stores.safety;
    const ready = safety.getState();
    flushSync(() => safety.getState().begin("return"));
    await userEvent.click(mark);
    await expect.poll(() => rows().length).toBe(20);
    expect(rowButton("isle-1.example")).toBeNull();
    expect(rowNamed("isle-1.example")?.hasAttribute("data-highlighted")).toBe(true);
    expect(readHosts).toHaveLength(0);
    flushSync(() => safety.setState(ready));
    await expect
      .poll(focusedRow, { message: "FOCUS_WHEN_THE_BUTTON_MOUNTS" })
      .toBe("isle-1.example");
    const rect = document.activeElement!.getBoundingClientRect();
    const bounds = panel()!.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(Math.max(0, bounds.top) - 1);
    expect(rect.bottom).toBeLessThanOrEqual(Math.min(innerHeight, bounds.bottom) + 1);
    expect(rows()).toHaveLength(20);
    expect(readHosts).toHaveLength(20);
  });

for (const width of [390, 1280])
  test(`${width}: delayed rule status keeps the marked row focused unless focus moved`, async () => {
    const mark = await markedHosts(width, 25);
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    hostStatusReply = async (host) => {
      if (host !== "isle-1.example") return Response.json(null);
      await delayed;
      return Response.json({ error: "Unavailable" }, { status: 503 });
    };
    await userEvent.click(mark);
    await expect.poll(focusedRow).toBe("isle-1.example");
    expect(readHosts).toHaveLength(20);
    const row = () => rowNamed("isle-1.example")!;
    release();
    await expect.poll(() => row().dataset.policyRow).toBe("unconfirmed");
    expect(
      document.activeElement === row().querySelector("button"),
      "FOLLOW_THE_REPLACED_CONTROL",
    ).toBe(true);
    const rect = document.activeElement!.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(panel()!.getBoundingClientRect().top - 1);
    expect(rect.bottom).toBeLessThanOrEqual(panel()!.getBoundingClientRect().bottom + 1);
    expect(panel()!.querySelector("[data-rule-progress]")?.textContent).toContain(
      "Rule count incomplete",
    );
    // Focus is now on Check. Move it before that control is replaced again.
    const recheck = new Promise<void>((resolve) => {
      release = resolve;
    });
    hostStatusReply = async () => {
      await recheck;
      return Response.json(null);
    };
    await userEvent.click(row().querySelector("button")!);
    const other = rowButton("isle-0.example")!;
    other.focus();
    release();
    await expect.poll(() => rowButton("isle-1.example")).not.toBeNull();
    expect(document.activeElement === other, "LEAVE_INTENTIONAL_FOCUS_ALONE").toBe(true);
    expect(readHosts).toHaveLength(21);
  });

for (const width of [390, 1024])
  test(`${width}: a late step opens scrolled to its input, including a repeated desktop press`, async () => {
    await scene(width, "light");
    const state = ui!.stores.safety.getState();
    const sample = Object.values(state.records).find((r) => r.kind === "occurrence");
    if (sample?.kind !== "occurrence") throw new Error("Missing occurrence");
    const records: Record<string, SafetyRecord> = {};
    readHosts = [];
    for (let i = 0; i < 1000; i++) {
      const id = `sail_${i}`;
      records[id] = {
        ...sample,
        id,
        occurrenceId: id,
        observedAt: message.timestamp + i,
        sequence: String(i + 1),
        source: "web_fetch",
        detector: "proxy_input",
        entry: i === 0 ? { kind: "tool", toolUseId: "tool_a" } : undefined,
        provenance: {
          kind: "web_origin",
          origin: {
            scheme: "https",
            host: i < 150 ? "ithaca.example" : `sail-${i}.example`,
            port: 443,
          },
          verifiedBy: "host_transport",
        },
        turnId: i < 150 ? "voyage" : `turn_${i}`,
      };
    }
    flushSync(() =>
      ui!.stores.safety.setState({
        records,
        projection: { ...state.projection!, unresolvedCount: 1000 },
      }),
    );
    const mark = marks().find((b) => b.parentElement?.dataset.occurrences === "sail_0")!;
    await userEvent.click(mark);
    const focused = () => {
      const row = detail()?.querySelector<HTMLElement>("[data-occurrence][data-highlighted]");
      if (!row || row !== document.activeElement) return false;
      const rect = row.getBoundingClientRect();
      const bounds = panel()!.getBoundingClientRect();
      return (
        rect.top >= Math.max(0, bounds.top) - 1 &&
        rect.bottom <= Math.min(innerHeight, bounds.bottom) + 1
      );
    };
    await expect.poll(focused, { message: "SCROLLED_TO_LATE_MARK" }).toBe(true);
    expect(readHosts).toHaveLength(20);
    expect(readHosts).toContain("ithaca.example");
    readHosts.length = 0;
    window.dispatchEvent(new Event("focus"));
    expect(readHosts).toHaveLength(20);
    if (width >= 480) {
      mark.focus();
      await userEvent.keyboard("{Enter}");
      await expect.poll(focused, { message: "REPEATED_MARK_REFOCUSES" }).toBe(true);
    }
    expect(detail()!.querySelectorAll("[data-occurrence]").length).toBeLessThanOrEqual(100);
    await back();
    expect(rows().length).toBeLessThanOrEqual(20);
    expect(focusedRow()).toBe("ithaca.example");
    if (width >= 480) {
      // The same mark now spans two late groups. Repeating it from another
      // detail must supersede that detail's usual Back focus.
      const other = records.sail_150!;
      if (other.kind !== "occurrence") throw new Error("Missing second target");
      flushSync(() =>
        ui!.stores.safety.setState({
          records: {
            ...records,
            sail_150: { ...other, turnId: "voyage", entry: { kind: "tool", toolUseId: "tool_a" } },
          },
        }),
      );
      const multi = marks().find((b) =>
        b.parentElement?.dataset.occurrences?.split(" ").includes("sail_0"),
      )!;
      multi.focus();
      await userEvent.keyboard("{Enter}");
      await expect.poll(focusedRow).toBe("sail-150.example");
      await openRow("sail-999.example");
      multi.focus();
      await userEvent.keyboard("{Enter}");
      await expect
        .poll(focusedRow, { message: "MULTI_MARK_SUPERSEDES_BACK" })
        .toBe("sail-150.example");
      expect(rows().length).toBeLessThanOrEqual(20);
    }
  });

for (const width of [390, 1280])
  for (const move of [false, true])
    test(`${width}: cached Security rows revalidate after Trust navigation${move ? " and a focus change" : ""}`, async () => {
      withSettings = true;
      passkeyCount = 1;
      await scene(width, "light");
      await page.viewport(width, 800);
      const heading = () => document.querySelector<HTMLElement>("[data-trust-settings] h3");
      const firstKey = () =>
        document.querySelector<HTMLButtonElement>('[aria-label="Rename Ship key 1"]');
      flushSync(() => ui!.stores.ui.getState().openSettings("security"));
      await expect.poll(firstKey).not.toBeNull();
      expect(document.activeElement).not.toBe(heading());
      flushSync(() => ui!.stores.ui.getState().setSettingsPanelOpen(false));
      await expect.poll(heading).toBeNull();

      // Reopen against the one cached row. Delay the real list response
      // until after the drawer and its destination have taken focus.
      let release!: () => void;
      passkeyRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      passkeyCount = 30;
      await openPanel();
      await openRow("Web fetch");
      await userEvent.click(action("Trusted sources")!);
      await expect.poll(() => document.activeElement === heading()).toBe(true);
      expect(firstKey(), "THE_CACHED_ROW_IS_MOUNTED").not.toBeNull();
      expect(document.body.textContent).not.toContain("Ship key 30");
      if (move) firstKey()!.focus();
      release();
      await expect.poll(() => document.body.textContent?.includes("Ship key 30")).toBe(true);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const intended = move ? firstKey() : heading();
      expect(document.activeElement === intended, "TRUST_DOES_NOT_RETARGET_FOCUS").toBe(true);
      const rect = intended!.getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom, "FOCUSED_DESTINATION_AFTER_REVALIDATION").toBeLessThanOrEqual(
        innerHeight,
      );
      expect(ui!.stores.ui.getState().settingsTarget).toBeNull();
    });

for (const width of [390, 1280])
  test(`${width}: Trusted sources lands below the passkeys only from chat policy`, async () => {
    withSettings = true;
    await scene(width, "light");
    await openPanel();
    await openRow("Web fetch");
    await userEvent.click(action("Trusted sources")!);
    const heading = () => document.querySelector<HTMLElement>("[data-trust-settings] h3");
    await expect.poll(() => document.body.textContent?.includes("Ship key 30")).toBe(true);
    await expect
      .poll(() => document.activeElement === heading(), { message: "FOCUS_ON_TRUST" })
      .toBe(true);
    const box = heading()!.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(innerHeight);
    expect(heading()!.checkVisibility()).toBe(true);
    flushSync(() => ui!.stores.ui.getState().setSettingsPanelOpen(false));
    await expect.poll(heading).toBeNull();
    flushSync(() => ui!.stores.ui.getState().openSettings("security"));
    await expect.poll(heading).not.toBeNull();
    expect(document.activeElement).not.toBe(heading());
    expect(heading()!.getBoundingClientRect().top).toBeGreaterThan(innerHeight);
  });

for (const width of [390, 1280]) {
  test(
    `${width}: a lost host reply after a live verdict keeps Refresh on a regrouped input`,
    { timeout: watchdogMs(20000) },
    async () => {
      await scene(width, "light");
      await patch({ action: "add_verified" });
      const safety = ui!.stores.safety;
      await expect.poll(() => safety.getState().projection?.unresolvedCount).toBe(4);
      await openPanel();
      const host = "ithaca.invalid";
      await openRow(host);
      const input = Object.values(safety.getState().records).find(
        (r) => r.kind === "occurrence" && labelFor(r.id) === host,
      );
      if (input?.kind !== "occurrence") throw new Error("Missing verified input");
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let receipt: unknown;
      commitBarrier = async (result) => {
        receipt = result.body;
        await held;
        throw new TypeError("Network connection lost");
      };
      await userEvent.click(action("Accept")!);
      await expect
        .poll(() => rowNamed(host)?.dataset.policyRow, { timeout: watchdogMs(5000) })
        .toBe("cleared");
      await expect
        .poll(() => receipt, { timeout: watchdogMs(5000) })
        .toMatchObject({
          receipt: { stage: "verdict_committed", occurrenceIds: [input.id] },
        });
      release();
      await expect.poll(() => rowNamed(host)?.textContent).toContain("result unknown");
      flushSync(() =>
        safety.setState({
          records: {
            ...safety.getState().records,
            [input.id]: { ...input, detailPruned: true, provenance: null },
          },
        }),
      );
      const source = labelFor(input.id);
      expect(source).not.toBe(host);
      expect(rowNamed(source)?.textContent).toContain("result unknown");
      const opened = await openRow(source);
      expect(
        opened.querySelector("[data-occurrence=unknown]")?.textContent ?? "",
        "REGROUPED_OUTCOME_IN_DETAIL",
      ).toContain("result unknown");
      expect(enabled(action("Refresh"))).toBe(true);
      const tick = safety.getState().refreshTick;
      await userEvent.click(action("Refresh")!);
      await expect.poll(() => safety.getState().refreshTick).toBe(tick + 1);
      expect((await patch()).decisions).toHaveLength(1);
    },
  );
}

for (const width of [390, 1280]) {
  test(
    `${width}: a proved partial host save keeps Refresh after the live verdict`,
    { timeout: watchdogMs(20000) },
    async () => {
      await scene(width, "light");
      await patch({ action: "add_verified" });
      const safety = ui!.stores.safety;
      await expect.poll(() => safety.getState().projection?.unresolvedCount).toBe(4);
      await openPanel();
      const host = "ithaca.invalid";
      await openRow(host);
      await userEvent.click(action("Always allow…")!);
      const save = () =>
        [...(panel()?.querySelectorAll<HTMLElement>("[data-policy-rule] [role=button]") ?? [])].at(
          -1,
        );
      await expect.poll(() => save()?.textContent, { timeout: watchdogMs(5000) }).toBe("Save rule");
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      // The real live verdict can trigger a read before the commit reply.
      // Model the partial operation consistently from the first such read.
      let partial: unknown;
      readHosts = [];
      hostStatusReply = async (name) => Response.json(name === host ? (partial ?? null) : null);
      commitBarrier = async (result) => {
        partial = { ...(result.body as Record<string, unknown>), stage: "partial", verdict: null };
        result.body = partial;
        await held;
      };
      try {
        await userEvent.click(save()!);
        await expect
          .poll(() => safety.getState().projection?.unresolvedCount, { timeout: watchdogMs(5000) })
          .toBe(3);
        await expect
          .poll(() => partial, { timeout: watchdogMs(5000) })
          .toMatchObject({ host, rule: { publication: "proved", currentRule: "present" } });
        readHosts.length = 0;
        window.dispatchEvent(new Event("focus"));
        await expect.poll(() => readHosts?.includes(host)).toBe(true);
        expect(save()?.textContent).toBe("Saving rule…");
      } finally {
        release();
      }
      await expect
        .poll(() => panel()?.querySelector("[data-policy-rule-unconfirmed]")?.textContent ?? "", {
          message: "PROVED_RULE_AND_INCOMPLETE_DECISION",
          timeout: watchdogMs(5000),
        })
        .toContain("The rule was saved");
      await userEvent.click(panel()!.querySelector<HTMLElement>("[data-policy-back]")!);
      await expect.poll(() => enabled(action("Refresh"))).toBe(true);
      await back();
      expect(rowNamed(host)?.textContent).toContain("result incomplete");
      await openRow(host);
      await userEvent.click(action("Refresh")!);
      await expect.poll(() => safety.getState().status).toBe("ready");
      await back();
      await expect.poll(() => rowNamed(host)?.textContent ?? "").toContain("Undo");
      expect((await patch()).commits).toBe(1);
    },
  );
}

for (const width of [390, 1280])
  test(`${width}: a retained mark follows a pruned input out of a large host`, async () => {
    const mark = await markedHosts(width, 150, true);
    const safety = ui!.stores.safety;
    const retained = safety.getState();
    const { records } = retained;
    flushSync(() => safety.getState().begin("return"));
    await userEvent.click(mark);
    const selected = () =>
      detail()?.querySelector<HTMLElement>("[data-occurrence][data-highlighted]");
    await expect.poll(() => selected() === document.activeElement).toBe(true);
    expect(detail()!.querySelectorAll("[data-occurrence]")).toHaveLength(100);
    const input = records.isle_0;
    if (input?.kind !== "occurrence") throw new Error("Missing selected input");
    flushSync(() =>
      safety.setState({
        ...retained,
        records: { ...records, isle_0: { ...input, detailPruned: true, provenance: null } },
      }),
    );
    await expect
      .poll(() => selected() === document.activeElement, { message: "PRUNED_MARK_FOCUS" })
      .toBe(true);
    const rect = selected()!.getBoundingClientRect();
    const bounds = panel()!.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(Math.max(0, bounds.top) - 1);
    expect(rect.bottom).toBeLessThanOrEqual(Math.min(innerHeight, bounds.bottom) + 1);
    expect(detail()!.querySelectorAll("[data-occurrence]")).toHaveLength(1);
    expect(readHosts).toEqual(["ithaca.example"]);
    await back();
    expect(
      document.activeElement ===
        panel()!.querySelector("[data-policy-row][data-highlighted] button"),
    ).toBe(true);
  });

for (const width of [390, 1280])
  test(`${width}: a mark on a cleared input keeps the whole 100-input review acceptable`, async () => {
    const mark = await markedHosts(width, 101, true);
    const safety = ui!.stores.safety;
    const { records, projection } = safety.getState();
    const input = records.isle_0;
    if (input?.kind !== "occurrence" || !projection?.session)
      throw new Error("Missing marked input");
    const cleared: SafetyRecord = {
      kind: "safe_decision",
      id: "verdict_isle_0",
      sequence: "102",
      observedAt: input.observedAt,
      turnId: input.turnId,
      bindingId: input.bindingId,
      occurrenceId: input.id,
      detailPruned: false,
      session: projection.session,
      requestId: "req_isle",
      principalId: "odysseus",
      verdict: "safe",
      channel: "owner_history",
    };
    flushSync(() =>
      safety.setState({
        records: Object.fromEntries(
          [...Object.values(records), cleared].map((r) => [
            r.id,
            r.kind === "occurrence" ? { ...r, exposure: "finalized" as const } : r,
          ]),
        ),
        projection: { ...projection, unresolvedCount: 100 },
      }),
    );
    await userEvent.click(mark);
    const selected = () =>
      detail()?.querySelector<HTMLElement>("[data-occurrence][data-highlighted]");
    await expect.poll(() => selected() === document.activeElement).toBe(true);
    expect(selected()!.dataset.occurrence).toBe("accepted");
    expect(
      detail()!.querySelectorAll('[data-occurrence="review"]').length,
      "ALL_NAMED_REVIEWS_DRAWN",
    ).toBe(100);
    expect(detail()!.querySelectorAll("[data-occurrence]")).toHaveLength(101);
    expect(enabled(action("Accept 100"))).toBe(true);
    const rect = selected()!.getBoundingClientRect();
    const bounds = panel()!.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(Math.max(0, bounds.top) - 1);
    expect(rect.bottom).toBeLessThanOrEqual(Math.min(innerHeight, bounds.bottom) + 1);
  });

for (const width of [390, 1280])
  test(
    `${width}: focus recovers the receipt after a lost Save rule reply`,
    { timeout: watchdogMs(20000) },
    async () => {
      await scene(width, "light");
      await patch({ action: "add_verified" });
      const safety = ui!.stores.safety;
      await expect.poll(() => safety.getState().projection?.unresolvedCount).toBe(4);
      await openPanel();
      const host = "ithaca.invalid";
      await openRow(host);
      await userEvent.click(action("Always allow…")!);
      const screen = () => panel()?.querySelector("[data-policy-rule]");
      const save = () =>
        [...(screen()?.querySelectorAll<HTMLElement>("[role=button]") ?? [])].at(-1);
      await expect.poll(() => save()?.textContent, { timeout: watchdogMs(5000) }).toBe("Save rule");
      // The receipt becomes readable on focus, never on a read triggered
      // by the earlier live verdict.
      readHosts = [];
      let receipt: unknown;
      commitBarrier = async (result) => {
        receipt = result.body;
        throw new TypeError("Network connection lost");
      };
      await userEvent.click(save()!);
      await expect
        .poll(() => safety.getState().projection?.unresolvedCount, { timeout: watchdogMs(5000) })
        .toBe(3);
      await expect
        .poll(() => !!panel()?.querySelector("[data-policy-rule-unconfirmed]"))
        .toBe(true);
      expect(receipt).toMatchObject({ stage: "verdict_committed", host });
      readHosts = undefined;
      window.dispatchEvent(new Event("focus"));
      await expect
        .poll(() => rowNamed(host)?.textContent ?? "", { timeout: watchdogMs(5000) })
        .toContain("Undo");
      await expect.poll(() => !screen(), { message: "SHOW_THE_CONFIRMED_RECEIPT" }).toBe(true);
      const undo = rowNamed(host)!.querySelector("button")!;
      expect(document.activeElement === undo).toBe(true);
      expect(undo.checkVisibility()).toBe(true);
      expect((await patch()).commits).toBe(1);
    },
  );

async function boundaryReview(width: number, marked: "single" | "page" | null) {
  await scene(width, "light");
  await patch({ action: "add_verified" });
  const safety = ui!.stores.safety;
  await expect.poll(() => safety.getState().projection?.unresolvedCount).toBe(4);
  const host = "ithaca.invalid";
  const input = Object.values(safety.getState().records).find(
    (r) => r.kind === "occurrence" && labelFor(r.id) === host,
  );
  if (input?.kind !== "occurrence") throw new Error("Missing verified input");
  // Surround the real review with 24 other hosts, placing it last on page one.
  const mark = { turnId: "voyage", entry: { kind: "tool", toolUseId: "tool_a" } } as const;
  const records: Record<string, SafetyRecord> = {
    [input.id]: marked ? { ...input, ...mark } : input,
  };
  for (let i = 0; i < 25; i++) {
    if (i === 5) continue;
    const id = `isle_${i}`;
    records[id] = {
      ...input,
      ...(marked === "page" && i > 5 ? mark : { entry: undefined }),
      id,
      occurrenceId: id,
      observedAt: input.observedAt + i - 5,
      provenance: {
        kind: "web_origin",
        origin: { scheme: "https", host: `isle-${i}.example`, port: 443 },
        verifiedBy: "host_transport",
      },
    };
  }
  flushSync(() =>
    safety.setState({
      records,
      projection: { ...safety.getState().projection!, unresolvedCount: 25 },
    }),
  );
  readHosts = [];
  return { safety, host, input, records, mark };
}

for (const width of [390, 1280])
  for (const marked of [false, true])
    test(
      `${width}: a lost reply on row 20 leaves both the warning and next row visible with ${marked ? 20 : 0} highlighted groups`,
      { timeout: watchdogMs(20000) },
      async () => {
        const { host } = await boundaryReview(width, marked ? "page" : null);
        if (marked) {
          const step = marks().find((button) => reviewCount(button) === 20);
          expect(!!step).toBe(true);
          await openPanel(step);
          expect(rows().filter((r) => r.hasAttribute("data-highlighted"))).toHaveLength(20);
        } else await openPanel();
        expect(rows().map(labelOf).at(-1)).toBe(host);
        await openRow(host);
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        commitBarrier = async () => {
          await held;
          throw new TypeError("Network connection lost");
        };
        await userEvent.click(action("Accept")!);
        try {
          await expect.poll(focusedRow, { timeout: watchdogMs(5000) }).toBe("isle-4.example");
        } finally {
          release();
        }
        await expect
          .poll(() => rowNamed(host)?.textContent ?? "", { message: "LAST_ROW_KEEPS_WARNING" })
          .toContain("result unknown");
        expect(rows()).toHaveLength(20);
        expect(focusedRow()).toBe("isle-4.example");
        const next = document.activeElement!.getBoundingClientRect();
        const bounds = panel()!.getBoundingClientRect();
        expect(next.top).toBeGreaterThanOrEqual(Math.max(0, bounds.top) - 1);
        expect(next.bottom).toBeLessThanOrEqual(Math.min(innerHeight, bounds.bottom) + 1);
        await openRow(host);
        expect(enabled(action("Refresh"))).toBe(true);
        expect((await patch()).decisions).toHaveLength(1);
      },
    );

for (const width of [390, 1280])
  for (const move of [false, true])
    test(`${width}: a retained Trust draft respects ${move ? "a later focus change" : "the requested heading"}`, async (ctx) => {
      // A test timeout can abandon the body at any await, including the
      // deliberate pause in the second read. Keep cleanup outside that body.
      const gate = Promise.withResolvers<void>();
      let last = "start",
        pending = "viewport",
        reads = 0,
        heldAtCleanup = 0;
      const step = async <T,>(name: string, run: () => PromiseLike<T>) => {
        ctx.signal.throwIfAborted();
        pending = name;
        const value = await run();
        ctx.signal.throwIfAborted();
        last = name;
        pending = "assertions";
        return value;
      };
      ctx.onTestFinished(async () => {
        heldAtCleanup = reads;
        gate.resolve();
        await gate.promise;
        expect(reads, "held policy reads remaining").toBe(0);
        expect(host, "retained draft view disposed").toBeUndefined();
      });
      ctx.onTestFailed(() => {
        throw new Error(
          `RETAINED_TRUST_DRAFT ${JSON.stringify({ width, move, last, pending, heldAtCleanup, reads, mounted: !!host, server: !!fixture })}`,
        );
      });
      withSettings = true;
      trustRead = () => Promise.resolve();
      await step("viewport", () => page.viewport(width, 900));
      document.documentElement.dataset.theme = "light";
      fixture = await step("start server", () =>
        startFixture(
          ctx,
          () => commands.safetyServer({ op: "start" }) as Promise<{ id: string; url: string }>,
          (id) => commands.safetyServer({ op: "stop", id }),
        ),
      );
      await step("mount and await safety", () => view());
      const heading = () => document.querySelector<HTMLElement>("[data-trust-settings] h3");
      const field = () => document.querySelector<HTMLInputElement>('[data-trust-focus="label"]');
      flushSync(() => ui!.stores.ui.getState().openSettings("security"));
      await step("open draft", () => page.getByRole("button", { name: "Add origin" }).click());
      await step("fill draft", () => userEvent.fill(field()!, "Harbor"));
      expect(document.activeElement === field()).toBe(true);
      flushSync(() => ui!.stores.ui.getState().setSettingsPanelOpen(false));
      await step("close settings", () => expect.poll(heading).toBeNull());

      trustRead = async () => {
        reads++;
        await gate.promise;
        reads--;
      };
      await step("open panel", () => openPanel());
      await step("open row", () => openRow("Web fetch"));
      await step("open trusted sources", () => userEvent.click(action("Trusted sources")!));
      await step("focus heading", () =>
        expect.poll(() => document.activeElement === heading()).toBe(true),
      );
      await step("wait for held read", () => expect.poll(() => reads).toBeGreaterThan(0));
      const intended = move
        ? document.querySelector<HTMLElement>('[aria-label="Rename Ship key 1"]')!
        : heading()!;
      if (move) intended.focus();
      expect(field()?.value).toBe("Harbor");
      expect(document.body.textContent).toContain("No trust policy loaded");
      gate.resolve();
      await step("load held policy", () =>
        expect.poll(() => document.body.textContent?.includes("Trust revision 1")).toBe(true),
      );
      expect(document.activeElement === intended, "DRAFT_READ_KEEPS_THE_DESTINATION").toBe(true);
      expect(field()?.value).toBe("Harbor");
      const bounds = intended.getBoundingClientRect();
      expect(bounds.top).toBeGreaterThanOrEqual(0);
      expect(bounds.bottom).toBeLessThanOrEqual(innerHeight);
      expect(ui!.stores.ui.getState().settingsTarget).toBeNull();
      last = "focus and viewport assertions";
      pending = "teardown";
    });

for (const width of [390, 1280])
  for (const stage of ["lost", "partial"] as const)
    test(
      `${width}: Back twice before the live verdict keeps a ${stage} rule reply reachable`,
      { timeout: watchdogMs(20000) },
      async () => {
        await scene(width, "light");
        await patch({ action: "add_verified" });
        const safety = ui!.stores.safety;
        await expect.poll(() => safety.getState().projection?.unresolvedCount).toBe(4);
        await openPanel();
        const filter = () => panel()!.querySelector<HTMLElement>('[data-filter="review"]')!;
        await userEvent.click(filter());
        const host = "ithaca.invalid";
        await openRow(host);
        await userEvent.click(action("Always allow…")!);
        const save = () =>
          [
            ...(panel()?.querySelectorAll<HTMLElement>("[data-policy-rule] [role=button]") ?? []),
          ].at(-1);
        await expect
          .poll(() => save()?.textContent, { timeout: watchdogMs(5000) })
          .toBe("Save rule");
        let send!: () => void, respond!: () => void;
        const request = new Promise<void>((resolve) => {
          send = resolve;
        });
        const reply = new Promise<void>((resolve) => {
          respond = resolve;
        });
        let submitted = false;
        beforeCommit = () => {
          submitted = true;
          return request;
        };
        let receipt: unknown;
        commitBarrier = async (result) => {
          receipt = result.body;
          await reply;
          if (stage === "lost") throw new TypeError("Network connection lost");
          result.body = { ...(result.body as Record<string, unknown>), stage, verdict: null };
        };
        try {
          await userEvent.click(save()!);
          await expect.poll(() => submitted).toBe(true);
          await userEvent.click(panel()!.querySelector<HTMLElement>("[data-policy-back]")!);
          await expect.poll(detailLabel).toBe(host);
          expect(enabled(action("Accept")), "NO_COMPETING_ACCEPT_AFTER_BACK").toBe(false);
          expect(enabled(action("Always allow…"))).toBe(false);
          expect(action("Saving rule…")?.getAttribute("aria-disabled")).toBe("true");
          expect(detail()?.querySelectorAll('[data-occurrence="accepting"]')).toHaveLength(1);
          await back();
          expect(filter().getAttribute("aria-pressed")).toBe("true");
          expect(rowNamed(host)?.dataset.policyRow).toBe("review");
          readHosts = [];
          send();
          await expect
            .poll(() => safety.getState().projection?.unresolvedCount, {
              timeout: watchdogMs(5000),
            })
            .toBe(3);
          await expect.poll(() => receipt).toMatchObject({ stage: "verdict_committed", host });
        } finally {
          send();
          respond();
        }
        await expect
          .poll(() => rowNamed(host)?.textContent ?? "", { message: "RECOVERY_AFTER_BACK" })
          .toContain(stage === "lost" ? "result unknown" : "result incomplete");
        expect(filter().getAttribute("aria-pressed")).toBe("false");
        await openRow(host);
        expect(enabled(action("Refresh"))).toBe(true);
        const tick = safety.getState().refreshTick;
        await userEvent.click(action("Refresh")!);
        await expect.poll(() => safety.getState().refreshTick).toBe(tick + 1);
        expect((await patch()).commits).toBe(1);
      },
    );

for (const width of [390, 1280]) {
  for (const trigger of ["reopen", "focus"] as const)
    test(
      `${width}: ${trigger} resolving a lost save reads only one page`,
      { timeout: watchdogMs(20000) },
      async () => {
        const { host } = await boundaryReview(width, null);
        await openPanel();
        await openRow(host);
        await userEvent.click(action("Always allow…")!);
        const save = () =>
          [
            ...(panel()?.querySelectorAll<HTMLElement>("[data-policy-rule] [role=button]") ?? []),
          ].at(-1);
        await expect.poll(() => save()?.textContent).toBe("Save rule");
        let receipt: unknown;
        commitBarrier = async (result) => {
          receipt = result.body;
          throw new TypeError("Network connection lost");
        };
        await userEvent.click(save()!);
        await expect
          .poll(() => !!panel()?.querySelector("[data-policy-rule-unconfirmed]"))
          .toBe(true);
        await userEvent.click(panel()!.querySelector<HTMLElement>("[data-policy-back]")!);
        await back();
        await openRow("isle-24.example");
        await back();
        await expect.poll(() => rowNamed(host)?.textContent).toContain("result unknown");
        expect(receipt).toMatchObject({ stage: "verdict_committed", host });
        const drawn = rows().map(labelOf);
        expect(drawn).toHaveLength(20);
        if (trigger === "reopen") await closePanel();
        readHosts = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        hostStatusReply = async (name) => {
          if (name !== host) return Response.json(null);
          await held;
          return Response.json(receipt);
        };
        try {
          if (trigger === "focus") window.dispatchEvent(new Event("focus"));
          else await openPanel();
          await expect.poll(() => readHosts?.includes(host)).toBe(true);
          expect(rowNamed(host)?.textContent).toContain("result unknown");
        } finally {
          release();
        }
        await expect.poll(() => rows().length === 20 && !rowNamed(host)).toBe(true);
        expect((await patch()).commits).toBe(1);
        expect(readHosts.slice().sort(), "ONLY_ORIGINAL_PAGE_READ").toEqual(drawn.sort());
      },
    );

  test(
    `${width}: pruning a marked input during Accept reveals the next row`,
    { timeout: watchdogMs(20000) },
    async () => {
      const { host, safety, records, input, mark } = await boundaryReview(width, "single");
      await openPanel(marks().find((button) => reviewCount(button) === 1)!);
      await expect.poll(detailLabel).toBe(host);
      let send!: () => void, respond!: () => void;
      const request = new Promise<void>((resolve) => {
        send = resolve;
      });
      const reply = new Promise<void>((resolve) => {
        respond = resolve;
      });
      let submitted = false;
      beforeCommit = () => {
        submitted = true;
        return request;
      };
      commitBarrier = async () => {
        await reply;
        throw new TypeError("Network connection lost");
      };
      try {
        await userEvent.click(action("Accept")!);
        await expect.poll(() => submitted).toBe(true);
        flushSync(() =>
          safety.setState({
            records: {
              ...records,
              [input.id]: { ...input, ...mark, detailPruned: true, provenance: null },
            },
          }),
        );
        expect(detailLabel()).toBe(labelFor(input.id));
        expect(detailLabel()).not.toBe(host);
        send();
        await expect.poll(() => safety.getState().projection?.unresolvedCount).toBe(3);
        await expect
          .poll(focusedRow, { message: "REVEAL_NEXT_AFTER_PRUNING" })
          .toBe("isle-4.example");
        expect(detail()).toBeNull();
        const bounds = document.activeElement!.getBoundingClientRect();
        expect(bounds.top).toBeGreaterThanOrEqual(panel()!.getBoundingClientRect().top - 1);
        expect(bounds.bottom).toBeLessThanOrEqual(panel()!.getBoundingClientRect().bottom + 1);
      } finally {
        send();
        respond();
      }
      await expect
        .poll(() => rowNamed(labelFor(input.id))?.textContent)
        .toContain("result unknown");
      expect(focusedRow()).toBe("isle-4.example");
      expect((await patch()).decisions).toHaveLength(1);
    },
  );
}

for (const width of [390, 1280]) {
  test(`${width}: a mark cannot cross generations while the policy chunk loads`, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    policySheet = eagerLazyChunk(async () => {
      await held;
      return { default: ChatPolicySheet };
    });
    const mark = await markedHosts(width, 25, true);
    await userEvent.click(mark);
    expect(discIn().getAttribute("aria-expanded")).toBe("true");
    expect(panel()).toBeNull();
    const safety = ui!.stores.safety;
    const state = safety.getState();
    const input = state.records.isle_0;
    if (input?.kind !== "occurrence") throw new Error("Missing marked input");
    const projection = state.projection;
    if (!projection?.session) throw new Error("Missing marked history");
    const identity = { ...projection.session, historyGeneration: "2" };
    expect(identity.historyGeneration).not.toBe(projection.session.historyGeneration);
    flushSync(() =>
      safety.setState({
        identity,
        projection: { ...projection, session: identity, unresolvedCount: 1 },
        records: {
          isle_0: {
            ...input,
            provenance: {
              kind: "web_origin",
              origin: { scheme: "https", host: "harbor.example", port: 443 },
              verifiedBy: "host_transport",
            },
          },
        },
      }),
    );
    release();
    await expect.poll(() => !!panel()).toBe(true);
    expect(!detail(), "NO_STALE_LAZY_MARK").toBe(true);
    expect(rows().map(labelOf)).toEqual(["harbor.example"]);
    expect(panel()!.querySelector("[data-highlighted]")).toBeNull();
    await closePanel();
    await userEvent.click(marks().find((button) => reviewCount(button) === 1)!);
    await expect.poll(detailLabel).toBe("harbor.example");
    await expect
      .poll(
        () =>
          document.activeElement === detail()?.querySelector("[data-occurrence][data-highlighted]"),
      )
      .toBe(true);
  });
}

/** Holds the live evidence updates; complete reads still arrive. */
function holdUpdates() {
  const ws = socket!,
    deliver = ws.onmessage!,
    held: MessageEvent[] = [];
  ws.onmessage = (event) => {
    if (JSON.parse(String(event.data)).type === "safety_update") held.push(event);
    else deliver.call(ws, event);
  };
  return {
    held,
    release() {
      ws.onmessage = deliver;
      for (const event of held.splice(0)) deliver.call(ws, event);
    },
  };
}
const saveButton = () =>
  [...(panel()?.querySelectorAll<HTMLElement>("[data-policy-rule] [role=button]") ?? [])].at(-1);

for (const width of [390, 1280]) {
  test(
    `${width}: Back once during a save holds Accept until Check reads the decision`,
    { timeout: watchdogMs(20000) },
    async () => {
      await scene(width, "light");
      await patch({ action: "add_verified" });
      const safety = ui!.stores.safety;
      const count = () => safety.getState().projection?.unresolvedCount;
      await expect.poll(count).toBe(4);
      const host = "ithaca.invalid";
      await openPanel();
      await openRow(host);
      await userEvent.click(action("Always allow…")!);
      await expect
        .poll(() => saveButton()?.textContent, { timeout: watchdogMs(5000) })
        .toBe("Save rule");
      const live = holdUpdates();
      let respond!: () => void, receipt: unknown;
      const reply = new Promise<void>((resolve) => {
        respond = resolve;
      });
      commitBarrier = async (result) => {
        receipt = result.body;
        await reply;
        throw new TypeError("Network connection lost");
      };
      try {
        await userEvent.click(saveButton()!);
        await expect.poll(() => receipt).toMatchObject({ stage: "verdict_committed", host });
        await userEvent.click(panel()!.querySelector<HTMLElement>("[data-policy-back]")!);
        await expect.poll(detailLabel).toBe(host);
        await expect
          .poll(() => live.held.length, { message: "HOLD_THE_LIVE_VERDICT" })
          .toBeGreaterThan(0);
        respond();
        await expect
          .poll(() => enabled(action("Refresh")), { message: "RECOVERY_IN_THE_OPEN_DETAIL" })
          .toBe(true);
        expect(count(), "THE_LIVE_VERDICT_IS_STILL_HELD").toBe(4);
        expect(enabled(action("Accept")), "NO_COMPETING_ACCEPT_AFTER_LOSS").toBe(false);
        expect(enabled(action("Always allow…"))).toBe(false);
        const button = action("Refresh")!.getBoundingClientRect();
        expect(button.top).toBeGreaterThanOrEqual(0);
        expect(button.bottom).toBeLessThanOrEqual(innerHeight);
        await back();
        const check = () => rowNamed(host)?.querySelector("button") ?? null;
        await expect.poll(() => check()?.textContent).toBe("Check");
        await userEvent.click(check()!);
        // Only the read that the confirmation asks for can bring the verdict.
        await expect
          .poll(count, { message: "FRESH_EVIDENCE_AFTER_CONFIRMATION", timeout: watchdogMs(5000) })
          .toBe(3);
        await expect.poll(() => rowNamed(host)?.textContent ?? "").toContain("Undo");
      } finally {
        respond();
        live.release();
      }
      await expect.poll(() => rowNamed(host)?.textContent ?? "").toContain("Undo");
      const server = await patch();
      expect([server.commits, server.decisions.length], "ONE_DECISION").toEqual([1, 1]);
    },
  );

  test(
    `${width}: a new save withdraws the earlier rule's Undo until its receipt arrives`,
    { timeout: watchdogMs(20000) },
    async () => {
      await scene(width, "light");
      await patch({ action: "add_verified" });
      const safety = ui!.stores.safety;
      await expect.poll(() => safety.getState().projection?.unresolvedCount).toBe(4);
      const host = "ithaca.invalid";
      let receipt: Record<string, unknown> | undefined;
      const rule = {
        version: 1,
        requestId: "req_earlier",
        operationId: "op_earlier",
        stage: "committed",
        publication: "proved",
        ruleId: "rule_earlier",
        publishedTrustRevision: "1",
        currentRule: "present",
        enforcement: "enforced",
        reason: null,
      };
      const earlier = {
        version: 1,
        requestId: "req_earlier",
        session: safety.getState().identity,
        host,
        occurrenceIds: [],
        stage: "rule_saved",
        rule,
        verdict: null,
        currentProjection: safety.getState().projection,
      };
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      readHosts = [];
      hostStatusReply = async (name) => {
        if (name !== host) return Response.json(null);
        if (!receipt) return Response.json(earlier);
        await held;
        return Response.json(receipt);
      };
      commitBarrier = async (result) => {
        receipt = result.body as Record<string, unknown>;
      };
      await openPanel();
      await expect.poll(() => rowNamed(host)?.textContent).toContain("trusted from now on");
      await openRow(host);
      await userEvent.click(action("Always allow…")!);
      await expect
        .poll(() => saveButton()?.textContent, { timeout: watchdogMs(5000) })
        .toBe("Save rule");
      await userEvent.click(saveButton()!);
      try {
        await expect
          .poll(() => rowNamed(host)?.dataset.policyRow, { timeout: watchdogMs(5000) })
          .toBe("cleared");
        await expect.poll(() => rowNamed(host)?.textContent).toMatch(/checking the rule|Undo/);
        expect(rowNamed(host)?.textContent, "NO_UNDO_OF_THE_EARLIER_RULE").not.toContain("Undo");
      } finally {
        release();
      }
      await expect.poll(() => rowNamed(host)?.textContent).toContain("Undo");
      expect((await patch()).commits).toBe(1);
    },
  );

  test(
    `${width}: one focus reads 100 drawn expired inputs once as receipts arrive`,
    { timeout: watchdogMs(30000) },
    async () => {
      const { safety, input } = await boundaryReview(width, null);
      const records: Record<string, SafetyRecord> = {};
      for (let i = 0; i < 126; i++) {
        const expired = i < 120,
          id = expired ? `old_${i}` : `isle_${i - 120}`;
        records[id] = {
          ...input,
          entry: undefined,
          id,
          occurrenceId: id,
          observedAt: input.observedAt + i,
          detailPruned: expired,
          provenance: expired
            ? null
            : {
                kind: "web_origin",
                origin: { scheme: "https", host: `isle-${i - 120}.example`, port: 443 },
                verifiedBy: "host_transport",
              },
        };
      }
      flushSync(() =>
        safety.setState({
          records,
          projection: { ...safety.getState().projection!, unresolvedCount: 126 },
        }),
      );
      const reads: string[] = [];
      statusBarrier = async (body, result) => {
        reads.push(String(body.occurrenceId));
        result.status = 200;
        result.body = null;
      };
      await openPanel();
      await openRow(labelFor("old_0"));
      const drawn = () => detail()!.querySelectorAll("[data-occurrence]").length;
      await expect.poll(() => reads.length, { timeout: watchdogMs(10000) }).toBe(100);
      expect(drawn()).toBe(100);
      const waiting: (() => void)[] = [];
      hostStatusReply = async (name) => {
        const i = Number(/isle-(\d)/.exec(name)?.[1]);
        await new Promise<void>((resolve) => waiting.push(resolve));
        return Response.json({
          version: 1,
          requestId: `req_${i}`,
          session: safety.getState().identity,
          host: name,
          occurrenceIds: [`old_${i}`],
          stage: "partial",
          rule: {
            version: 1,
            requestId: `req_${i}`,
            operationId: `op_${i}`,
            stage: "committed",
            publication: "proved",
            ruleId: `rule_${i}`,
            publishedTrustRevision: "1",
            currentRule: "present",
            enforcement: "enforced",
            reason: null,
          },
          verdict: null,
          currentProjection: safety.getState().projection,
        });
      };
      reads.length = 0;
      window.dispatchEvent(new Event("focus"));
      await expect.poll(() => waiting.length).toBe(6);
      for (const release of waiting) {
        release();
        await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      }
      await expect.poll(() => detail()?.textContent).toContain("The rule was saved");
      await expect
        .poll(() => reads.length, { timeout: watchdogMs(10000) })
        .toBeGreaterThanOrEqual(100);
      // Every read started by a receipt reaches the barrier behind this one.
      await patch();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(reads.length, "ONE_READ_PER_DRAWN_INPUT").toBe(100);
      expect(new Set(reads).size).toBe(100);
      expect(drawn()).toBe(100);
    },
  );
}

for (const width of [390, 1280]) {
  test(
    `${width}: filters keep the rule totals of 25 checked hosts`,
    { timeout: watchdogMs(20000) },
    async () => {
      await boundaryReview(width, null);
      const ruled = "isle-0.example";
      hostStatusReply = async (name) =>
        Response.json(
          name === ruled
            ? {
                version: 1,
                requestId: "req_rule",
                session: ui!.stores.safety.getState().identity,
                host: name,
                occurrenceIds: [],
                stage: "rule_saved",
                rule: {
                  version: 1,
                  requestId: "req_rule",
                  operationId: "op_rule",
                  stage: "committed",
                  publication: "proved",
                  ruleId: "rule_isle",
                  publishedTrustRevision: "1",
                  currentRule: "present",
                  enforcement: "enforced",
                  reason: null,
                },
                verdict: null,
                currentProjection: ui!.stores.safety.getState().projection,
              }
            : null,
        );
      await openPanel();
      const more = () => panel()!.querySelector<HTMLElement>("[data-check-rules]");
      const progress = () => panel()!.querySelector("[data-rule-progress]")?.textContent ?? "";
      const filter = (name: string) =>
        panel()!.querySelector<HTMLElement>(`[data-filter="${name}"]`)!;
      await expect.poll(() => more()?.textContent).toContain("5 more hosts");
      await userEvent.click(more()!);
      await expect.poll(progress).toBe("");
      expect(new Set(readHosts).size).toBe(25);
      for (const name of ["rules", "review", "rules"]) {
        readHosts = [];
        await userEvent.click(filter(name));
        await expect.poll(progress).toBe("");
        expect(more(), "NOTHING_IS_LEFT_TO_CHECK").toBeNull();
        expect(readHosts.length, "ONLY_THE_DRAWN_PAGE").toBeLessThanOrEqual(20);
        expect(filter("rules").getAttribute("aria-label")).toBe("1 rules");
      }
      expect(rows().map(labelOf)).toEqual([ruled]);
    },
  );

  test(
    `${width}: a partial save another request finished stays quiet after a page load`,
    { timeout: watchdogMs(30000) },
    async () => {
      await scene(width, "light");
      await patch({ action: "add_verified" });
      const projected = () => ui!.stores.safety.getState().projection!;
      await expect.poll(() => projected()?.unresolvedCount).toBe(4);
      const host = "ithaca.invalid";
      const input = Object.values(ui!.stores.safety.getState().records).find(
        (r) => r.kind === "occurrence" && labelFor(r.id) === host,
      )!;
      let reported = projected();
      readHosts = [];
      hostStatusReply = async (name) =>
        Response.json(
          name === host
            ? {
                version: 1,
                requestId: "req_partial",
                session: ui!.stores.safety.getState().identity,
                host,
                occurrenceIds: [input.id],
                stage: "partial",
                rule: {
                  version: 1,
                  requestId: "req_partial",
                  operationId: "op_partial",
                  stage: "committed",
                  publication: "proved",
                  ruleId: "rule_partial",
                  publishedTrustRevision: "1",
                  currentRule: "present",
                  enforcement: "enforced",
                  reason: null,
                },
                verdict: null,
                currentProjection: reported,
              }
            : null,
        );
      const reload = async () => {
        await disposeView();
        await view();
        await openPanel();
      };
      await openPanel();
      await expect.poll(() => rowNamed(host)?.textContent).toContain("result incomplete");
      await openRow(host);
      await userEvent.click(action("Refresh")!);
      await expect.poll(() => enabled(action("Accept"))).toBe(true);
      // A separate request accepts the input on the real server.
      await userEvent.click(action("Accept")!);
      await expect.poll(() => projected()?.unresolvedCount, { timeout: watchdogMs(5000) }).toBe(3);
      // The older status cannot tell whose decision that was.
      await reload();
      await expect
        .poll(() => rowNamed(host)?.textContent, { message: "AMBIGUOUS_VERDICT_WARNS" })
        .toContain("result incomplete");
      // At a revision that includes the decision, the save is still partial.
      reported = projected();
      await reload();
      await expect
        .poll(() => rowNamed(host)?.querySelector("button")?.textContent, {
          message: "UNDO_AFTER_A_PAGE_LOAD",
        })
        .toBe("Undo");
      expect(rowNamed(host)?.textContent).not.toContain("result incomplete");
      const server = await patch();
      expect([server.commits, server.decisions.length], "ONE_DECISION").toEqual([1, 1]);
    },
  );
}
