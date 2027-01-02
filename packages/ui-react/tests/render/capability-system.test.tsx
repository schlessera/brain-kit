// Settings › System, the LIMITED chip and the notices beside controls (#3139),
// all from one shared report, on roots whose transport is a stub. The reports
// are what the real server answered (`capability-reports.ts`).
import {
  registerCapabilitySystemDom,
  unregisterCapabilitySystemDom,
} from "./capability-system-dom.js";
registerCapabilitySystemDom();

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import type {
  CapabilityReport,
  SystemStatus,
  WorkerHostStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import { CapabilityNotice } from "../../src/components/capability/capability-notice.js";
import { LimitedChip } from "../../src/components/capability/limited-chip.js";
import { GENERIC_RENDERER } from "../../src/components/chat/renderers/generic.js";
import { referenceToolPack } from "../../src/components/chat/renderers/reference-tools.js";
import { SessionDrawer } from "../../src/components/chat/session-drawer.js";
import { WorkerHostNotice } from "../../src/components/chat/worker-host-notice.js";
import { SystemTab } from "../../src/components/settings/system-tab.js";
import { reportTime } from "../../src/lib/capability-copy.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { notLimited, report } from "../fixtures/capability-reports.js";

const roots: BrainUiRoot[] = [];
/** The chip is the phone's; the rail draws the same fact from 480px. */
const viewport = (width: number) =>
  (
    window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }
  ).happyDOM.setViewport({ width });
beforeEach(() => viewport(390));
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterCapabilitySystemDom);

const DOWN: WorkerHostStatus = {
  ordinary: {
    available: false,
    requirement: "bubblewrap is missing",
    checkedAt: "2026-07-12T08:00:00.000Z",
    trigger: "boot",
  },
};
type Answer = CapabilityReport | null | Error | Promise<CapabilityReport>;

/** Each status read takes the next answer; the last one repeats. */
function mount(ui: ReactNode, answers: Answer[], workerHost?: WorkerHostStatus) {
  const calls: string[] = [];
  let next = 0;
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(url, "https://ithaca.example").pathname;
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/status/worker-host") return Response.json(workerHost ?? {});
      if (path !== "/api/status") return Response.json({ error: "not_found" }, { status: 404 });
      const answer = await answers[Math.min(next++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return Response.json({
        healthy: true,
        runtime: { boot: [], ...(workerHost ? { workerHost } : {}) },
        ...(answer ? { capabilityReport: answer } : {}),
      } as unknown as SystemStatus);
    },
  });
  roots.push(root);
  const view = render(<BrainUiProvider root={root}>{ui}</BrainUiProvider>);
  return { root, view, calls };
}
const opened = () => act(async () => {});
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
const row = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-capability-row="${id}"]`)!;
const fact = (container: HTMLElement, id: string, name: string) =>
  row(container, id).querySelector(`[data-fact="${name}"]`)!.textContent;
const reread = (root: BrainUiRoot) =>
  act(async () => {
    root.stores.connection.setState((s) => ({ socketOpens: s.socketOpens + 1 }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

describe("System", () => {
  test("an untrusted local repository: mode, then features, protections and limits, each fact in its own words", async () => {
    const { view } = mount(<SystemTab active />, [report("localPreTrust")]);
    await waitFor(() => view.getByRole("heading", { name: "Mode" }));
    expect(view.getAllByRole("heading").map((node) => node.textContent)).toEqual([
      "System",
      "Mode",
      "What you can do",
      "Protections",
      "Resource limits",
    ]);
    const { container } = view;
    expect(container.textContent).toContain("Local · data only, not trusted yet");
    expect(fact(container, "browse", "availability")).toContain("Available");
    expect(fact(container, "agent_turns", "availability")).toContain("Not available");
    expect(fact(container, "agent_turns", "availability")).toContain(
      "Restart the server with this repository trusted.",
    );
    expect(fact(container, "unattended", "availability")).toContain("Turned off");
    expect(fact(container, "worker_isolation", "protection")).toContain("Enforced by the OS");
    expect(fact(container, "spending_limits", "protection")).toContain("Budget (estimate)");
    // The page changes nothing: its only control reads again.
    expect(view.getAllByRole("button").map((node) => node.textContent)).toEqual(["Check again"]);
    expect(view.queryByRole("switch")).toBeNull();
    expect(container.textContent).not.toMatch(/\bDEV\b/u);
  });

  test("a trusted local repository without OS controls: turns run, and what protects them is said to be missing", async () => {
    const { view } = mount(<SystemTab active />, [report("localTrusted")]);
    await waitFor(() => view.getByRole("heading", { name: "Protections" }));
    expect(fact(view.container, "agent_turns", "availability")).toContain("Available");
    expect(fact(view.container, "worker_isolation", "protection")).toContain("No protection");
    expect(
      within(row(view.container, "worker_isolation")).getByRole("link").getAttribute("href"),
    ).toContain("docs/local-development.md");
    expect(view.container.querySelector('[data-limit="memory"]')!.textContent).toContain(
      "No limit",
    );
    expect(view.container.querySelector('[data-limit="open_files"]')!.textContent).toContain(
      "65,536",
    );
  });

  test("the captured hosted report keeps application enforcement apart from the operating system's", async () => {
    const { view } = mount(<SystemTab active />, [report("hosted")]);
    await waitFor(() => view.getByRole("heading", { name: "Protections" }));
    expect(fact(view.container, "undo", "protection"), "APPLICATION_STAYS_APPLICATION").toContain(
      "Enforced by the app",
    );
    expect(fact(view.container, "worker_isolation", "protection")).toContain("Enforced by the OS");
    expect(
      within(row(view.container, "network_control")).getByRole("link").getAttribute("href"),
    ).toContain("docs/hosting/agent-workers.md");
  });

  test("a missing field, an unknown and a configured control are never shown as a pass", async () => {
    const base = report("hosted", {
      undo: { availability: "unknown", reason: "probe_failed", remedy: "check_again" },
      network_control: {
        availability: "available",
        guarantee: { strength: "configured", scope: "each task" },
      },
    });
    const { guarantee: _guarantee, evidence: _evidence, ...bare } = base.capabilities[0]!;
    base.capabilities[0] = bare as (typeof base.capabilities)[number];
    const { view } = mount(<SystemTab active />, [base]);
    await waitFor(() => view.getByRole("heading", { name: "Protections" }));
    expect(fact(view.container, "undo", "availability"), "UNKNOWN_STAYS_UNKNOWN").toStartWith(
      "Availability: Unknown",
    );
    expect(
      fact(view.container, "network_control", "protection"),
      "CONFIGURED_STAYS_CONFIGURED",
    ).toContain("Configured, not checked");
    expect(fact(view.container, "browse", "protection")).toBe("Protection: Unknown");
    expect(fact(view.container, "browse", "evidence")).toBe("Evidence: never checked");
  });

  test("a server without a report says so, and nothing is limited", async () => {
    const { view } = mount(
      <>
        <LimitedChip />
        <SystemTab active />
      </>,
      [null],
    );
    await waitFor(() => view.getByText(/doesn't report its capabilities/u));
    expect(view.container.querySelector("[data-limited-chip]")).toBeNull();
    expect(view.queryByRole("table")).toBeNull();
  });

  test("Check again keeps the old facts in view while it runs, then replaces all of them and says what changed", async () => {
    const answer = Promise.withResolvers<CapabilityReport>();
    const { view, calls } = mount(<SystemTab active />, [report("localTrusted"), answer.promise]);
    const button = await waitFor(() => view.getByRole("button", { name: "Check again" }));
    fireEvent.click(button);
    await settle();
    const running = view.getByRole("button", { name: "Checking…" });
    expect(running.getAttribute("aria-disabled")).toBe("true");
    expect(view.container.querySelector("[data-system-check]")!.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(view.container.textContent).toMatch(/Showing results from .+ while checking\./u);
    expect(fact(view.container, "undo", "availability")).toContain("Not available");
    fireEvent.click(running);
    await act(async () =>
      answer.resolve({
        ...notLimited(),
        generation: 2,
        identity: report("localTrusted").identity,
      }),
    );
    await waitFor(() => view.getByRole("button", { name: "Check again" }));
    expect(fact(view.container, "undo", "availability")).toContain("Available");
    expect(view.container.textContent).toContain("Hosted");
    expect(view.container.querySelector("[role=status]")!.textContent).toMatch(
      /^Check finished\. \d+ results changed\.$/u,
    );
    expect(calls).toEqual(["GET /api/status", "POST /api/status/worker-host", "GET /api/status"]);
  });

  test("a failed check marks every fact stale and offers another try, without the error's own text", async () => {
    const { view } = mount(<SystemTab active />, [
      report("localTrusted"),
      new Error("connect ECONNREFUSED /run/private.sock"),
      report("localTrusted"),
    ]);
    fireEvent.click(await waitFor(() => view.getByRole("button", { name: "Check again" })));
    const retry = await waitFor(() => view.getByRole("button", { name: "Try again" }));
    expect(view.container.textContent).toContain(
      "Couldn't check: the server can't be reached. Showing results from",
    );
    expect(view.container.textContent).not.toContain("private");
    const evidence = [...view.container.querySelectorAll('[data-fact="evidence"]')].map(
      (node) => node.textContent,
    );
    expect(new Set(evidence), "FAILED_CHECK_AGES_EVERY_FACT").toEqual(
      new Set([`Evidence: stale · as of ${reportTime("2026-07-12T08:00:00.000Z")}`]),
    );
    fireEvent.click(retry);
    await waitFor(() => view.getByRole("button", { name: "Check again" }));
    expect(fact(view.container, "undo", "evidence")).not.toContain("stale");
  });

  test("a link to a row this report does not have lands on the heading and says so", async () => {
    const { root, view } = mount(<SystemTab active />, [report("localTrusted")]);
    act(() => root.stores.ui.getState().openSystem("capability:sirens", "details:sirens:"));
    await waitFor(() => view.getByText("That item isn't in this brain's report."));
  });
});

describe("one report", () => {
  test("an older answer that arrives late and an older generation change nothing, and a restarted server's is taken", async () => {
    const late = Promise.withResolvers<CapabilityReport>();
    const newest = {
      ...report("localTrusted", { undo: { availability: "available" } }),
      generation: 5,
    };
    // The same server started again: another application identity, which counts from one.
    const restarted = {
      ...report("localTrusted"),
      identity: { ...newest.identity, app: "app-restarted" },
      generation: 1,
    };
    const { root, view, calls } = mount(<SystemTab active />, [
      late.promise,
      newest,
      { ...report("localTrusted"), generation: 4 },
      restarted,
    ]);
    await opened();
    await reread(root);
    await waitFor(() => row(view.container, "undo"));
    // The same generation, so only its age can tell it apart.
    await act(async () => late.resolve({ ...report("localTrusted"), generation: 5 }));
    await settle();
    expect(fact(view.container, "undo", "availability"), "LATE_ANSWER_DROPPED").toStartWith(
      "Availability: Available",
    );
    await reread(root);
    expect(fact(view.container, "undo", "availability"), "OLD_GENERATION_DROPPED").toStartWith(
      "Availability: Available",
    );
    expect(calls).toHaveLength(3);
    await reread(root);
    expect(calls).toHaveLength(4);
    expect(fact(view.container, "undo", "availability"), "RESTARTED_SERVER_ACCEPTED").toStartWith(
      "Availability: Not available",
    );
  });

  const both = (
    <>
      <LimitedChip />
      <SystemTab active />
    </>
  );
  const shown = (container: HTMLElement) => ({
    chip: container.querySelector("[data-limited-chip]") !== null,
    report: container.querySelector("[data-capability-row]") !== null,
  });

  test("signing out clears the report and the chip at once, and an answer from before never returns", async () => {
    const before = Promise.withResolvers<CapabilityReport>();
    const { root, view, calls } = mount(both, [report("localTrusted"), before.promise]);
    root.stores.connection.getState().setAccountKey("penelope");
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await settle();
    await act(async () => before.resolve(report("localTrusted")));
    await waitFor(() => expect(shown(view.container)).toEqual({ chip: true, report: true }));
    await act(async () => {
      await root.authLock.expire();
    });
    expect(shown(view.container), "EPOCH_CLEARS").toEqual({ chip: false, report: false });
  });

  test("another account never sees the one before it, not even from an answer already on its way", async () => {
    const before = Promise.withResolvers<CapabilityReport>(),
      after = Promise.withResolvers<CapabilityReport>();
    const { root, view } = mount(both, [report("localTrusted"), before.promise, after.promise]);
    await waitFor(() => expect(shown(view.container)).toEqual({ chip: true, report: true }));
    await reread(root);
    act(() => root.stores.connection.getState().setAccountKey("calypso"));
    expect(shown(view.container), "ACCOUNT_CLEARS").toEqual({ chip: false, report: false });
    await act(async () => before.resolve(report("localTrusted")));
    await settle();
    expect(shown(view.container), "OLD_ACCOUNT_ANSWER_DROPPED").toEqual({
      chip: false,
      report: false,
    });
    await act(async () => after.resolve(notLimited()));
    await waitFor(() => expect(shown(view.container)).toEqual({ chip: false, report: true }));
    expect(view.container.textContent).toContain("Hosted");
  });

  test("the chip says exactly what the server counted and opens System", async () => {
    const { root, view } = mount(<LimitedChip />, [report("localTrusted")]);
    const chip = await waitFor(() =>
      view.getByRole("button", {
        name: "Limited: 6 features or protections reduced. Opens System.",
      }),
    );
    fireEvent.click(chip);
    expect(root.stores.ui.getState()).toMatchObject({
      settingsPanelOpen: true,
      settingsTab: "system",
    });
  });

  test("the Sessions header keeps the chip beside an unfinished chat deletion", async () => {
    const drawer = <SessionDrawer open onClose={() => {}} onResume={() => {}} />;
    const { root, view } = mount(drawer, [report("localTrusted")]);
    const header = () => {
      const all = view.baseElement.querySelectorAll<HTMLElement>(".bk-overlay-header");
      expect(all, "ONE_HEADER").toHaveLength(1);
      return within(all[0]!);
    };
    await waitFor(() => header().getByRole("button", { name: /^Limited: / }));
    expect(header().queryByRole("button", { name: /Chat deletion/ })).toBeNull();
    act(() =>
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
      }),
    );
    expect(header().getByRole("heading", { name: "Sessions" })).toBeTruthy();
    expect(header().getByRole("button", { name: /Chat deletion/ })).toBeTruthy();
    expect(header().getByRole("button", { name: "Close Sessions" })).toBeTruthy();
    // The header is drawn anew, and its chip is the report's only reader here: with no reader left
    // the report is dropped, so the chip returns once the report is read again.
    await waitFor(() =>
      expect(header().queryByRole("button", { name: /^Limited: / }), "CHIP_STAYS").not.toBeNull(),
    );
  });
});

describe("notices beside a control", () => {
  const undo = <CapabilityNotice id="undo" text="Undo isn't available here." />;

  test("say the impact, the reason, one remedy and Details, only when the capability is unavailable", async () => {
    const { root, view } = mount(undo, [report("localTrusted")]);
    const details = await waitFor(() =>
      view.getByRole("button", { name: "Details: Undo agent changes" }),
    );
    expect(view.container.textContent).toContain("Undo isn't available here.");
    expect(view.container.textContent).toContain("Use the repository's own Git history.");
    fireEvent.click(details);
    expect(root.stores.ui.getState()).toMatchObject({
      settingsTab: "system",
      systemFocus: "capability:undo",
    });
  });

  test("stay silent for a pass, an unknown, a server without a report and a missing account", async () => {
    const accounts = report("localTrusted", {
      undo: { reason: "credentials_not_configured", remedy: "configure_profile" },
    });
    const unknown = report("localTrusted", { undo: { availability: "unknown" } });
    for (const answer of [notLimited(), unknown, null, accounts]) {
      const { view, calls } = mount(undo, [answer]);
      await waitFor(() => expect(calls).toHaveLength(1));
      await settle();
      expect(view.container.innerHTML).toBe("");
      cleanup();
    }
  });

  test("a trusted local brain whose turns run shows no refusal for the missing worker, and an untrusted one shows why", async () => {
    const running = mount(<WorkerHostNotice />, [report("localTrusted")], DOWN);
    await waitFor(() => expect(running.calls).toHaveLength(1));
    await settle();
    expect(running.view.container.innerHTML, "TURNS_RUN_NO_REFUSAL").toBe("");
    cleanup();
    const { view } = mount(<WorkerHostNotice />, [report("localPreTrust")]);
    await waitFor(() => view.getByText("Agent turns aren't available here."));
    expect(view.container.textContent).toContain(
      "The server was not told to trust this repository",
    );
    cleanup();
    // Local mode needs no sandbox, so its worker check never explains a refusal: the report does (#3140).
    const folder = {
      availability: "unavailable",
      reason: "temporary_folder_unsupported",
      remedy: "move_temporary_folder",
    } as const;
    for (const [answer, why, remedy] of [
      [
        report("localPreTrust"),
        "The server was not told to trust this repository",
        "Restart the server with this repository trusted.",
      ],
      [
        report("localTrusted", { agent_turns: folder }),
        "The server's temporary folder is on a filesystem that cannot hold an agent's pipes.",
        "Restart the server with TMPDIR set to a folder on a Linux filesystem.",
      ],
    ] as const) {
      const local = mount(<WorkerHostNotice />, [answer], DOWN).view;
      await waitFor(() => expect(local.container.innerHTML).not.toBe(""));
      const words = local.container.textContent;
      expect(words, "LOCAL_REFUSAL_SAYS_WHY").toContain(why);
      expect(words, "LOCAL_REFUSAL_SAYS_REMEDY").toContain(remedy);
      expect(words, "LOCAL_REFUSAL_BLAMES_NO_HOST").not.toContain("Fix the host");
      local.getByRole("button", { name: "Details: Chat with an agent" });
      cleanup();
    }
    // A local report that does not say it leaves the worker check to speak.
    const unsaid = mount(
      <WorkerHostNotice />,
      [report("localTrusted", { agent_turns: { availability: "unknown" } })],
      DOWN,
    ).view;
    await waitFor(() => unsaid.getByRole("status"));
    expect(unsaid.container.textContent, "UNKNOWN_HIDES_NO_REFUSAL").toContain("Fix the host");
    cleanup();
    // The hosted refusal keeps its own notice and words, once.
    const hosted = mount(
      <WorkerHostNotice />,
      [report("hosted", { agent_turns: { availability: "unavailable" } })],
      DOWN,
    );
    await waitFor(() => hosted.view.getByRole("status"));
    expect(hosted.view.container.textContent).toContain("This server can't run agent turns.");
    expect(hosted.view.container.querySelector("[data-capability-notice]")).toBeNull();
  });

  test("a hosted refusal shows whatever the report still says, and its recovery clears it", async () => {
    const host = structuredClone(DOWN);
    // The report was probed before the refusal, so it still says that turns run.
    const { root, view } = mount(<WorkerHostNotice />, [report("hosted")], host);
    await waitFor(() => view.getByRole("status"));
    expect(view.container.textContent, "CACHED_PASS_HIDES_NO_REFUSAL").toContain(
      "This server can't run agent turns.",
    );
    host.ordinary = {
      available: true,
      checkedAt: "2026-07-12T08:01:00.000Z",
      trigger: "turn",
    };
    await reread(root);
    await waitFor(() => expect(view.container.innerHTML, "RECOVERY_CLEARS_THE_NOTICE").toBe(""));
  });

  test("a refused managed worktree explains itself under every spelling of the tool", async () => {
    expect(referenceToolPack.renderers.map((renderer) => renderer.match)).toContain(
      "mcp__brain-ui__reference_worktree",
    );
    const { Output } = referenceToolPack.renderers.find(
      (renderer) => renderer.match === "reference_worktree",
    )!;
    const View = Output!;
    const call = {
      id: "voyage-1",
      name: "reference_worktree",
      input: {},
      output: "Managed worktrees are not available.",
      isError: true,
      status: "error",
    } as unknown as ComponentProps<NonNullable<typeof GENERIC_RENDERER.Output>>["tool"];
    const { view } = mount(
      <>
        <View tool={call} />
        <View tool={{ ...call, id: "voyage-2", isError: false }} />
      </>,
      [report("localTrusted")],
    );
    await waitFor(() => view.getByText("Managed worktrees aren't available here."));
    expect(view.container.querySelectorAll("[data-capability-notice]")).toHaveLength(1);
    expect(view.container.textContent).toContain("Managed worktrees are not available.");
  });
});
