import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PROTOCOL_REV } from "@schlessera/brain-ui-sdk/protocol";
import { installFaultNetwork } from "./offline/fault-network.ts";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { SpanPayload } from "../../src/components/activity/span-bits.js";
import { until } from "../../../../tests/helpers/until.js";
import { touchFloor } from "./hit-reach.js";

// Send bug report (#598) in real Chromium with the published stylesheet: the
// row sibling's measured targets, its visible label either side of 480px, the
// review sheet at 320px and desktop in both themes, and keyboard/touch
// activation. Only transports are fixtures; `window.open` is a stub, so no
// test opens GitHub.
class FixtureSocket {
  readyState = 0;
  onopen = null;
  onmessage = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  send() {}
  close() {
    this.readyState = 3;
  }
}

const T0 = Date.parse("2026-07-12T06:00:00Z");
const LONG =
  "Penelope's loom ledger for the harbour at Ithaca, reconciled against every suitor's unpaid wine bill since the tenth year";
const run = (over: Record<string, unknown>) => ({
  origin: "cron",
  name: "cron",
  sessionId: null,
  jobName: null,
  startedAt: T0,
  endedAt: T0 + 9000,
  outcome: "success",
  running: false,
  durationMs: 9000,
  costUsd: 0,
  effectiveCostUsd: 0,
  billingMode: "subscription",
  failureReason: null,
  detailPruned: false,
  ...over,
});
const HISTORY = [
  run({
    runId: "run-harbour",
    jobName: "Harbour-ledger sync",
    outcome: "timeout",
    durationMs: 242_000,
    failureReason: "/home/penelope/loom/ledger.md ".repeat(20),
  }),
  run({
    runId: "run-loom",
    origin: "session",
    name: "Ask about the loom order",
    sessionId: "session-telemachus",
    outcome: "error",
  }),
  run({ runId: "run-long", jobName: LONG, outcome: "interrupted", detailPruned: true }),
  run({ runId: "run-digest", jobName: "Weekly digest" }),
];

let renderer: Root | undefined;
let ui: BrainUiRoot | undefined;
let host: HTMLDivElement | undefined;
let style: HTMLStyleElement | undefined;
let outerBefore: { width: number; height: number } | undefined;
let frameBefore: { width: number; height: number } | undefined;
let opened: string[] = [];
const themeBefore = document.documentElement.dataset.theme;

beforeEach(() => {
  opened = [];
  vi.stubGlobal("WebSocket", FixtureSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/activity/runs?")) return Response.json({ live: [], history: HISTORY });
      if (url.includes("/activity/runs/voyage"))
        return Response.json({
          runId: "voyage",
          detailPruned: false,
          spans: [],
          events: [],
          highWaterSeq: 1,
        });
      if (/\/activity\/runs\/run-harbour/.test(url))
        return Response.json({ runId: "run-harbour", detailPruned: false, spans: [], events: [] });
      if (url.includes("/activity/rollups")) return Response.json({ timeZone: "UTC", days: [] });
      if (url.includes("/activity/inbox")) return Response.json({ intents: [] });
      if (url.endsWith("/status"))
        return Response.json({
          healthy: true,
          uptime: 1,
          version: "a1b2c3d",
          software: { release: "0.41.2", sourceCommit: "a1b2c3d" },
          cronJobs: [],
          activeSession: false,
        });
      return Response.json({ entries: [], providers: [], stale: false, error: null });
    }),
  );
  vi.stubGlobal("open", (url: string) => {
    opened.push(url);
    return null;
  });
});

afterEach(async () => {
  if (renderer) flushSync(() => renderer!.unmount());
  ui?.dispose();
  host?.remove();
  style?.remove();
  document.querySelectorAll("dialog").forEach((d) => d.remove());
  renderer = undefined;
  ui = undefined;
  host = undefined;
  style = undefined;
  vi.unstubAllGlobals();
  if (themeBefore === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themeBefore;
  if (frameBefore) await page.viewport(frameBefore.width, frameBefore.height);
  if (outerBefore) await commands.formViewport(outerBefore.width - 100, outerBefore.height - 120);
});

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function readUntil<T>(read: () => T | null | undefined, what: string): Promise<T> {
  let value: T | null | undefined;
  await until(() => Boolean((value = read())), what);
  return value!;
}

async function mount(width: number, height: number, theme: "dark" | "light") {
  frameBefore = { width: window.innerWidth, height: window.innerHeight };
  outerBefore = await commands.formViewport(width, height);
  await page.viewport(width, height);
  document.documentElement.dataset.theme = theme;
  style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  host = document.createElement("div");
  host.style.cssText = `position:fixed;inset:0;display:flex;flex-direction:column;width:${width}px;height:${height}px`;
  document.body.append(host);
  ui = createBrainUiRoot({ storage: null });
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={ui}>
        <ActivityPage />
      </BrainUiProvider>,
    ),
  );
  await until(
    () => host!.querySelectorAll("button[data-report-run]").length === 3,
    "three report buttons",
  );
  await nextFrame();
  return host;
}

const sibling = (root: HTMLElement, runId: string) =>
  root.querySelector<HTMLButtonElement>(`button[data-report-run="${runId}"]`)!;
const rowOf = (button: HTMLElement) =>
  button.closest("[data-failed-run]")!.querySelector<HTMLElement>("[role=button]")!;
const visible = (el: HTMLElement) =>
  [...el.querySelectorAll("span")]
    .filter((s) => s.getClientRects().length > 0)
    .map((s) => s.textContent);
const intersects = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

for (const theme of ["dark", "light"] as const) {
  for (const [width, height] of [
    [320, 640],
    [479, 800],
    [480, 800],
    [1280, 800],
  ] as const) {
    test(`${theme} ${width}px: the row sibling is a separate ≥44px target with the right visible label`, async () => {
      const root = await mount(width, height, theme);
      const rows: DOMRect[] = [];
      for (const id of ["run-harbour", "run-loom", "run-long"]) {
        const button = sibling(root, id);
        const rect = button.getBoundingClientRect();
        const row = rowOf(button).getBoundingClientRect();
        expect(rect.width, `${id} width`).toBeGreaterThanOrEqual(44);
        expect(rect.height, `${id} height`).toBeGreaterThanOrEqual(44);
        expect(row.height, `${id} row height`).toBeGreaterThanOrEqual(44);
        expect(intersects(rect, row), `${id} targets do not overlap`).toBe(false);
        expect(rect.left - row.right, `${id} gap`).toBeGreaterThanOrEqual(8);
        expect(
          document.elementFromPoint(rect.left + 2, rect.top + 2) &&
            button.contains(document.elementFromPoint(rect.left + 2, rect.top + 2)),
          `${id} corner hits the button`,
        ).toBe(true);
        expect(visible(button)).toEqual([width < 480 ? "Report" : "Send bug report"]);
        expect(button.getAttribute("aria-label")).toMatch(
          /^Send bug report: .+, (timeout|error|interrupted), .+/,
        );
        rows.push(row);
      }
      expect(root.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(width);
      const long = sibling(root, "run-long").getBoundingClientRect();
      expect(long.right, "long title row keeps its button on screen").toBeLessThanOrEqual(width);
    });

    test(`${theme} ${width}px: the review sheet fits, wraps long text and returns focus`, async () => {
      const root = await mount(width, height, theme);
      const button = sibling(root, "run-harbour");
      button.focus();
      await userEvent.keyboard("{Enter}");
      const dialog = await readUntil(
        () => document.querySelector<HTMLDialogElement>("dialog[open]"),
        "the review dialog",
      );
      expect(document.activeElement?.tagName).toBe("H2");
      const add = await readUntil(
        () =>
          [...dialog.querySelectorAll<HTMLElement>("button, [role=button]")].find((b) =>
            b.textContent?.startsWith("+ Add failure reason"),
          ),
        "the inclusion",
      );
      await userEvent.click(add);
      await nextFrame();
      const rect = dialog.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(width);
      const textarea = dialog.querySelector("textarea")!;
      expect(textarea.value).toContain("Failure reason (review before sharing)");
      expect(textarea.scrollWidth, "long text wraps inside the field").toBeLessThanOrEqual(
        textarea.clientWidth + 1,
      );
      for (const control of dialog.querySelectorAll<HTMLElement>(
        "button:not(:disabled), [role=button]:not([aria-disabled=true])",
      )) {
        const box = control.getBoundingClientRect();
        if (box.width === 0) continue;
        expect(touchFloor(control), `${control.textContent} meets the touch floor (#3252)`).toBe(
          "met",
        );
      }
      const openGitHub = [...dialog.querySelectorAll<HTMLElement>("button, [role=button]")].find(
        (b) => b.textContent?.startsWith("Open issue on GitHub"),
      )!;
      await userEvent.click(openGitHub);
      await userEvent.click(openGitHub);
      expect(opened, "a double tap opens one draft").toHaveLength(1);
      await userEvent.keyboard("{Escape}");
      await until(() => !document.querySelector("dialog[open]"), "the dialog to close");
      expect(document.activeElement).toBe(button);
    });
  }
}

test("an expanded tool refreshes on its payload changes and completion, never on an idle clock", async () => {
  const runId = "crossing",
    spanId = "helm";
  const span = {
    runId,
    spanId,
    name: "helm",
    origin: "session",
    kind: "tool",
    startedAt: T0,
  } as const;
  const events = [
    { spanId, eventIndex: 0, eventType: "tool_input", ts: T0, payload: "Set course" },
  ];
  const reads: string[] = [];
  host = document.createElement("div");
  document.body.append(host);
  ui = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      reads.push(url);
      return Response.json({ runId, spans: [span], events });
    },
  });
  renderer = createRoot(host);
  const state = ui.stores.activity.getState();
  const delta = { type: "activity_delta", runId } as const;
  state.applyDelta({ ...delta, seq: 1, span });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    flushSync(() =>
      renderer!.render(
        <BrainUiProvider root={ui!}>
          <SpanPayload spanId={spanId} />
        </BrainUiProvider>,
      ),
    );
    await nextFrame();
    await nextFrame();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads.length, "one read through ten idle seconds").toBe(1);
    expect(reads[0]).toContain("payloadSpanId=helm");
    expect(host.innerText).toContain("Set course");
    events.push({ spanId, eventIndex: 1, eventType: "tool_output", ts: T0 + 1, payload: "Ithaca" });
    flushSync(() => state.applyDelta({ ...delta, seq: 2, payloadSpanId: spanId }));
    await vi.advanceTimersByTimeAsync(0);
    await nextFrame();
    expect(host.innerText).toContain("Ithaca");
    flushSync(() => state.applyDelta({ ...delta, seq: 2, payloadSpanId: spanId }));
    flushSync(() => state.applyDelta({ ...delta, seq: 3, span: { ...span, spanId: "mast" } }));
    flushSync(() => state.applyDelta({ ...delta, seq: 4, payloadSpanId: "mast" }));
    expect(reads.length).toBe(2);
    flushSync(() => state.applyDelta({ ...delta, seq: 5, span: { ...span, outcome: "success" } }));
    await nextFrame();
    await nextFrame();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads.length).toBe(3);
    expect(host.querySelectorAll("pre")).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

for (const detail of [false, true]) {
  test(`a live ${detail ? "detail" : "row"} sees steps outside the subscribed chats`, async () => {
    const host = await mount(1200, 800, "light");
    const previous = { url: location.href, state: history.state };
    const net = installFaultNetwork({
      onOpen: (socket) =>
        socket.deliver({
          type: "server_hello",
          protocolRev: PROTOCOL_REV,
          capabilities: { activity: true },
        }),
    });
    try {
      ui!.connection.connect();
      await expect
        .poll(() => net.socket()?.frames("activity_subscribe"))
        .toContainEqual({
          type: "activity_subscribe",
          view: "index",
          rootsOnly: true,
        });
      const socket = net.socket()!;
      const runId = "voyage";
      const root = {
        spanId: "ship",
        runId,
        name: "Check the sails",
        startedAt: T0,
        ...(detail
          ? { kind: "cron", origin: "cron" }
          : { kind: "turn", origin: "session", sessionId: "unopened" }),
      };
      socket.deliver({
        type: "activity_snapshot",
        view: "index",
        spans: [root],
        events: [],
        highWaterSeq: { [runId]: 1 },
      });
      const row = () => host.querySelector('button[aria-label="Open run Check the sails"]');
      await expect.poll(row).not.toBeNull();
      const reads = () => net.requests.filter(({ url }) => url.includes("/activity/runs/voyage"));
      const lastIndex = () =>
        socket
          .frames("activity_subscribe")
          .filter((s) => s.view === "index")
          .at(-1);
      const full = () =>
        socket.frames("activity_subscribe").filter((s) => s.view === "run" && s.runId === runId);
      await expect
        .poll(lastIndex)
        .toEqual({ type: "activity_subscribe", view: "index", spansOnly: true });
      expect(full()).toHaveLength(0);
      if (detail) {
        await userEvent.click(row()!);
        await expect.poll(() => reads().length).toBe(1);
        await userEvent.click(page.getByText(/^done 4$/));
        await expect.poll(row).toBeNull();
        await expect
          .poll(lastIndex)
          .toEqual({ type: "activity_subscribe", view: "index", rootsOnly: true });
        expect(full()).toHaveLength(1);
      }
      // The list needs spans alone. Only an open detail may ask for events.
      const scopes = socket.frames("activity_subscribe");
      expect(scopes.some((s) => s.view === "session")).toBe(false);
      expect(socket.frames("activity_unsubscribe").some((s) => s.runId === runId)).toBe(false);
      if (lastIndex()?.spansOnly || full().length) {
        socket.deliver({
          type: "activity_delta",
          runId,
          seq: 2,
          span: {
            ...root,
            spanId: "rigging",
            parentSpanId: "ship",
            name: "Inspect rigging",
            kind: "tool",
          },
        });
      }
      if (!detail) {
        await expect.poll(() => row()?.textContent).toContain("Inspect rigging");
        expect(reads()).toHaveLength(0);
      } else {
        const tool = () =>
          [...host.querySelectorAll<HTMLElement>("[data-run-span-list] span")].find(
            (s) => s.textContent === "Inspect rigging",
          );
        await expect.poll(tool).toBeDefined();
        await userEvent.click(tool()!);
        socket.deliver({
          type: "activity_delta",
          runId,
          seq: 3,
          event: {
            spanId: "rigging",
            eventIndex: 0,
            eventType: "progress",
            ts: T0 + 1,
            payload: "Every knot holds",
          },
        });
        await expect
          .poll(() => host.querySelector("[data-run-span-list] pre")?.textContent)
          .toBe("Every knot holds");
        expect(socket.frames("activity_unsubscribe").some((s) => s.runId === runId)).toBe(false);
      }
      expect(full()).toHaveLength(detail ? 1 : 0);
    } finally {
      net.restore();
      history.replaceState(previous.state, "", previous.url);
    }
  });
}
