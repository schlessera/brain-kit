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
import { conversationProfileSchema, serverHelloSchema } from "@schlessera/brain-ui-sdk/schemas";

import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { registerBuiltinRenderers } from "../../src/components/chat/renderers/index.js";
import { Composer } from "../../src/components/chat/composer.js";
import { ConnectionGate } from "../../src/components/connectivity/connection-gate.js";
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
import { OWNED, probeScope, touchFloor } from "./hit-reach.js";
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

const statusAnswer = (answer: CapabilityReport | null) =>
  Response.json({
    healthy: true,
    runtime: { boot: [] },
    ...(answer ? { capabilityReport: answer } : {}),
  });

/** A server that offers a live conversation with a made-up voice service. */
const VOICE_HELLO = serverHelloSchema.parse({
  type: "server_hello",
  protocolRev: 5,
  principalKey: "odysseus-principal",
  capabilities: { liveConversation: true, conversationPause: true },
  conversationProfile: conversationProfileSchema.parse({
    providerId: "gpt-live",
    capabilities: {
      nonblockingWork: "supported",
      manualEndpoint: "supported",
      finalTranscript: "unproven",
      remoteOutputCancelAck: "unproven",
      exactPermissionSpeech: "unproven",
      echoIsolatedInput: "unproven",
      outputWordAlignment: "unproven",
    },
    disclosure: {
      voiceService: "Odysseus voice fixture",
      destinations: ["Audio and transcripts: fictional fixture. Retention: unknown."],
    },
  }),
});

/** The routes a test answers itself, by path. Whatever it leaves out answers as `shell` does. */
type Routes = Record<string, () => Response | Promise<Response>>;

async function shell(
  width: number,
  answer: CapabilityReport | null,
  {
    theme = "dark",
    text = 100,
    routes = {},
  }: { theme?: "dark" | "light"; text?: number; routes?: Routes } = {},
) {
  vi.stubGlobal("WebSocket", FixtureSocket);
  await sizeViewport(width, 800);
  setDocumentTheme(theme);
  document.documentElement.style.fontSize = text === 100 ? "" : `${text}%`;
  onTestFinished(() => void document.documentElement.style.removeProperty("font-size"));
  const root = createTestRoot({
    request: async (url) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      if (routes[path]) return routes[path]();
      if (path === "/api/status") return statusAnswer(answer);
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
  // The gate asks who is signed in, as in the app, for a test that says so.
  view.render(
    routes["/api/vpn-check"] ? (
      <ConnectionGate>
        <Shell />
      </ConnectionGate>
    ) : (
      <Shell />
    ),
  );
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

/** Nothing of System is cut off or scrolls sideways, and only its pane scrolls. */
function expectSystemFits(host: HTMLElement, name: string): HTMLElement {
  const pane = host.querySelector<HTMLElement>("[data-system-pane]")!;
  expect(pane.scrollWidth, `${name}: no sideways scroll`).toBeLessThanOrEqual(pane.clientWidth + 1);
  for (let up = pane.parentElement; up && up !== host; up = up.parentElement)
    expect(
      up.scrollHeight - up.clientHeight,
      `${name}: only the pane scrolls, not ${up.className}`,
    ).toBeLessThanOrEqual(1);
  const edge = pane.getBoundingClientRect().right;
  for (const cell of pane.querySelectorAll(
    "[data-fact], [data-capability], [data-limit], [data-system-check], p, h2, h3",
  ))
    expect(cell.getBoundingClientRect().right, `${name}: ${cell.textContent}`).toBeLessThanOrEqual(
      edge + 1,
    );
  return pane;
}

for (const { width, theme, text } of PRESENTATIONS)
  test(`System fits and reads at ${width} ${theme} ${text}% in every reported state`, async () => {
    for (const [name, answer] of Object.entries(REPORTS)) {
      const { host, ui } = await shell(width, answer, { theme, text });
      ui.getState().openSettings("system");
      await expect
        .poll(() => host.querySelectorAll("[data-capability-row]").length, { message: name })
        .toBe(16);
      const pane = expectSystemFits(host, name);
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

/** A name no line break helps with, on a row whose availability the server could not tell. */
const LONG = "Undo what the crew changed in the Laestrygonian-harbour-provisions-archive";
/**
 * Every kind of fact that is not a pass, beside ones that are: an availability
 * nobody could tell, a protection only configured, and a row an older server
 * sends without protection or evidence.
 */
const unsure = (): CapabilityReport => {
  const answer = report("localTrusted", {
    undo: { label: LONG, availability: "unknown", reason: "probe_failed", remedy: "check_again" },
    network_control: {
      availability: "available",
      guarantee: { strength: "configured", scope: "each task" },
    },
  });
  const { guarantee: _guarantee, evidence: _evidence, ...older } = answer.capabilities[0]!;
  answer.capabilities[0] = older as (typeof answer.capabilities)[number];
  return answer;
};
/** The words of one fact as a person sees them, hidden labels left out. */
const fact = (host: HTMLElement, id: string, name: string) =>
  host.querySelector<HTMLElement>(`[data-capability-row="${id}"] [data-fact="${name}"]`)!.innerText;
const ink = (host: HTMLElement, id: string, name: string) =>
  getComputedStyle(
    host.querySelector(
      `[data-capability-row="${id}"] [data-fact="${name}"] > span:not([class*="hidden"])`,
    )!,
  ).color;
const checkButton = (host: HTMLElement) =>
  host.querySelector<HTMLElement>("[data-system-check] [role=button], [data-system-check] button")!;
/** Opens System the way the owner does, from the chip or the rail's notice. */
async function openFromLimited(host: HTMLElement) {
  const limited = () => chip(host) ?? host.querySelector<HTMLElement>("[data-rail-notice]");
  await expect.poll(limited).not.toBeNull();
  await userEvent.click(limited()!);
  await expect.poll(() => document.activeElement).toBe(heading().element());
}
/** Tab, and nothing else, reaches `target`. */
async function tabTo(target: () => Element | null, name: string) {
  for (let presses = 0; presses < 40 && document.activeElement !== target(); presses++)
    await userEvent.keyboard("{Tab}");
  expect(document.activeElement, `${name} is reached with Tab`).toBe(target());
}
/** The notice is whole on a screen this wide, and reads to a screen reader. */
async function expectNoticeFits(notice: HTMLElement, width: number, id: string) {
  notice.scrollIntoView({ block: "center" });
  const { left, right } = notice.getBoundingClientRect();
  expect(left, id).toBeGreaterThanOrEqual(0);
  expect(right, id).toBeLessThanOrEqual(width + 1);
  expect(notice.scrollWidth, id).toBeLessThanOrEqual(notice.clientWidth + 1);
  await expectNoAxeViolations(notice, {}, id);
}
/** Every announcement System makes from now on, in order. */
function announcements(host: HTMLElement): string[] {
  const live = host.querySelector("[data-system-pane] > [role=status]")!;
  const said: string[] = [];
  const watch = new MutationObserver(() => {
    if (live.textContent) said.push(live.textContent);
  });
  watch.observe(live, { childList: true, characterData: true, subtree: true });
  onTestFinished(() => watch.disconnect());
  return said;
}
/** A server's status answers, each one given when the test says. */
function heldStatus(first: CapabilityReport) {
  let answer: () => Response | Promise<Response> = () => statusAnswer(first);
  const server = {
    checks: 0,
    answers(next: typeof answer) {
      answer = next;
    },
    /** The next status read waits for what is returned here. */
    holds() {
      const held = Promise.withResolvers<Response>();
      // A copy each: one read of the status may be shared by several callers.
      answer = async () => (await held.promise).clone();
      return held;
    },
    routes: {
      "/api/status": () => answer(),
      "/api/status/worker-host": () => {
        server.checks++;
        return Response.json({});
      },
    } as Routes,
  };
  return server;
}
/** What a failed read carries, none of which a page may show. */
const RAW = "connect ECONNREFUSED /run/ithaca/private.sock";
const TIME = String.raw`[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}`;
const inView = (el: HTMLElement) => {
  const { top, bottom } = el.getBoundingClientRect();
  return top >= 0 && bottom <= innerHeight;
};

for (const { width, theme, text } of PRESENTATIONS)
  test(`Check again by keyboard at ${width} ${theme} ${text}%: progress, a failure that ages every fact, and a recovery`, async () => {
    const server = heldStatus(unsure());
    const { host } = await shell(width, null, { theme, text, routes: server.routes });
    await openFromLimited(host);
    await expect.poll(() => host.querySelectorAll("[data-capability-row]").length).toBe(16);

    // Unknown, configured and missing facts read as themselves, never as the pass beside them.
    expect(fact(host, "undo", "availability"), "UNKNOWN_STAYS_UNKNOWN").toMatch(
      /^(Availability: )?Unknown\n/u,
    );
    expect(ink(host, "undo", "availability"), "UNKNOWN_LOOKS_LIKE_NO_PASS").not.toBe(
      ink(host, "agent_turns", "availability"),
    );
    expect(fact(host, "agent_turns", "availability")).toMatch(/^(Availability: )?Available$/u);
    expect(fact(host, "network_control", "protection"), "CONFIGURED_STAYS_CONFIGURED").toMatch(
      /^(Protection: )?Configured, not checked/u,
    );
    expect(fact(host, "browse", "protection"), "MISSING_STAYS_UNKNOWN").toMatch(
      /^(Protection: )?Unknown$/u,
    );
    expect(fact(host, "browse", "evidence")).toMatch(/^(Evidence: )?never checked$/u);
    const evidence = () =>
      [...host.querySelectorAll<HTMLElement>('[data-fact="evidence"], [data-limit]')]
        .filter((el) => !el.closest('[data-capability-row="browse"]'))
        .map((el) => el.innerText);
    expect(evidence().filter((words) => words.includes("stale"))).toEqual([]);
    expectSystemFits(host, "unsure facts");

    const said = announcements(host);
    const button = checkButton(host);
    expect(button.innerText).toBe("Check again");
    await tabTo(() => checkButton(host), "Check again");

    // While it runs: said on the button, which keeps focus and asks once, with the old facts in view.
    let held = server.holds();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => checkButton(host).innerText).toBe("Checking…");
    const running = (name: string) => {
      expect(document.activeElement, `${name}: keeps its focus`).toBe(checkButton(host));
      expect(checkButton(host).getAttribute("aria-disabled"), name).toBe("true");
      expect(checkButton(host).tabIndex, `${name}: RUNNING_STAYS_IN_THE_TAB_ORDER`).toBe(0);
      expect(checkButton(host).closest("[aria-busy]")!.getAttribute("aria-busy"), name).toBe(
        "true",
      );
      const pane = expectSystemFits(host, name);
      expect(pane.innerText, name).toMatch(
        new RegExp(`Showing results from ${TIME} while checking\\.`, "u"),
      );
      expect(fact(host, "undo", "availability"), name).toContain("Unknown");
      return pane;
    };
    await expectNoAxeViolations(running("checking"), {}, "checking");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => server.checks).toBe(1);

    // It fails: every fact is stale with the time it dates from, and trying again is where focus is.
    const failed = async (name: string, reason: string) => {
      await expect.poll(() => checkButton(host).innerText, { message: name }).toBe("Try again");
      const words = `Couldn't check: ${reason}. Showing results from `;
      await expect.poll(() => said.at(-1), { message: name }).toContain(words);
      const pane = expectSystemFits(host, name);
      expect(pane.innerText, name).toMatch(new RegExp(`${words}${TIME}\\.`, "u"));
      expect(document.body.innerText, `${name}: RAW_ERROR_STAYS_OUT`).not.toContain("private");
      const old = evidence();
      expect(old.length, name).toBeGreaterThan(15);
      for (const one of old)
        expect(one, `${name}: FAILED_CHECK_AGES_EVERY_FACT`).toMatch(
          new RegExp(`stale · as of ${TIME}$`, "u"),
        );
      expect(fact(host, "undo", "availability"), name).toContain("Unknown");
      expect(document.activeElement, `${name}: keeps its focus`).toBe(checkButton(host));
      expect(inView(checkButton(host)), `${name}: Try again stays in view`).toBe(true);
      expect(touchFloor(checkButton(host)), `${name}: Try again`).toBe("met");
      await expectNoAxeViolations(pane, {}, name);
    };
    held.reject(new TypeError(RAW));
    await failed("a failed check", "the server can't be reached");
    // The same failure once more is said once more.
    held = server.holds();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => checkButton(host).innerText).toBe("Checking…");
    running("checking after a failure");
    held.reject(new TypeError(RAW));
    await failed("the same failure again", "the server can't be reached");
    expect(said, "EACH_FAILURE_IS_SAID").toHaveLength(2);
    server.answers(() => Response.json({ error: RAW }, { status: 500 }));
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => said.length).toBe(3);
    await failed("a server error", "the server could not finish the check");

    // Away from System the limitation carries its age too, and Back keeps the old facts.
    await userEvent.click(back());
    const limited = () => chip(host) ?? host.querySelector<HTMLElement>("[data-rail-notice]");
    await expect.poll(() => document.activeElement).toBe(limited());
    expect(limited()!.getAttribute("aria-label"), "OLD_LIMITED_SAYS_ITS_AGE").toMatch(
      new RegExp(`^Limited: 6 features or protections reduced as of ${TIME}\\. Opens System\\.$`),
    );
    await openFromLimited(host);
    expect(evidence().every((words) => words.includes("stale"))).toBe(true);
    const after = announcements(host);

    // It recovers: the new report replaces all of it, and says how much changed.
    server.answers(() =>
      statusAnswer(
        report(
          "localTrusted",
          {
            undo: { availability: "available", reason: undefined, remedy: undefined },
          },
          { generation: 2 },
        ),
      ),
    );
    await tabTo(() => checkButton(host), "Try again");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => checkButton(host).innerText).toBe("Check again");
    await expect.poll(() => after).toEqual(["Check finished. 3 results changed."]);
    expect(document.activeElement, "a recovery keeps its focus").toBe(checkButton(host));
    const pane = expectSystemFits(host, "recovered");
    expect(pane.innerText).not.toMatch(/stale|Couldn't check/u);
    expect(pane.innerText, "OLD_FACTS_ARE_REPLACED").not.toContain("Laestrygonian");
    expect(fact(host, "undo", "availability")).toMatch(/^(Availability: )?Available$/u);
    expect(fact(host, "browse", "protection")).toMatch(/^(Protection: )?Enforced by the app/u);
    expect(fact(host, "network_control", "protection")).toMatch(/^(Protection: )?No protection/u);
    await userEvent.click(back());
    await expect.poll(() => document.activeElement).toBe(limited());
    expect(limited()!.getAttribute("aria-label")).not.toContain("as of");
  });

for (const { width, theme, text } of [
  { width: 320, theme: "light", text: 200 },
  { width: 1280, theme: "dark", text: 100 },
] as const) {
  test(`a first report that can't be read at ${width} ${theme} ${text}%: said, tried again by keyboard, then shown`, async () => {
    const server = heldStatus(unsure());
    const first = server.holds();
    const { host, ui } = await shell(width, null, { theme, text, routes: server.routes });
    ui.getState().openSettings("system");
    await expect
      .poll(() => host.querySelector("[data-system-pane] [aria-busy=true]"))
      .not.toBeNull();
    expectSystemFits(host, "the first report on its way");
    first.reject(new TypeError(RAW));
    const alert = () => host.querySelector<HTMLElement>("[data-system-pane] [role=alert]");
    await expect
      .poll(() => alert()?.innerText)
      .toContain("Couldn't read this brain's report: the server can't be reached.");
    const pane = expectSystemFits(host, "no report yet");
    expect(pane.innerText).not.toContain("private");
    expect(host.querySelector("[data-capability-row], [data-limited-chip], [data-rail-notice]"))
      // Nothing was reported, so nothing is said to be limited or supported.
      .toBeNull();
    await expectNoAxeViolations(pane, {}, "no report yet");
    const said = announcements(host);
    const retry = () => alert()?.querySelector<HTMLElement>("button, [role=button]") ?? null;
    expect(touchFloor(retry()!)).toBe("met");
    await tabTo(retry, "Try again");
    const held = server.holds();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => retry()?.innerText).toBe("Checking…");
    expect(document.activeElement, "RETRY_KEEPS_ITS_FOCUS").toBe(retry());
    expect(retry()!.tabIndex, "RETRY_STAYS_IN_THE_TAB_ORDER").toBe(0);
    expect(retry()!.closest('[aria-busy="true"]'), "RETRY_SAYS_IT_RUNS").not.toBeNull();
    held.reject(new TypeError(RAW));
    await expect.poll(() => retry()?.innerText).toBe("Try again");
    await expect
      .poll(() => said, { message: "A_SECOND_FAILURE_IS_SAID" })
      .toEqual(["Couldn't check: the server can't be reached."]);
    server.answers(() => statusAnswer(unsure()));
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => host.querySelectorAll("[data-capability-row]").length).toBe(16);
    expect(alert()).toBeNull();
    // The button left with the failure: focus goes to the start of what replaced it.
    await expect
      .poll(() => document.activeElement, { message: "RECOVERY_KEEPS_A_PLACE" })
      .toBe(heading().element());
    await expect.poll(() => said.at(-1)).toContain("Check finished.");
  });

  test(`another account at ${width} ${theme} ${text}% sees nothing of the one before it, not even from an answer on its way`, async () => {
    const accounts = { now: "penelope-ithaca" };
    const server = heldStatus(unsure());
    const { host, root } = await shell(width, null, {
      theme,
      text,
      routes: {
        ...server.routes,
        "/api/vpn-check": () => Response.json({ accountKey: accounts.now }),
      },
    });
    await openFromLimited(host);
    await expect.poll(() => host.querySelectorAll("[data-capability-row]").length).toBe(16);
    await tabTo(() => checkButton(host), "Check again");
    const before = server.holds();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => checkButton(host)?.innerText).toBe("Checking…");
    await expect.poll(() => server.checks).toBe(1);
    // The check's own read of the report is on its way before the account changes.
    await frame();
    const after = server.holds();
    accounts.now = "telemachus-ithaca";
    // The gate asks again who is signed in, as it does every few seconds.
    root.recheckVpn();
    const shown = () => ({
      rows: host.querySelectorAll("[data-capability-row], [data-limit]").length,
      limited: host.querySelectorAll(
        "[data-limited-chip], [data-rail-notice], [data-limited-tag], [data-system-mode]",
      ).length,
      words: /Laestrygonian|trusted for this repository|stale/u.test(document.body.innerText),
    });
    const NOTHING = { rows: 0, limited: 0, words: false };
    await expect.poll(shown, { message: "ACCOUNT_CLEARS" }).toEqual(NOTHING);
    expect(checkButton(host)).toBeNull();
    await expect
      .poll(() => document.activeElement, { message: "ACCOUNT_CHANGE_KEEPS_A_PLACE" })
      .toBe(heading().element());
    before.resolve(statusAnswer(unsure()));
    for (let frames = 0; frames < 10; frames++) {
      await frame();
      expect(shown(), "OLD_ACCOUNT_ANSWER_DROPPED").toEqual(NOTHING);
    }
    const pane = expectSystemFits(host, "between accounts");
    await expectNoAxeViolations(pane, {}, "between accounts");
    const theirs = {
      ...notLimited(),
      identity: { ...notLimited().identity, account: "account-telemachus" },
    };
    after.resolve(statusAnswer(theirs));
    await expect.poll(() => host.querySelectorAll("[data-capability-row]").length).toBe(16);
    expect(shown()).toMatchObject({ limited: 1, words: false });
    expect(host.querySelector("[data-system-mode]")!.getAttribute("data-system-mode")).toBe(
      "hosted",
    );
    // The page works for them: their own check runs and ends.
    server.answers(() => statusAnswer({ ...theirs, generation: 2 }));
    const said = announcements(host);
    await tabTo(() => checkButton(host), "Check again");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => said).toEqual(["Check finished. No changes."]);
  });

  test(`a sign-in that ends at ${width} ${theme} ${text}% takes the report with it, and a late answer brings none of it back`, async () => {
    const server = heldStatus(unsure());
    let signedIn = true;
    const { host, root } = await shell(width, null, {
      theme,
      text,
      routes: {
        ...server.routes,
        "/api/vpn-check": () =>
          signedIn
            ? Response.json({ accountKey: "penelope-ithaca" })
            : new Response(null, { status: 401 }),
        "/api/auth/methods": () => Response.json({ password: true, passkey: false }),
      },
    });
    await openFromLimited(host);
    await expect.poll(() => host.querySelectorAll("[data-capability-row]").length).toBe(16);
    await tabTo(() => checkButton(host), "Check again");
    const before = server.holds();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => server.checks).toBe(1);
    await frame();
    signedIn = false;
    root.recheckVpn();
    await expect.element(page.getByText("Your sign-in has expired")).toBeVisible();
    const gone = () =>
      host.querySelector(
        "[data-system-pane], [data-capability-row], [data-limited-chip], [data-rail-notice]",
      ) === null && !document.body.innerText.includes("Laestrygonian");
    expect(gone(), "SIGN_OUT_CLEARS").toBe(true);
    before.resolve(statusAnswer(unsure()));
    for (let frames = 0; frames < 10; frames++) {
      await frame();
      expect(gone(), "SIGNED_OUT_ANSWER_DROPPED").toBe(true);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  });
}

test("a server from before the report says only that, at 320 and 200%", async () => {
  const { host, ui } = await shell(320, null, { theme: "light", text: 200 });
  ui.getState().openSettings("system");
  await expect.element(page.getByText(/doesn't report its capabilities/u)).toBeVisible();
  const pane = expectSystemFits(host, "no report");
  expect(pane.innerText).toContain("their protections are unknown");
  expect(pane.innerText, "NO_REPORT_IS_NO_PASS").not.toMatch(/Available|Enforced/u);
  expect(host.querySelector("[data-limited-chip], [data-limited-tag], table")).toBeNull();
  await expectNoAxeViolations(pane, {}, "no report");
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

test("the Sessions drawer at 320 fits the chip, an unfinished deletion and Close, and each works", async () => {
  const { root, host, ui } = await shell(320, report("localTrusted"));
  await expect.poll(() => chip(host)).not.toBeNull();
  root.stores.deletions.setState({
    principal: "odysseus",
    operations: [
      {
        operationId: "00000000-0000-4000-8000-000000000001",
        target: { sessionId: "winds-of-aeolus" },
        expected: { backendId: null, generation: 1 },
        requestedAt: Date.parse("2026-07-12T08:00:00.000Z"),
        device: "this device",
      },
    ],
  });
  const LIMITED = "Limited: 6 features or protections reduced. Opens System.";
  const DELETION = "Chat deletion: Deletion unconfirmed. Details.";
  const NAMES = [LIMITED, DELETION, "Close Sessions"];
  const HEADER = '[data-panel="Sessions"] .bk-overlay-header';
  const header = () => host.querySelector<HTMLElement>(HEADER)!;
  const control = (name: string) =>
    host.querySelector<HTMLElement>(`${HEADER} button[aria-label="${name}"]`);
  const whole = (name: string) => {
    expect(header().querySelectorAll("h2"), `${name}: ONE_TITLE`).toHaveLength(1);
    expect(header().querySelector("h2")!.innerText, `${name}: TITLE_STAYS`).toBe("Sessions");
    for (const one of NAMES) expect(visible(control(one)), `${name}: ${one}`).toBe(true);
  };
  const tab = page.getByRole("tab", { name: "Sessions", exact: true });
  const open = async () => {
    await userEvent.click(tab);
    await expect.poll(() => visible(control(LIMITED)), { message: "the drawer opens" }).toBe(true);
    // It slides in; where it comes to rest is what is measured and pressed.
    const surface = header().closest(".bk-overlay-surface")!;
    await Promise.all(surface.getAnimations().map((slide) => slide.finished));
    whole("open");
  };
  await open();

  const row = header().getBoundingClientRect();
  expect(row.left, "HEADER_ON_SCREEN").toBeGreaterThanOrEqual(0);
  expect(row.right, "HEADER_ON_SCREEN").toBeLessThanOrEqual(320);
  expect(header().scrollWidth, "HEADER_FITS").toBeLessThanOrEqual(header().clientWidth);
  const title = header().querySelector("h2")!;
  const words = document.createRange();
  words.selectNodeContents(title);
  expect(words.getClientRects(), "TITLE_ON_ONE_LINE").toHaveLength(1);
  // Left to right, none over the one before it, and all inside the header.
  let edge = words.getBoundingClientRect().right;
  for (const name of NAMES) {
    const box = control(name)!.getBoundingClientRect();
    expect(box.left, `CLEAR_OF_ITS_NEIGHBOUR: ${name}`).toBeGreaterThanOrEqual(edge - 0.5);
    expect(box.right, `INSIDE_THE_HEADER: ${name}`).toBeLessThanOrEqual(row.right);
    expect(box.top, `INSIDE_THE_HEADER: ${name}`).toBeGreaterThanOrEqual(row.top);
    expect(box.bottom, `INSIDE_THE_HEADER: ${name}`).toBeLessThanOrEqual(row.bottom);
    expect(touchFloor(control(name)!), name).toBe("met");
    edge = box.right;
  }
  expect(probeScope(header()), "EACH_OWNS_ITS_REACH").toEqual(
    NAMES.map((name) => ({ name: `button "${name}"`, owners: OWNED })),
  );

  // Close closes, and gives focus back to what opened the drawer.
  await userEvent.click(control("Close Sessions")!);
  await expect.poll(() => ui.getState().sessionPanelOpen).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "CLOSE_RETURNS_FOCUS" })
    .toBe(tab.element());

  // The status opens its details, and Escape comes back to it in the same drawer.
  await open();
  await userEvent.click(control(DELETION)!);
  await expect
    .poll(() => document.activeElement?.textContent, { message: "DETAILS_OPEN" })
    .toBe("Chat deletion");
  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => document.activeElement, { message: "DETAILS_RETURN_FOCUS" })
    .toBe(control(DELETION));
  expect(document.querySelector("[data-status-details]")).toBeNull();
  whole("after the details");

  // The chip opens System, and Back comes back to it, still beside the status and Close.
  await userEvent.click(control(LIMITED)!);
  await expect
    .poll(() => document.activeElement, { message: "CHIP_OPENS_SYSTEM" })
    .toBe(heading().element());
  await userEvent.click(back());
  await expect
    .poll(() => control(LIMITED) !== null && document.activeElement === control(LIMITED), {
      message: "BACK_RETURNS_TO_THE_CHIP",
    })
    .toBe(true);
  whole("after System");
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

for (const { width, theme, text } of [
  { width: 320, theme: "light", text: 200 },
  { width: 1280, theme: "dark", text: 100 },
] as const)
  test(`a refused worktree and Undo say why beside them at ${width} ${theme} ${text}%, and Details returns to each`, async () => {
    const { host, root } = await shell(width, report("localTrusted"), { theme, text });
    registerBuiltinRenderers(root.renderers);
    const sessionId = "odysseus-ogygia",
      turnId = "raft";
    root.stores.chat.getState().setActiveSession(sessionId);
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId,
      messages: [
        { role: "user", content: "Build the raft in its own worktree.", toolCalls: [] },
        {
          role: "assistant",
          content: "",
          turnId,
          toolCalls: [
            {
              id: "raft-worktree",
              name: "mcp__brain-ui__reference_worktree",
              input: {},
              output: "Managed worktrees are not available.",
              isError: true,
            },
          ],
          parts: [{ kind: "tool", toolIndex: 0 }],
        },
      ],
    });
    root.connection.handleServerMessage({ type: "status", sessionId, status: "idle" });
    // Each step opens only what is closed: Back remounts the chat, which folds the tools again.
    const openRows = async () => {
      const call = () => host.querySelector<HTMLElement>("[data-tool-call='raft-worktree'] button");
      await expect.poll(() => host.querySelector("[data-turn-journal]")).not.toBeNull();
      const seen = (each: Element | null) => !!each?.checkVisibility({ visibilityProperty: true });
      if (!seen(call()))
        await userEvent.click(
          [...host.querySelectorAll("button")].find((each) =>
            each.textContent.startsWith("1 step"),
          )!,
        );
      await expect.poll(() => seen(call())).toBe(true);
      if (!host.querySelector('[data-capability-notice="managed_worktrees"]'))
        await userEvent.click(call()!);
      const facts = host.querySelector<HTMLElement>(
        "[data-turn-journal] [role=button][aria-expanded=false]",
      );
      if (facts) await userEvent.click(facts);
    };
    await openRows();
    for (const [id, words, label] of [
      [
        "managed_worktrees",
        "Managed worktrees aren't available here.",
        "Details: Use managed worktrees",
      ],
      ["undo", "Undo isn't available here.", "Details: Undo agent changes"],
    ] as const) {
      const notice = () => host.querySelector<HTMLElement>(`[data-capability-notice="${id}"]`);
      await expect.poll(notice, { message: id }).not.toBeNull();
      expect(notice()!.innerText).toContain(words);
      await expectNoticeFits(notice()!, width, id);
      const details = page.getByRole("button", { name: label, exact: true });
      (details.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect
        .poll(() => (document.activeElement as HTMLElement | null)?.dataset.capability)
        .toBe(id);
      expect(inView(document.activeElement as HTMLElement), `${id}: its row is in view`).toBe(true);
      await userEvent.click(back());
      await expect
        .poll(() => (document.activeElement as HTMLElement | null)?.ariaLabel, {
          message: `${id}: Back returns to it`,
        })
        .toBe(label);
      await openRows();
    }
  });

for (const { width, theme, text } of [
  { width: 320, theme: "light", text: 200 },
  { width: 1280, theme: "dark", text: 100 },
] as const)
  test(`voice says it can't start tasks here at ${width} ${theme} ${text}%, starts nothing, and Details returns`, async () => {
    const { host, root } = await shell(width, report("localPreTrust"), { theme, text });
    root.connection.handleServerMessage(VOICE_HELLO);
    await expect
      .poll(() => page.getByRole("button", { name: "Talk live…", exact: true }).query())
      .not.toBeNull();
    (
      page.getByRole("button", { name: "Talk live…", exact: true }).element() as HTMLElement
    ).focus();
    await userEvent.keyboard("{Enter}");
    const notice = () =>
      host.querySelector<HTMLElement>('[data-start-card] [data-capability-notice="voice_tasks"]');
    await expect.poll(notice).not.toBeNull();
    expect(notice()!.innerText).toContain("Voice can't start tasks here.");
    await expectNoticeFits(notice()!, width, "voice_tasks");
    const details = page.getByRole("button", {
      name: "Details: Ask for work in a live conversation",
      exact: true,
    });
    const label = details.element().getAttribute("aria-label");
    (details.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .poll(() => (document.activeElement as HTMLElement | null)?.dataset.capability)
      .toBe("voice_tasks");
    await userEvent.click(back());
    await expect
      .poll(() => document.activeElement?.getAttribute("aria-label"), { message: "Back returns" })
      .toBe(label);
    expect(root.connection.conversation.state.getState().capture).toBe("idle");
  });

test("a link to a row this report lacks lands on the heading and says so, at 320 and 200%", async () => {
  const { host, ui } = await shell(320, report("localTrusted"), { theme: "light", text: 200 });
  await expect.poll(() => chip(host)).not.toBeNull();
  // No control names a row this server lacks; an older server's report can.
  ui.getState().openSystem("capability:sirens", "details:sirens:");
  await expect.poll(() => heading().query()).not.toBeNull();
  await expect.poll(() => document.activeElement).toBe(heading().query());
  await expect
    .poll(() => host.querySelector("[data-system-pane] > [role=status]")!.textContent)
    .toBe("That item isn't in this brain's report.");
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
