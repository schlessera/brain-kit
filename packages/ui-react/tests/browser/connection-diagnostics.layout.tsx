import { afterEach, expect, test, vi } from "vitest";
import { flushSync } from "react-dom";
import { commands, page, userEvent } from "vitest/browser";

import { ConnectionGate } from "../../src/components/connectivity/connection-gate.js";
import { DevicesAgentsTab } from "../../src/components/settings/devices-agents-tab.js";
import { connectionLogOf } from "../../src/ws-client/connection-log.js";
import { CLIENT_RELEASE } from "../../src/lib/stats/software.js";
import {
  createTestRoot,
  expectNoAxeViolations,
  installConsumerStyles,
  mount,
  pinBrowserOnline,
  setDocumentTheme,
  sizeViewport,
} from "./harness.js";

installConsumerStyles();
pinBrowserOnline();
afterEach(() => vi.restoreAllMocks());

const COMMIT = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SECRET = "/srv/ithaca/oikos";

type Status = () => Response | Promise<Response>;
const status = (software: unknown) => () =>
  Response.json({ software, version: SECRET, cronJobs: [{ name: "loom", lastStderr: SECRET }] });

function diagnostics(answer: Status) {
  const asked: string[] = [];
  const root = createTestRoot({
    config: { sourceCommit: COMMIT },
    request: async (url) => {
      const path = String(url);
      asked.push(path);
      if (path.endsWith("/status")) return answer();
      if (path.endsWith("/principals"))
        return Response.json({
          principals: [
            {
              id: "raft",
              label: "Raft tablet",
              kind: "owner",
              is_own: true,
              created_at: Date.UTC(2026, 6, 12),
              last_seen_at: null,
              expires_at: Date.UTC(2026, 7, 12),
            },
          ],
        });
      return Response.json({ error: "Not configured" }, { status: 404 });
    },
  });
  const scene = mount({ root, style: "height: 780px", className: "bg-background" });
  scene.render(<DevicesAgentsTab active />);
  return { root, asked, host: scene.host, render: scene.render, unmount: scene.unmount };
}

function expectNoOverflow(element: HTMLElement) {
  expect(document.documentElement.scrollWidth, "page overflow").toBeLessThanOrEqual(innerWidth);
  for (const node of [element, ...element.querySelectorAll<HTMLElement>("*")])
    expect(node.getBoundingClientRect().right, node.outerHTML.slice(0, 120)).toBeLessThanOrEqual(
      innerWidth + 0.5,
    );
}

for (const width of [320, 1280])
  for (const theme of ["dark", "light"] as const) {
    test(`the build line names both builds at ${width} ${theme}`, async () => {
      await sizeViewport(width, 800);
      setDocumentTheme(theme);
      const tab = `this tab ${CLIENT_RELEASE} · a1b2c3d`;
      const cases: Array<[string, Status, string, boolean]> = [
        [
          "equal",
          status({ release: CLIENT_RELEASE, sourceCommit: COMMIT, path: SECRET }),
          `host ${CLIENT_RELEASE} · a1b2c3d`,
          false,
        ],
        [
          "mismatched",
          status({ release: "0.41.2", sourceCommit: `0f1e2d3${COMMIT.slice(7)}` }),
          "host 0.41.2 · 0f1e2d3",
          true,
        ],
        [
          "unknown",
          status({ release: SECRET, sourceCommit: "dev" }),
          "host version not reported",
          false,
        ],
        [
          "signed out",
          () => Response.json({ error: "Unauthorized" }, { status: 401 }),
          "host version · sign in to see",
          false,
        ],
        [
          "failed",
          () => Promise.reject(new TypeError("Failed to fetch")),
          "host version · not available",
          false,
        ],
      ];
      for (const [name, answer, host, differs] of cases) {
        const scene = diagnostics(answer);
        const footer = () => scene.host.querySelector<HTMLElement>("[data-build-footer]")!;
        await expect
          .poll(() => footer().querySelector("p")!.textContent, { message: name })
          .toBe(`${tab} · ${host}`);
        expect(footer().textContent, name).not.toContain(SECRET);
        expect(footer().textContent!.includes("run different builds"), name).toBe(differs);
        expect(footer().querySelectorAll("button"), name).toHaveLength(differs ? 1 : 0);
        // The authenticated status is the only source asked for a version.
        expect(
          scene.asked.filter((path) => /health|status|version/.test(path)),
          name,
        ).toEqual([expect.stringMatching(/\/status$/)]);
        expectNoOverflow(footer());
        await expectNoAxeViolations(footer(), {}, name);
        scene.unmount();
      }
    });
  }

test("a host that comes back on another build is read once, when the socket opens", async () => {
  await sizeViewport(320, 800);
  let release = CLIENT_RELEASE;
  const scene = diagnostics(() => status({ release, sourceCommit: COMMIT })());
  await expect.element(page.getByText(`· host ${CLIENT_RELEASE} · a1b2c3d`)).toBeVisible();
  release = "0.41.2";
  scene.root.stores.connection.getState().noteSocketOpen();
  await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
  expect(scene.asked.filter((path) => path.endsWith("/status"))).toHaveLength(2);
});

type Log = ReturnType<typeof connectionLogOf>;
const settled = (log: Log) => {
  log.transport("connecting");
  log.host("connected");
  log.transport("connected");
  log.session("resync");
  log.session("ready");
};
const lost = (log: Log) => log.closed({ code: 1006, opened: true });
const failed = (log: Log) => log.closed({ code: 1006, opened: false });

/** Every state of the approved design, as the log would hold it. */
const states: Array<{
  name: string;
  play: (log: Log) => void;
  headline: RegExp;
  rows: [string, RegExp, string, string];
  action?: string;
}> = [
  {
    name: "offline",
    play(log) {
      settled(log);
      log.network(false);
      lost(log);
      log.host("unreachable");
    },
    headline: /^This device is offline$/,
    rows: [
      "says offline",
      /^unreachable · last checked \d+s ago$/,
      "closed · code 1006",
      "not observed",
    ],
    action: "Retry now",
  },
  {
    name: "socket not opening",
    play(log) {
      settled(log);
      lost(log);
      for (let i = 0; i < 3; i++) failed(log);
      log.host("connected");
      log.transport("connecting");
    },
    headline: /^The host answers, but the live connection doesn't open$/,
    rows: [
      "says online",
      /^reachable · last checked \d+s ago$/,
      "connecting (attempt 4) · last close 1006",
      "not observed",
    ],
    action: "Retry now",
  },
  {
    name: "resynchronising",
    play(log) {
      settled(log);
      lost(log);
      log.transport("connected");
      log.session("resync");
    },
    headline: /^Reconnected · catching up on the session$/,
    rows: ["says online", /^reachable · /, "open", "resynchronising…"],
  },
  {
    name: "recovered",
    play(log) {
      settled(log);
      lost(log);
      settled(log);
    },
    headline: /^Connected · session in sync · back after \d+s$/,
    rows: ["says online", /^reachable · /, "open", "in sync"],
  },
  {
    name: "readiness not reported",
    play(log) {
      log.host("connected");
      log.transport("connected");
      lost(log);
      log.transport("connected");
    },
    headline: /^Live connection open · session state not reported$/,
    rows: ["says online", /^reachable · /, "open", "not reported"],
  },
  {
    name: "sign-in needed",
    play(log) {
      settled(log);
      lost(log);
      log.host("unauthorized");
    },
    headline: /^Sign-in needed on this device$/,
    rows: ["says online", /^sign-in needed \(401\) · /, "closed · code 1006", "not observed"],
    action: "Sign in",
  },
  {
    name: "refused",
    play(log) {
      settled(log);
      lost(log);
      log.host("forbidden");
    },
    headline: /^The host refused this device's network$/,
    rows: ["says online", /^refused \(403\) · /, "closed · code 1006", "not observed"],
  },
  {
    name: "at capacity",
    play(log) {
      settled(log);
      log.closed({ code: 4008, opened: true });
    },
    headline: /^The host is at its connection limit$/,
    rows: ["says online", /^reachable · /, "closed · host at capacity (4008)", "not observed"],
    action: "Retry now",
  },
  {
    name: "unknown cause",
    play(log) {
      settled(log);
      lost(log);
      log.host("unreachable");
    },
    headline: /^Disconnected · cause not known$/,
    rows: ["says online", /^unreachable · /, "closed · code 1006", "not observed"],
    action: "Retry now",
  },
];

const text = (element: Element | null) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
const summaryOf = (host: Element) => host.querySelector<HTMLElement>("[data-connection-summary]")!;
const ok = status({ release: CLIENT_RELEASE, sourceCommit: COMMIT });

for (const width of [320, 1280])
  for (const theme of ["dark", "light"] as const)
    test(`the connection group draws every state at ${width} ${theme}`, async () => {
      await sizeViewport(width, 800);
      setDocumentTheme(theme);
      for (const { name, play, headline, rows, action } of states) {
        const scene = diagnostics(ok);
        const log = connectionLogOf(scene.root);
        log.network(true);
        play(log);
        const group = scene.host.querySelector<HTMLElement>("[data-connection-group]")!;
        await expect.poll(() => text(summaryOf(group)), { message: name }).toMatch(headline);
        const shown = [...group.querySelectorAll("[data-connection-row]")].map(text);
        for (const [i, expected] of rows.entries())
          if (typeof expected === "string") expect(shown[i], `${name} ${i}`).toBe(expected);
          else expect(shown[i], `${name} ${i}`).toMatch(expected);
        expect([...group.querySelectorAll("dt")].map(text)).toEqual([
          "Browser network",
          "Host (HTTP)",
          "Live connection",
          "Session",
        ]);
        const offered = [...group.querySelectorAll("[data-bk-button]")].map(text);
        expect(offered, name).toEqual([
          ...(action ? [action] : []),
          "Copy report",
          "Download report",
          "Clear",
        ]);
        await userEvent.click(page.getByRole("button", { name: /^Recent events/ }));
        await expect.poll(() => group.querySelectorAll("ol time").length).toBeGreaterThan(1);
        await vi.waitFor(() =>
          expect(text(group.querySelector("[data-build-footer]"))).toContain("host 0"),
        );
        expectNoOverflow(group);
        await expectNoAxeViolations(group, {}, name);
        if (name === "socket not opening") {
          scene.host.dataset.buttonGallery = "";
          await commands.buttonCapture(`connection-${width}-${theme}`);
          delete scene.host.dataset.buttonGallery;
        }
        scene.unmount();
      }
    });

test("the summary is announced on a transition and never for the clock", async () => {
  await sizeViewport(320, 800);
  const scene = diagnostics(ok);
  const log = connectionLogOf(scene.root);
  settled(log);
  const live = summaryOf(scene.host);
  await expect.poll(() => text(live)).toBe("Connected · session in sync");
  expect(live.getAttribute("role")).toBe("status");
  const changes: string[] = [];
  const observer = new MutationObserver(() => changes.push(text(live)));
  observer.observe(live, { childList: true, subtree: true, characterData: true });
  lost(log);
  const age = () => text(scene.host.querySelector('[data-connection-row="host"]'));
  await expect.poll(() => text(live)).toBe("Disconnected · cause not known");
  const before = age();
  // The clock moves the rows, not the line that is read out.
  await expect.poll(age, { timeout: 5_000 }).not.toBe(before);
  observer.disconnect();
  expect(new Set(changes)).toEqual(new Set(["Disconnected · cause not known"]));
  expect(changes).toHaveLength(1);
});

test("Retry waits for the probe that runs, and Clear says it started over", async () => {
  await sizeViewport(320, 800);
  const scene = diagnostics(ok);
  const log = connectionLogOf(scene.root);
  const recheck = vi.fn();
  scene.root.registerVpnRecheck(recheck);
  settled(log);
  lost(log);
  log.host("unreachable");
  const button = (name: string | RegExp) => page.getByRole("button", { name });
  await userEvent.click(button("Retry now"));
  expect(recheck).toHaveBeenCalledTimes(1);
  log.probing(true);
  await expect.element(button("Checking…")).toHaveAttribute("aria-disabled", "true");
  (button("Checking…").element() as HTMLElement).click();
  expect(recheck).toHaveBeenCalledTimes(1);
  log.probing(false);
  await expect.element(button("Retry now")).toBeVisible();

  const totals = () => text(scene.host.querySelector("[data-connection-totals]"));
  expect(totals()).toContain("1 disconnect · 0 failed attempts");
  await userEvent.click(button("Clear connection counts and events"));
  await expect.element(page.getByText("Counts reset")).toBeVisible();
  expect(totals()).toContain("0 disconnects · 0 failed attempts");
  // Clearing the counts does not clear what is true now.
  expect(text(summaryOf(scene.host))).toBe("Disconnected · cause not known");
  await expect.element(button("Recent events (0)")).toHaveAttribute("aria-expanded", "false");
  // The lost connection goes on trying. What it does next is counted, and the receipt stays.
  log.closed({ code: 1006, opened: false });
  await expect.element(button("Recent events (1)")).toBeVisible();
  expect(totals()).toContain("0 disconnects · 1 failed attempt");
  await expect.element(page.getByText("Counts reset")).toBeVisible();
  // An attempt can fail before the press is even drawn.
  const first = page.getByText("Counts reset").element();
  flushSync(() => {
    (button("Clear connection counts and events").element() as HTMLElement).click();
    log.closed({ code: 1006, opened: false });
  });
  await expect.element(button("Recent events (1)")).toBeVisible();
  await expect.element(page.getByText("Counts reset")).toBeVisible();
  expect(first.isConnected, "a second press is announced again").toBe(false);
  scene.render(<DevicesAgentsTab active={false} />);
  scene.render(<DevicesAgentsTab active />);
  await expect.element(button("Recent events (1)")).toBeVisible();
  expect(text(scene.host), "gone with the visit it was given on").not.toContain("Counts reset");
});

for (const width of [320, 1280])
  for (const theme of ["dark", "light"] as const)
    test(`every connection banner offers Details, which only opens Settings, at ${width} ${theme}`, async (ctx) => {
      // The gate reports this client's zone under an id it keeps.
      ctx.onTestFinished(() => localStorage.removeItem("brain-ui:notice-client"));
      await sizeViewport(width, 800);
      setDocumentTheme(theme);
      const asked: string[] = [];
      const root = createTestRoot({
        request: async (url) => {
          asked.push(String(url));
          return Response.json({ ok: true });
        },
      });
      const reconnect = vi.spyOn(root.connection, "reconnectNow");
      const scene = mount({ root, style: "height: 780px", className: "bg-background" });
      scene.render(
        <ConnectionGate>
          <main>The way home to Ithaca</main>
        </ConnectionGate>,
      );
      const connection = root.stores.connection;
      await expect.poll(() => connection.getState().vpnStatus).toBe("connected");
      await expect.element(page.getByText("The way home to Ithaca")).toBeVisible();
      await expect.poll(() => asked.some((path) => path.endsWith("/push/zone"))).toBe(true);
      const before = asked.length;
      const banners = [
        ["refused", "connected", 3, 1006, "Server refused the live connection", 2],
        ["capacity", "connected", 3, 4008, "Server connection limit reached", 2],
        ["unreachable", "unreachable", 0, null, "Connection lost — reconnecting…", 1],
        ["forbidden", "forbidden", 0, null, "VPN required — reconnect Tailscale", 1],
      ] as const;
      for (const [name, vpnStatus, handshakeFailures, lastCloseCode, message, buttons] of banners) {
        connection.setState({ vpnStatus, handshakeFailures, lastCloseCode });
        await expect
          .poll(() => scene.host.querySelector('[role="status"]')?.textContent, { message: name })
          .toBe(message);
        const banner = scene.host.querySelector<HTMLElement>("[data-bk-keep-live]")!;
        expect(banner.querySelectorAll("button"), name).toHaveLength(buttons);
        expectNoOverflow(banner);
        await expectNoAxeViolations(banner, {}, name);
        root.stores.ui.setState({ settingsPanelOpen: false, settingsTarget: null });
        await userEvent.click(page.getByRole("button", { name: "Connection details" }));
        const { settingsPanelOpen, settingsTab, settingsTarget } = root.stores.ui.getState();
        expect({ settingsPanelOpen, settingsTab, settingsTarget }, name).toEqual({
          settingsPanelOpen: true,
          settingsTab: "devices",
          settingsTarget: "connection",
        });
      }
      expect(reconnect, "Details never reconnects").not.toHaveBeenCalled();
      expect(asked.slice(before), "Details sends nothing").toEqual([]);
    });

for (const width of [320, 1280])
  for (const theme of ["dark", "light"] as const)
    test(`both report buttons review the exact text first at ${width} ${theme}`, async () => {
      await sizeViewport(width, 800);
      setDocumentTheme(theme);
      const scene = diagnostics(status({ release: "0.41.2", sourceCommit: COMMIT, path: SECRET }));
      const log = connectionLogOf(scene.root);
      settled(log);
      lost(log);
      settled(log);
      await expect.element(page.getByText("· host 0.41.2")).toBeVisible();
      const copied: string[] = [];
      const clipboard = vi
        .spyOn(navigator.clipboard, "writeText")
        .mockImplementation(async (value) => void copied.push(value));
      const files: Blob[] = [];
      const save = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
        files.push(blob as Blob);
        return "#saved";
      });
      const names: string[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        names.push(this.download);
      });
      const before = scene.asked.length;
      const sheet = () => document.querySelector<HTMLDialogElement>("[data-connection-report]")!;
      const field = () => sheet().querySelector("textarea")!;
      const press = (name: string) =>
        userEvent.click(page.elementLocator(sheet()).getByRole("button", { name, exact: true }));

      for (const name of ["Copy report", "Download report"]) {
        const opener = page.getByRole("button", { name, exact: true });
        await userEvent.click(opener);
        await expect.element(page.getByText("Nothing leaves until you choose.")).toBeVisible();
        expect([copied.length, files.length], `${name} exports nothing itself`).toEqual([0, 0]);
        const reviewed = field().value;
        expect(reviewed).toContain("\n  live connection   open\n");
        expect(reviewed).toContain("host 0.41.2 a1b2c3d\n");
        expect(reviewed).not.toContain(SECRET);
        expect(field().readOnly).toBe(true);
        expectNoOverflow(sheet());
        await expectNoAxeViolations(sheet(), {}, name);

        // The connection moves on under the sheet; the reviewed text does not.
        lost(log);
        await expect
          .poll(() => scene.host.querySelector('[data-connection-row="live"]')!.textContent)
          .toContain("closed");
        expect(field().value).toBe(reviewed);
        await press("Copy");
        await expect.element(page.getByText("Report copied")).toBeVisible();
        await press("Download .txt");
        await expect
          .element(page.getByText(/^Report saved as brain-connection-\d{4}-\d\d-\d\d\.txt$/))
          .toBeVisible();
        expect(copied, "the clipboard got the reviewed text").toEqual([reviewed]);
        expect(await files[0]!.text(), "the file holds the reviewed text").toBe(reviewed);
        expect(names[0]).toMatch(/^brain-connection-\d{4}-\d\d-\d\d\.txt$/);

        // Refusals say what to do instead.
        clipboard.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
        await press("Copy");
        await expect
          .element(page.getByText("Couldn't copy · select the text above and copy it"))
          .toBeVisible();
        expect(document.activeElement).toBe(field());
        expect([field().selectionStart, field().selectionEnd]).toEqual([0, reviewed.length]);
        save.mockImplementationOnce(() => {
          throw new Error("No room");
        });
        await press("Download .txt");
        await expect
          .element(page.getByText("Couldn't save the file · use Copy instead"))
          .toBeVisible();

        for (let i = 0; i < 8; i++) {
          await userEvent.tab();
          expect(sheet().contains(document.activeElement), "focus stays in the sheet").toBe(true);
        }
        await userEvent.keyboard("{Escape}");
        await expect.poll(sheet).toBeNull();
        await expect.poll(() => document.activeElement).toBe(opener.element());
        copied.length = files.length = names.length = 0;
        settled(log);
      }
      expect(scene.asked.slice(before), "the report asks for nothing").toEqual([]);
    });
