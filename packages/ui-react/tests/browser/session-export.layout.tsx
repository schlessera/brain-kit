import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { SessionExportRefusal, SessionExportStatus } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { AppShell } from "../../src/components/layout/app-shell.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";

// Session evidence export (#2778) in real Chromium: a session row's overflow
// (the drawer at 320, the Sessions pane at 1280), the desktop palette and the
// agent's card in the transcript, in both themes. The export server is a
// fixture that answers as the routes do; a download is caught at the link the
// app presses, so nothing leaves the page.
class FixtureSocket {
  static last: FixtureSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  constructor() {
    FixtureSocket.last = this;
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

const T0 = Date.UTC(2026, 6, 12, 9, 41);
const MIB = 1024 * 1024;
const FILE_BYTES = Math.round(12.4 * MIB);
const session = (id: string, title: string) => ({
  id,
  title,
  createdAt: T0,
  lastActiveAt: T0,
  totalCostUsd: 0,
  numTurns: 1,
  backendId: "claude",
});
const ITHACA = session("odysseus-ithaca", "The way home to Ithaca");
const TROY = session("odysseus-troy", "Supplies left at Troy");
const PROVIDERS = [{ id: "claude", label: "Claude Opus", backendId: "claude" }];
const BACKENDS = {
  claude: {
    id: "claude",
    capabilities: { concurrentSessions: true, followUp: false, autonomous: true },
  },
};
const LIMITS = {
  outputBytes: 128 * MIB,
  sourceBytes: 256 * MIB,
  recordBytes: 16 * MIB,
  ttlSeconds: 3600,
  transfers: 2,
  effectiveMaxSizeAllowances: 3,
  sqlite: { version: "3.51.0", sourceId: null, octetLength: "supported", checkedAt: "" },
};
const COVERAGE = {
  retained: "partial",
  records: 1284,
  storedBytesRead: 91 * MIB,
  inspectedBytes: 91 * MIB,
  cutoff: { storedBytes: 91 * MIB },
  trailingPartial: false,
  concurrentEdits: "not-detected",
  subordinateFiles: 1,
  omissions: [
    { reason: "reasoning", count: 31, bytes: 2 * MIB },
    { reason: "config-path", count: 2, bytes: 820 },
  ],
  gaps: { kinds: [{ kind: "broken-parent", count: 1 }], list: [], listComplete: true },
  activity: { runs: 1, prunedRuns: 0, events: 4, payloadTruncated: 0, typeAnomalies: [] },
  lookup: { keys: 40 },
} as const;
const SHA = "9dd4".repeat(16);
const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

/** Answers as `createSessionExportRoutes` does, for one export at a time. */
class ExportServer {
  calls: string[] = [];
  row: SessionExportStatus | undefined;
  /** The next POST, or the next HEAD, is refused with this. */
  refuse: SessionExportRefusal | undefined;
  /** The store can't be used: every route says so. */
  unusable: SessionExportRefusal | undefined;
  down = false;
  private n = 0;

  answer(method: string, path: string): Response | undefined {
    const match = /\/sessions\/([^/]+)\/exports(?:\/([^/]+))?(\/file)?$/.exec(path);
    if (!match) return undefined;
    const [, sessionId, id, file] = match;
    this.calls.push(`${method} ${sessionId}${id ? ` ${id}` : ""}${file ?? ""}`);
    if (this.down) throw new TypeError("Failed to fetch");
    const refused = (refusal: SessionExportRefusal) =>
      Response.json(
        { refused: refusal },
        { status: { "not-permitted": 403, expired: 410 }[refusal.code as string] ?? 409 },
      );
    if (this.unusable) return refused(this.unusable);
    if (!id && method === "GET")
      return Response.json({
        limits: LIMITS,
        exports: this.row?.sessionId === sessionId ? [this.row] : [],
      });
    if (!id) {
      if (this.refuse) return refused(this.refuse);
      this.row = {
        id: `export-${++this.n}`,
        sessionId: sessionId!,
        surface: "api",
        state: "preparing",
        createdAt: new Date().toISOString(),
        progress: { inspectedBytes: 87 * MIB, limitBytes: 256 * MIB },
      };
      return Response.json(this.row, { status: 202 });
    }
    const unknown = () => Response.json({ error: "No such export." }, { status: 404 });
    if (file) {
      const answer =
        this.row?.id !== id
          ? unknown()
          : this.refuse
            ? refused(this.refuse)
            : this.row!.state === "ready"
              ? new Response()
              : refused(
                  this.row!.outcome ??
                    (this.row!.state === "expired"
                      ? { code: "expired", retry: false }
                      : { code: "preparation-busy", retry: true }),
                );
      // HEAD has the status of a download and never its body.
      return new Response(null, { status: answer.status });
    }
    if (method === "DELETE") {
      const { progress: _, ...rest } = this.row!;
      this.row = { ...rest, state: "cancelled", outcome: { code: "cancelled", retry: true } };
    }
    return this.row?.id === id ? Response.json(this.row) : unknown();
  }

  finish(more: Partial<SessionExportStatus> = {}) {
    const { progress: _, outcome: __, ...rest } = this.row!;
    this.row = {
      ...rest,
      state: "ready",
      artifact: {
        bytes: FILE_BYTES,
        sha256: SHA,
        filename: "session-odysseus-9dd49dd4.jsonl",
        readyAt: new Date().toISOString(),
        expiresAt: inAnHour(),
        coverage: COVERAGE,
      },
      ...more,
    };
  }
  end(outcome: SessionExportRefusal, state: SessionExportStatus["state"] = "refused") {
    const { progress: _, ...rest } = this.row!;
    this.row = { ...rest, state, outcome };
  }
}

let styles: HTMLStyleElement | undefined;
let viewport: { width: number; height: number };
let outer: { width: number; height: number } | undefined;
let renderer: Root | undefined;
let ui: BrainUiRoot | undefined;
let host: HTMLDivElement | undefined;
let server: ExportServer;
/** The links the app pressed to download, instead of following them. */
let pressed: string[];
const catchDownload = (event: MouseEvent) => {
  const link = (event.target as Element).closest?.("a[download]");
  if (!link) return;
  event.preventDefault();
  pressed.push(new URL((link as HTMLAnchorElement).href).pathname);
};

beforeAll(async () => {
  viewport = { width: window.innerWidth, height: window.innerHeight };
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
  document.addEventListener("click", catchDownload, true);
});
afterAll(async () => {
  document.removeEventListener("click", catchDownload, true);
  styles?.remove();
  await page.viewport(viewport.width, viewport.height);
  if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
});
afterEach(() => {
  if (renderer) flushSync(() => renderer!.unmount());
  ui?.dispose();
  host?.remove();
  localStorage.removeItem("brain-ui:notice-client");
  renderer = undefined;
  ui = undefined;
  document.documentElement.dataset.theme = "dark";
  vi.unstubAllGlobals();
});

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const moving = () =>
  document
    .getAnimations()
    .some((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity);
async function settle() {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await frame();
  }
  for (let i = 0; i < 120 && moving(); i++) await frame();
}

type Case = { width: number; height: number; theme: "dark" | "light" };
const CASES: readonly Case[] = [
  { width: 320, height: 640, theme: "dark" },
  { width: 320, height: 640, theme: "light" },
  { width: 1280, height: 800, theme: "dark" },
  { width: 1280, height: 800, theme: "light" },
];
const named = (c: Case) => `${c.width}×${c.height} ${c.theme === "light" ? "paper" : "dark"}`;

async function mount(c: Case, { active = true, tool = "" } = {}) {
  await page.viewport(c.width, c.height);
  const previous = await commands.formViewport(c.width, c.height);
  outer ??= previous;
  document.documentElement.dataset.theme = c.theme;
  vi.stubGlobal("WebSocket", FixtureSocket);
  server = new ExportServer();
  pressed = [];
  const roster = { providers: PROVIDERS, backends: BACKENDS, unavailable: [] };
  const request = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url, "http://fixture.invalid").pathname;
    const answer = server.answer(init?.method ?? "GET", path);
    if (answer) return answer;
    if (path.endsWith("/sessions")) return Response.json({ sessions: [ITHACA, TROY] });
    if (path.endsWith("/providers")) return Response.json(roster);
    return new Response("{}", { status: 404 });
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => request(String(url), init)),
  );
  host = document.createElement("div");
  host.style.cssText = `position:fixed;inset:0;width:${c.width}px;height:${c.height}px`;
  document.body.append(host);
  ui = createBrainUiRoot({ storage: null, request });
  ui.stores.ui.getState().setTheme(c.theme);
  const providers = {
    available: PROVIDERS as never,
    unavailable: [] as never,
    backends: BACKENDS,
    loaded: true,
  };
  ui.stores.provider.setState({ ...providers, pinnedId: "claude" });
  if (active) {
    const chat = ui.stores.chat.getState();
    chat.setActiveSession(ITHACA.id);
    chat.setSessionBackend(ITHACA.id, "claude");
    chat.addUserMessage(ITHACA.id, "Export what we said about the way home.", "typed");
    chat.startAssistantMessage(ITHACA.id);
    if (tool) {
      chat.startToolCall(ITHACA.id, "tool-export", "mcp__brain-ui__session_export");
      chat.setToolResult(ITHACA.id, "tool-export", tool, false);
    }
    chat.appendText(ITHACA.id, "The file is on the card above.");
    chat.finishAssistantMessage(ITHACA.id);
  }
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={ui!}>
        <AppShell>
          <ChatPage />
        </AppShell>
      </BrainUiProvider>,
    ),
  );
  ui.connection.connect();
  flushSync(() => FixtureSocket.last!.open());
  flushSync(() => ui!.stores.provider.setState(providers));
  await document.fonts.ready;
  await settle();
  return ui;
}

const visible = (el: Element) => el.getBoundingClientRect().width > 0;
const sheet = () => document.querySelector<HTMLElement>("dialog[data-session-export]");
const phase = () => sheet()?.dataset.sessionExport;
const text = () => sheet()?.querySelector(".bk-overlay-surface")?.textContent ?? "";
const said = () => sheet()?.querySelector('[role="status"]')?.textContent;
const alert = () => sheet()?.querySelector('[role="alert"]')?.textContent;
const button = (name: string | RegExp, within: ParentNode = sheet()!) =>
  [...within.querySelectorAll<HTMLElement>('[role="button"], button')].find((el) => {
    const label = el.getAttribute("aria-label") ?? el.textContent ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  })!;
const reaches = (want: string) =>
  expect.poll(phase, { message: `the sheet is ${want}`, timeout: 10_000 }).toBe(want);

/** Everything is on screen and inside the sheet, and what is pressed is 44px high. */
function expectFits(c: Case, within: HTMLElement) {
  expect(document.documentElement.scrollWidth, "no sideways scroll").toBeLessThanOrEqual(c.width);
  const box = within.getBoundingClientRect();
  expect(box.left).toBeGreaterThanOrEqual(-0.5);
  expect(box.right).toBeLessThanOrEqual(c.width + 0.5);
  expect(within.scrollWidth, "nothing is wider than its surface").toBeLessThanOrEqual(
    within.clientWidth + 1,
  );
  for (const el of within.querySelectorAll<HTMLElement>('[role="button"], button'))
    if (visible(el))
      expect(
        Math.round(el.getBoundingClientRect().height),
        `${el.getAttribute("aria-label") ?? el.textContent} is tall enough`,
      ).toBeGreaterThanOrEqual(44);
}

/** The visible overflow button of one session's row. */
async function overflow(c: Case, title: string) {
  if (c.width < 1280 && !ui!.stores.ui.getState().sessionPanelOpen) {
    flushSync(() => ui!.stores.ui.getState().setSessionPanelOpen(true));
    await settle();
  }
  const find = () =>
    [...document.querySelectorAll<HTMLElement>(`button[aria-label="More for ${title}"]`)].find(
      visible,
    );
  await expect.poll(find, { message: "the row offers its overflow" }).toBeTruthy();
  return find()!;
}
async function openFromRow(c: Case, title: string) {
  const more = await overflow(c, title);
  more.click();
  await settle();
  const item = page.getByRole("menuitem", { name: `Export session evidence for ${title}` });
  await userEvent.click(item);
  await expect.poll(sheet, { message: "the sheet opens" }).toBeTruthy();
  await settle();
  return more;
}

for (const c of CASES) {
  test(`${named(c)}: a session row's export, from its private notice to the saved file`, async () => {
    const root = await mount(c);
    // The row is not the chat in view: the sheet is about the row.
    const more = await openFromRow(c, TROY.title);
    await reaches("before");
    expect(text()).toContain(TROY.title);
    expect(root.stores.chat.getState().activeSessionId, "the chat in view stays").toBe(ITHACA.id);
    expect(document.activeElement?.textContent, "focus is on the title").toBe(
      "Export session evidence",
    );
    expect(text()).toContain("Tool results may contain anything a tool read.");
    expect(text()).toContain("Limits: 256 MB read · 128 MB file · ready for 1 h");
    expectFits(c, sheet()!.querySelector(".bk-overlay-surface")!);

    await userEvent.click(button("Prepare export"));
    await reaches("preparing");
    const meter = sheet()!.querySelector('[role="meter"]')!;
    expect(meter.getAttribute("aria-valuetext")).toBe("87 MB of 256 MB source limit read");
    expect(meter.getAttribute("aria-label")).toBe("Source limit read");
    expect(text()).not.toContain("%");
    await expect.poll(said).toBe("Preparing. 25 percent of the source limit read.");
    expect(document.activeElement, "a second Enter does not cancel").not.toBe(
      button("Cancel preparation"),
    );
    expect(sheet()!.contains(document.activeElement)).toBe(true);
    expectFits(c, sheet()!.querySelector(".bk-overlay-surface")!);

    // Escape closes the sheet and leaves the server to it; the row has the focus again.
    await userEvent.keyboard("{Escape}");
    await expect.poll(sheet).toBeNull();
    await expect
      .poll(() => document.activeElement === more, { message: "focus is back on the row" })
      .toBe(true);
    expect(server.calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
    await openFromRow(c, TROY.title);
    await reaches("preparing");

    server.finish();
    await reaches("ready");
    expect(document.activeElement).toBe(button("Download session export, 12.4 MB"));
    await expect.poll(said).toBe("Ready, 12.4 MB.");
    expect(text()).toMatch(
      /Available to download until \d\d:\d\d\. Downloading doesn't extend that\./,
    );
    expect(text()).toContain("1,284 records · partial: 2 missing · 33 left out");
    if (c.width < 768) await userEvent.click(button("Coverage details"));
    await settle();
    expect(
      [...sheet()!.querySelectorAll("[data-export-coverage] li")].map((li) => li.textContent),
    ).toEqual([
      "−Left out: Recorded thinking: 31 · 2 MB",
      "−Left out: Contents of credential and settings files: 2 · 820 bytes",
      "!Missing: Records whose parent is missing: 1",
      "!Missing: Subagent transcripts not in this file: 1",
    ]);
    expectFits(c, sheet()!.querySelector(".bk-overlay-surface")!);

    await userEvent.click(button("Download session export, 12.4 MB"));
    await expect.poll(() => pressed).toEqual([`/api/sessions/${TROY.id}/exports/export-1/file`]);
    expect(server.calls).toContain(`HEAD ${TROY.id} export-1/file`);
    expect(text()).toContain("Handed to your browser.");
    server.finish({
      transfer: {
        surface: "api",
        state: "sent",
        bytesSent: FILE_BYTES,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
      },
    });
    await expect
      .poll(text, { timeout: 5000 })
      .toMatch(/Sent by the server at \d\d:\d\d \(12\.4 MB\)\. Check that your browser finished/);
    expect(text()).not.toMatch(/downloaded/i);
    expect(button("Download session export again, 12.4 MB").textContent).toBe("Download again");

    server.end({ code: "expired", retry: false }, "expired");
    await reaches("ended");
    expect(alert()).toContain("This export has expired and its file was removed.");
    expect(document.activeElement).toBe(button("Prepare again"));
    await userEvent.click(button("Prepare again"));
    await reaches("preparing");
    await userEvent.click(button("Cancel preparation"));
    await reaches("ended");
    expect(alert()).toBe("CancelledThe export was cancelled. No file was kept.");
    expect(server.calls).toContain(`DELETE ${TROY.id} export-2`);
  });

  test(`${named(c)}: each refusal says what was not made, and offers only what can help`, async () => {
    await mount(c);
    await openFromRow(c, ITHACA.title);
    await reaches("before");
    server.refuse = { code: "preparation-busy", retry: true };
    await userEvent.click(button("Prepare export"));
    await expect.poll(alert).toContain("Nothing was read for this one.");
    expect(phase()).toBe("before");
    expect(button("Try again")).toBeTruthy();
    server.refuse = {
      code: "artifact-capacity",
      retry: true,
      limitBytes: 1,
      observedBytes: 1,
      freesAt: inAnHour(),
    };
    await userEvent.click(button("Try again"));
    await expect
      .poll(alert)
      .toMatch(/holds up to 3 full-size exports at a time\. Nothing was read\..*next \d\d:\d\d/);

    server.refuse = undefined;
    await userEvent.click(button("Try again"));
    await reaches("preparing");
    server.end({ code: "source-too-large", retry: false, limitBytes: 256 * MIB });
    await reaches("ended");
    expect(alert()).toContain("The limit is 256 MB. No file was made, and nothing was cut short.");
    expect(
      [...sheet()!.querySelectorAll('[role="button"], button')].map(
        (el) => el.getAttribute("aria-label") ?? el.textContent,
      ),
      "trying again cannot help",
    ).toEqual(["Close Export session evidence", "Close"]);
    expect(sheet()!.contains(document.activeElement), "focus stays in the sheet").toBe(true);
    expectFits(c, sheet()!.querySelector(".bk-overlay-surface")!);
    await userEvent.click(button("Close"));
    await expect.poll(sheet).toBeNull();

    // A ready file that cannot be sent now stays ready.
    server.finish();
    await openFromRow(c, ITHACA.title);
    await reaches("ready");
    server.refuse = { code: "transfer-busy", retry: true };
    await userEvent.click(button("Download session export, 12.4 MB"));
    await expect.poll(alert).toContain("The file is still ready.");
    expect(phase()).toBe("ready");
    expect(pressed).toEqual([]);
    // A store that cannot answer now is named, and does not end what it still holds.
    server.unusable = { code: "store-unavailable", retry: true, reason: "unsafe-directory" };
    await expect.poll(text, { timeout: 5000 }).toContain("owner or permissions it does not trust.");
    expect(text()).toContain("This is what it last said.");
    expect(phase()).toBe("ready");
    server.unusable = undefined;
    await expect.poll(text, { timeout: 5000 }).not.toContain("This is what it last said.");
    // No answer is not a refusal, and does not end what the server still has.
    server.down = true;
    await expect.poll(text, { timeout: 5000 }).toContain("The server isn't answering.");
    expect(phase()).toBe("ready");
  });

  test(`${named(c)}: the agent's card downloads the same file and shows what it holds`, async () => {
    const payload = {
      status: "ready",
      sessionId: ITHACA.id,
      exportId: "export-1",
      filename: "session-odysseus-9dd49dd4.jsonl",
      bytes: FILE_BYTES,
      sha256: SHA,
      expiresAt: inAnHour(),
      coverage: { ...COVERAGE, gaps: COVERAGE.gaps.kinds },
    };
    await mount(c, { tool: JSON.stringify(payload) });
    const card = () =>
      [...document.querySelectorAll<HTMLElement>('[data-session-export-card="ready"]')].find(
        visible,
      );
    await expect.poll(card, { message: "the card is in the answer" }).toBeTruthy();
    await settle();
    expect(card()!.textContent).toMatch(
      /Session export · ready12\.4 MB · 1,284 records · partial: 2 missing · 33 left out · until \d\d:\d\d/,
    );
    expectFits(c, card()!);
    server.row = {
      id: "export-1",
      sessionId: ITHACA.id,
      surface: "bridge",
      state: "preparing",
      createdAt: "",
    };
    server.finish();
    await userEvent.click(button("Download session export, 12.4 MB", card()!));
    await expect.poll(() => pressed).toEqual([`/api/sessions/${ITHACA.id}/exports/export-1/file`]);
    server.end({ code: "expired", retry: false }, "expired");
    await userEvent.click(button("Download session export again, 12.4 MB", card()!));
    await expect
      .poll(() => card()!.querySelector('[role="alert"]')?.textContent)
      .toContain("This export has expired and its file was removed.");
    expect(pressed).toHaveLength(1);
  });

  if (c.width >= 1280)
    test(`${named(c)}: the palette exports the chat in view, by name, and gives focus back`, async () => {
      const root = await mount(c);
      const composer = document.querySelector<HTMLElement>("textarea")!;
      composer.focus();
      const row = () =>
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
          el.textContent?.includes("Export this session"),
        );
      flushSync(() => root.stores.ui.getState().setPaletteOpen(true));
      await expect.poll(row).toBeTruthy();
      expect(row()!.textContent).toContain(`Export this session · ${ITHACA.title}`);
      row()!.click();
      await reaches("before");
      expect(text()).toContain(ITHACA.title);
      expect(server.calls).toEqual([`GET ${ITHACA.id}`]);
      await userEvent.keyboard("{Escape}");
      await expect.poll(sheet).toBeNull();
      await expect.poll(() => document.activeElement === composer).toBe(true);

      flushSync(() => root.stores.chat.getState().clearMessages());
      flushSync(() => root.stores.ui.getState().setPaletteOpen(true));
      await expect.poll(row).toBeTruthy();
      expect(row()!.textContent).toContain("Open a session first");
      row()!.click();
      await settle();
      expect(root.stores.sessionExport.getState().sheet).toBeNull();
    });
}
