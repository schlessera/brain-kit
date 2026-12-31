/**
 * Settings › System, the LIMITED chip and the notices beside controls (#3139)
 * in the real shell, in Chromium with the consumer styles. The reports are
 * what the real server answered in each mode (`capability-reports.ts`); only
 * the transports are fixtures. No key, no network.
 */
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {
  AgentPolicyRead,
  CapabilityReport,
  ClientMessage,
  WorkerLimitsStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { Composer } from "../../src/components/chat/composer.js";
import { GraphPage } from "../../src/components/graph/graph-page.js";
import { AppShell } from "../../src/components/layout/app-shell.js";
import { useUIStore } from "../../src/stores/ui-store.js";
import { notLimited, report } from "../fixtures/capability-reports.js";
import {
  createTestRoot,
  expectNoAxeViolations,
  installConsumerStyles,
  mount,
  setDocumentTheme,
  sizeViewport,
} from "./harness.js";
import { touchFloor } from "./hit-reach.js";
import { printedLimits } from "./printed-limits.js";

installConsumerStyles();

class FixtureSocket {
  readyState = 0;
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  send() {}
  close() {
    this.readyState = 3;
  }
}

/** The same machine's limits as the policy route gives them, from the captured report. */
function workerLimits(answer: CapabilityReport): WorkerLimitsStatus {
  const limits: WorkerLimitsStatus = { enforced: [], absent: [] };
  for (const { id, value } of answer.limits) {
    const limit = id as WorkerLimitsStatus["absent"][number]["limit"],
      source = ["memory", "pids", "cpu"].includes(id) ? "cgroup" : "rlimit";
    if (value === null) limits.absent.push({ limit, source, reason: "not set on this machine" });
    else limits.enforced.push({ limit, source, value });
  }
  return limits;
}

function Shell() {
  const view = useUIStore((s) => s.activeView);
  return (
    <AppShell>
      {view === "activity" ? <ActivityPage /> : view === "graph" ? <GraphPage /> : <ChatPage />}
    </AppShell>
  );
}

afterEach(() => {
  localStorage.removeItem("brain-ui:notice-client");
  vi.unstubAllGlobals();
});

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function shell(
  width: number,
  answer: CapabilityReport | null,
  { theme = "dark", text = 100 }: { theme?: "dark" | "light"; text?: number } = {},
) {
  vi.stubGlobal("WebSocket", FixtureSocket);
  await sizeViewport(width, 800);
  setDocumentTheme(theme);
  document.documentElement.style.fontSize = text === 100 ? "" : `${text}%`;
  onTestFinished(() => void document.documentElement.style.removeProperty("font-size"));
  const root = createTestRoot({
    request: async (url) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      if (path === "/api/status")
        return Response.json({
          healthy: true,
          runtime: { boot: [] },
          ...(answer ? { capabilityReport: answer } : {}),
        });
      if (path === "/api/agent-policy")
        return Response.json({
          path: "context/policies/governance.md",
          source: "default",
          hash: null,
          errors: [],
          warnings: [],
          profiles: { interactive: "governed", voice: "governed" },
          protectedPaths: ["context/policies"],
          workerLimits: answer && workerLimits(answer),
        } satisfies AgentPolicyRead);
      if (path.endsWith("/activity/runs")) return Response.json({ live: [], history: [] });
      if (path.endsWith("/activity/inbox")) return Response.json({ intents: [] });
      if (path.endsWith("/sessions")) return Response.json({ sessions: [] });
      if (path.endsWith("/principals")) return Response.json({ principals: [] });
      return new Response("{}", { status: 404 });
    },
  });
  root.stores.ui.getState().setTheme(theme);
  const view = mount({ root, style: `position:fixed;inset:0;width:${width}px;height:800px` });
  view.render(<Shell />);
  root.stores.connection.setState({ wsStatus: "connected" });
  await frame();
  return { root, host: view.host, ui: root.stores.ui };
}

const chip = (host: HTMLElement) =>
  host.querySelector<HTMLElement>("[data-limited-chip] [role=button], [data-limited-chip] button");
const visible = (el: Element | null | undefined): el is HTMLElement =>
  !!el && el.getClientRects().length > 0;
const heading = () => page.getByRole("heading", { name: "System", exact: true, level: 2 });
const intersects = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const back = () => page.getByRole("tabpanel").getByRole("button", { name: "Back", exact: true });

const PRESENTATIONS = [
  { width: 320, theme: "dark", text: 100 },
  { width: 320, theme: "light", text: 200 },
  { width: 1280, theme: "dark", text: 100 },
  { width: 1280, theme: "light", text: 100 },
  { width: 1280, theme: "dark", text: 200 },
] as const;
const REPORTS = {
  hosted: report("hosted"),
  "untrusted local": report("localPreTrust"),
  "trusted local without OS controls": report("localTrusted"),
  "missing credentials": report("localTrusted", {
    agent_turns: {
      availability: "unavailable",
      reason: "credentials_not_configured",
      remedy: "configure_profile",
    },
  }),
  "a stronger policy": report("localTrusted", {
    agent_turns: { availability: "unavailable", reason: "stronger_policy", remedy: "use_hosted" },
  }),
};

for (const { width, theme, text } of PRESENTATIONS)
  test(`System fits and reads at ${width} ${theme} ${text}% in every reported state`, async () => {
    for (const [name, answer] of Object.entries(REPORTS)) {
      const { host, ui } = await shell(width, answer, { theme, text });
      ui.getState().openSettings("system");
      await expect
        .poll(() => host.querySelectorAll("[data-capability-row]").length, { message: name })
        .toBe(16);
      const pane = host.querySelector<HTMLElement>("[data-system-pane]")!;
      expect(pane.scrollWidth, `${name}: no sideways scroll`).toBeLessThanOrEqual(
        pane.clientWidth + 1,
      );
      for (let up = pane.parentElement; up && up !== host; up = up.parentElement)
        expect(
          up.scrollHeight - up.clientHeight,
          `${name}: only the pane scrolls, not ${up.className}`,
        ).toBeLessThanOrEqual(1);
      const edge = pane.getBoundingClientRect().right;
      for (const cell of pane.querySelectorAll("[data-fact], [data-capability], [data-limit]"))
        expect(
          cell.getBoundingClientRect().right,
          `${name}: ${cell.textContent}`,
        ).toBeLessThanOrEqual(edge + 1);
      // One table shape per width: columns where they fit, else a labelled stack.
      const first = pane.querySelector("[data-capability-row]")!;
      const columns = width === 1280 && text === 100;
      expect(getComputedStyle(first).display, name).toBe(columns ? "table-row" : "block");
      await expectNoAxeViolations(pane, {}, name);
      const check = pane.querySelector<HTMLElement>(
        "[data-system-check] [role=button], [data-system-check] button",
      )!;
      check.scrollIntoView({ block: "center" });
      expect(touchFloor(check), `${name}: Check again`).toBe("met");
      host.remove();
    }
  });

test("the phone chip stands on all five destinations, opens System and Back returns to it", async () => {
  const { host, ui } = await shell(320, report("localTrusted"));
  const places = {
    Chat: () => ui.getState().setActiveView("chat"),
    Sessions: () => ui.getState().openPanel("sessions"),
    Actions: () => ui.getState().setActiveView("activity"),
    Files: () => ui.getState().openPanel("files"),
    Graph: () => ui.getState().setActiveView("graph"),
  };
  for (const [name, go] of Object.entries(places)) {
    go();
    const shown = () =>
      [...host.querySelectorAll("[data-limited-chip]")].filter((el) => {
        const box = el.getBoundingClientRect(),
          top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return visible(el) && el.contains(top);
      });
    await expect.poll(() => shown().length, { message: `${name} shows one chip` }).toBe(1);
    const button = shown()[0]!.querySelector<HTMLElement>("button, [role=button]")!;
    expect(button.getAttribute("aria-label")).toBe(
      "Limited: 6 features or protections reduced. Opens System.",
    );
    expect(touchFloor(button), name).toBe("met");
    const box = button.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(320);
    for (const other of host.querySelectorAll<HTMLElement>("button, [role=button]"))
      if (other !== button && visible(other) && getComputedStyle(other).visibility !== "hidden") {
        const at = other.getBoundingClientRect();
        const covered = !other.contains(
          document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2),
        );
        if (!covered)
          expect(intersects(box, at), `${name}: chip and ${other.ariaLabel}`).toBe(false);
      }
    expect(getComputedStyle(button).animationName, "static").toBe("none");
    const row = button.closest<HTMLElement>("header, [data-panel-header]");
    if (row)
      expect(row.scrollWidth, `${name}: its header still fits`).toBeLessThanOrEqual(
        row.clientWidth + 1,
      );

    await userEvent.click(button);
    await expect
      .poll(() => document.activeElement, { message: `${name}: lands on System` })
      .toBe(heading().element());
    // System itself draws no chip.
    expect(host.querySelector("[data-system-pane] [data-limited-chip]")).toBeNull();
    await userEvent.click(back());
    await expect
      .poll(() => document.activeElement?.closest("[data-limited-chip]") !== null, {
        message: `${name}: Back focuses the chip`,
      })
      .toBe(true);
    await expect.poll(() => shown().length, { message: `${name}: Back returns to it` }).toBe(1);
    expect(ui.getState().settingsPanelOpen).toBe(false);
  }
});

test("More and This brain carry the tag; a brain that is not limited carries none", async () => {
  const limited = await shell(320, report("localTrusted"));
  await userEvent.click(page.getByRole("tab", { name: "More", exact: true }));
  await expect.element(page.getByText("LIMITED", { exact: true }).last()).toBeVisible();
  limited.ui.getState().openSettings("models");
  await expect
    .element(page.getByRole("tab", { name: "System, limited", exact: true }))
    .toBeInTheDocument();
  limited.host.remove();

  const full = await shell(320, notLimited());
  full.ui.getState().openSettings("system");
  await expect.element(heading()).toBeVisible();
  await expect.poll(() => full.host.querySelector("[data-capability-row]")).not.toBeNull();
  await expect.element(page.getByRole("tab", { name: "System", exact: true })).toBeInTheDocument();
  expect(full.host.querySelectorAll("[data-limited-chip], [data-limited-tag]")).toHaveLength(0);
});

for (const width of [600, 1280])
  test(`the rail keeps the notice on every destination at ${width}, and Back returns to it`, async () => {
    const { host, ui } = await shell(width, report("localTrusted"));
    const notice = () => host.querySelector<HTMLElement>("[data-rail-notice]");
    await expect.poll(notice).not.toBeNull();
    expect(chip(host), "one chip at a time").toBeNull();
    for (const go of [
      () => ui.getState().openPanel("sessions"),
      () => ui.getState().setActiveView("activity"),
      () => ui.getState().setActiveView("graph"),
      () => ui.getState().openPanel("files"),
      () => ui.getState().openSettings("models"),
      () => ui.getState().setActiveView("chat"),
    ]) {
      go();
      await frame();
      expect(visible(notice())).toBe(true);
    }
    const label = notice()!.querySelector("span:last-child")!;
    expect(label.scrollWidth, "the word fits the rail").toBeLessThanOrEqual(label.clientWidth + 1);
    // Directly above Settings, whichever destination shows (G1).
    const [files, settings] = ["Files", "Settings"].map((name) =>
      page
        .getByRole("navigation", { name: "Primary" })
        .getByRole("tab", { name: new RegExp(`^${name}`) })
        .element()
        .getBoundingClientRect(),
    );
    const at = notice()!.getBoundingClientRect();
    expect(at.top, "NOTICE_BELOW_FILES").toBeGreaterThanOrEqual(files!.bottom);
    expect(at.bottom, "NOTICE_ABOVE_SETTINGS").toBeLessThanOrEqual(settings!.top);
    // Its own tab stop, outside the destinations' and the acts' roving groups.
    expect(notice()!.closest("[role=tablist], [role=toolbar]")).toBeNull();
    await userEvent.click(notice()!);
    await expect.poll(() => document.activeElement).toBe(heading().element());
    await userEvent.click(back());
    await expect.poll(() => document.activeElement).toBe(notice());
    // From another section, Back returns to that section.
    ui.getState().openSettings("devices");
    await userEvent.click(notice()!);
    await expect.poll(() => document.activeElement).toBe(heading().element());
    await userEvent.click(back());
    await expect.poll(() => ui.getState().settingsTab).toBe("devices");
    await expect.poll(() => document.activeElement).toBe(notice());
  });

test("the resource limits link opens System at the limits, and Back returns to the link", async () => {
  const answer = report("localTrusted");
  const { host, ui } = await shell(1280, answer);
  ui.getState().openSettings("devices");
  const link = page.getByRole("button", { name: "Resource limits are in System", exact: true });
  await expect.element(link).toBeVisible();
  await userEvent.click(link);
  await expect
    .poll(() => document.activeElement)
    .toBe(page.getByRole("heading", { name: "Resource limits" }).element());
  // System has every one of them.
  const owned = host.querySelectorAll("[data-limit-values] [data-limit]");
  expect([...owned].map((line) => line.getAttribute("data-limit"))).toEqual(
    answer.limits.map(({ id }) => id),
  );
  await userEvent.click(back());
  await expect.poll(() => document.activeElement).toBe(link.element());
  // One owner: this section was sent the same limits, and prints none in any form.
  expect(await printedLimits(host, workerLimits(answer)), "LIMITS_ONE_OWNER").toEqual([]);
  expect(host.querySelector("[data-limit-values]"), "LIMITS_ONE_OWNER").toBeNull();
});

const FOLDER = report("localTrusted", {
  agent_turns: {
    availability: "unavailable",
    reason: "temporary_folder_unsupported",
    remedy: "move_temporary_folder",
  },
});
for (const [width, why, answer] of [
  [320, "before trust", report("localPreTrust")],
  [1280, "before trust", report("localPreTrust")],
  [320, "with an unsupported temporary folder", FOLDER],
] as const)
  test(`${width}: a chat that cannot run turns ${why} says why, still sends, and Details returns`, async () => {
    const { host } = await shell(width, answer);
    const notice = () => host.querySelector<HTMLElement>('[data-capability-notice="agent_turns"]');
    await expect.poll(notice).not.toBeNull();
    expect(notice()!.scrollWidth).toBeLessThanOrEqual(notice()!.clientWidth + 1);
    const details = page.getByRole("button", { name: "Details: Chat with an agent", exact: true });
    await userEvent.click(details);
    await expect
      .poll(() => (document.activeElement as HTMLElement | null)?.dataset.capability)
      .toBe("agent_turns");
    await userEvent.click(back());
    await expect.poll(() => document.activeElement).toBe(details.element());
  });

test("the report is never a gate: a send the report calls unavailable still reaches the server", async () => {
  await sizeViewport(1280, 800);
  const root = createTestRoot({
    request: async (url) =>
      String(url).endsWith("/api/status")
        ? Response.json({ healthy: true, capabilityReport: report("localPreTrust") })
        : Response.json({ providers: [], backends: {} }),
  });
  root.stores.connection.setState({ wsStatus: "connected", chatRequestAck: true });
  root.stores.chat.getState().setActiveSession("odysseus-ogygia");
  root.stores.chat.getState().setMessages("odysseus-ogygia", []);
  const sent: ClientMessage[] = [];
  const view = mount({ root, style: "position:fixed;left:0;bottom:0;width:1280px" });
  view.render(
    <Composer
      send={(message) => {
        sent.push(message);
        return true;
      }}
    />,
  );
  await expect.poll(() => view.host.querySelector("[data-capability-notice]")).not.toBeNull();
  await userEvent.fill(page.getByRole("textbox"), "Where is Ithaca?");
  await userEvent.click(page.getByRole("button", { name: "Send" }));
  await expect
    .poll(() => sent.some((message) => message.type === "chat_message"), {
      message: "REPORT_NEVER_GATES",
    })
    .toBe(true);
});
