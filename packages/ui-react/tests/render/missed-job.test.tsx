// A missed scheduled job's inbox card and what opening it does (#6408),
// rendered in happy-dom against the real ActivityPage. Only `fetch` is a
// fixture: it answers from Odysseus data and records every request. Queries
// come from `render()`, never `screen` (tests/render/dom.ts says why).
import { registerMissedJobDom, unregisterMissedJobDom } from "./missed-job-dom.js";
registerMissedJobDom();

import {
  activityDetail,
  deferred,
  flushPromises,
  installActivityFetch,
  installSmokeHarness,
  render,
  setHash,
  useActivityStore,
} from "./smoke-harness.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, fireEvent } from "@testing-library/react";
import type { ActivityIntent, ActivityRunSummary } from "@schlessera/brain-ui-sdk/protocol";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { IntentCard } from "../../src/components/activity/activity-views.js";

installSmokeHarness(unregisterMissedJobDom);

// happy-dom queues a `hashchange` for every `history.replaceState`; no browser
// does. Its events name the old address, `setHash`'s do not. Left in, one would
// read as the owner opening the link again.
const dropReplaceStateEvents = (event: Event) => {
  if ((event as HashChangeEvent).oldURL) event.stopImmediatePropagation();
};
beforeEach(() => window.addEventListener("hashchange", dropReplaceStateEvents));
afterEach(() => window.removeEventListener("hashchange", dropReplaceStateEvents));

const T0 = Date.parse("2026-07-12T06:00:00Z");
const HOUR = 3_600_000;
const JOB = "raft-inspection";
const TITLE = "raft-inspection missed its schedule";
const LINK = `#/activity/${encodeURIComponent(`missed:${JOB}`)}`;

const missed: ActivityIntent = {
  id: 41,
  runId: `missed:${JOB}`,
  spanId: null,
  kind: "failure",
  tag: `missed:${JOB}`,
  title: TITLE,
  body: 'Scheduled "0 6 * * *" (Europe/Athens). No run has started since the one due 2026-07-10 06:00; 2 due times have passed. Open to see it.',
  status: "sent",
  acknowledged: false,
  createdAt: T0,
};
const failed: ActivityIntent = {
  ...missed,
  id: 42,
  runId: "run-loom",
  tag: "failure:loom-ledger",
  title: "loom-ledger failed",
  body: "Failed 3 times in a row over 3 days. Open to see the run.",
  lastError: "exit code 2; stderr tail: the shroud is unravelled",
};

function run(over: Partial<ActivityRunSummary> & { runId: string }): ActivityRunSummary {
  return {
    origin: "cron",
    name: `cron ${JOB}`,
    sessionId: null,
    jobName: JOB,
    startedAt: T0 - 72 * HOUR,
    endedAt: T0 - 72 * HOUR + 9000,
    outcome: "success",
    running: false,
    durationMs: 9000,
    costUsd: 0,
    failureReason: null,
    detailPruned: false,
    ...over,
  };
}
const loomRun = run({ runId: "run-loom", name: "cron loom-ledger", jobName: "loom-ledger" });

type Runs = { live: ActivityRunSummary[]; history: ActivityRunSummary[] };
const runs = (history: ActivityRunSummary[] = [], live: ActivityRunSummary[] = []): Runs => ({
  live,
  history,
});

/** The host: `loaded` answers the page's own list, `lookup` the request for one job. */
function host(answers: {
  loaded?: Runs | (() => Response | Promise<Response>);
  lookup?: () => Response | Promise<Response>;
  inbox?: ActivityIntent[];
}) {
  const { loaded = runs(), lookup = () => Response.json(runs()), inbox = [missed] } = answers;
  const urls = installActivityFetch((raw) => {
    const url = new URL(raw, "http://ithaca.test");
    if (url.pathname.endsWith("/activity/inbox")) return Response.json({ intents: inbox });
    if (url.pathname.endsWith("/activity/runs"))
      return url.searchParams.has("job")
        ? lookup()
        : typeof loaded === "function"
          ? loaded()
          : Response.json(loaded);
    const detail = /\/activity\/runs\/([^/]+)$/.exec(url.pathname);
    if (detail) {
      const id = decodeURIComponent(detail[1]!);
      return Response.json(activityDetail(id, `record of ${id}`));
    }
    return undefined;
  });
  const parsed = () => urls.map((raw) => new URL(raw, "http://ithaca.test"));
  return {
    /** The requests that asked for one job's runs, as what they asked. */
    lookups: () =>
      parsed()
        .filter((url) => url.pathname.endsWith("/activity/runs") && url.searchParams.has("job"))
        .map((url) => ({
          job: url.searchParams.get("job"),
          origin: url.searchParams.get("origin"),
          limit: url.searchParams.get("limit"),
        })),
    /** The ids of the runs whose detail was requested. */
    details: () =>
      parsed()
        .map((url) => /\/activity\/runs\/([^/]+)$/.exec(url.pathname)?.[1])
        .filter((id) => id !== undefined)
        .map((id) => decodeURIComponent(id)),
  };
}
const ONE_LOOKUP = [{ job: JOB, origin: "cron", limit: "1" }];

/** Lets a chain of answered requests and the renders between them run out. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await act(flushPromises);
}

type How = "card" | "link";
const HOWS: How[] = ["card", "link"];
/** By `card` the item is in the inbox; by `link` it has cleared since the push. */
const inboxFor = (how: How) => (how === "card" ? [missed] : []);
async function openMissed(how: How) {
  if (how === "link") history.replaceState(null, "", LINK);
  const page = render(<ActivityPage />);
  await settle();
  if (how === "card") {
    fireEvent.click(page.getByText(TITLE));
    await settle();
  }
  return page;
}
const pane = (page: { container: HTMLElement }) =>
  page.container.querySelector<HTMLElement>("[data-actions-detail]")!;
const paneHeadings = (page: { container: HTMLElement }) =>
  [...pane(page).querySelectorAll('h1, h2, [role="heading"]')].map((h) => h.textContent);

describe("a missed job's inbox card (#6408)", () => {
  const card = (intent: ActivityIntent) => {
    const view = render(
      <IntentCard intent={intent} when="3h ago" onOpen={() => {}} onDismiss={() => {}} />,
    );
    const label = view.container.querySelector(".bk-stretched-card > div")!;
    const dot = view
      .getByText("3h ago")
      .querySelector<HTMLElement>('span[style*="border-radius: 50%"]')!;
    return {
      label: label.textContent,
      icon: [...label.querySelector("svg")!.classList].filter((name) => name !== "lucide"),
      dot: dot.style.background,
      pulse: dot.style.animation,
      error: view.queryByLabelText("Latest error")?.textContent ?? null,
    };
  };

  test("reads Missed with a still amber dot and the deadline icon, and shows no error even if it carries one", () => {
    expect(card({ ...missed, lastError: "exit code 2" })).toEqual({
      label: "Missed",
      icon: ["lucide-alarm-clock"],
      dot: "var(--bk-amber-mark)",
      pulse: "",
      error: null,
    });
  });

  test("a failure under any other tag keeps Failed, the red dot, its icon and its error", () => {
    expect(card(failed)).toEqual({
      label: "Failed",
      icon: ["lucide-triangle-alert"],
      dot: "var(--bk-red-mark)",
      pulse: "",
      error: "exit code 2; stderr tail: the shroud is unravelled",
    });
  });
});

describe.each(HOWS)("opening a missed job by its %s (#6408)", (how) => {
  const inbox = inboxFor(how);

  test("opens the job's newest loaded run without asking for another", async () => {
    const calls = host({
      inbox,
      loaded: runs([
        loomRun,
        run({ runId: "raft-older", startedAt: T0 - 96 * HOUR }),
        run({ runId: "raft-newest", startedAt: T0 - 72 * HOUR }),
      ]),
    });
    const page = await openMissed(how);
    expect(paneHeadings(page)).toEqual(["record of raft-newest"]);
    expect(window.location.hash).toBe("#/activity/raft-newest");
    expect(calls.details()).toEqual(["raft-newest"]);
    expect(calls.lookups()).toEqual([]);
  });

  test("asks once for a run outside the loaded list and opens it", async () => {
    const calls = host({
      inbox,
      loaded: runs([loomRun]),
      lookup: () => Response.json(runs([run({ runId: "raft-last" })])),
    });
    const page = await openMissed(how);
    expect(calls.lookups()).toEqual(ONE_LOOKUP);
    expect(paneHeadings(page)).toEqual(["record of raft-last"]);
    expect(window.location.hash).toBe("#/activity/raft-last");
    expect(calls.details()).toEqual(["raft-last"]);
  });

  test("does not open a loaded run of another origin with the same job name", async () => {
    const calls = host({
      inbox,
      loaded: runs([run({ runId: "raft-by-hand", origin: "session", sessionId: "calypso" })]),
      lookup: () => Response.json(runs([run({ runId: "raft-last" })])),
    });
    const page = await openMissed(how);
    expect(calls.lookups()).toEqual(ONE_LOOKUP);
    expect(paneHeadings(page)).toEqual(["record of raft-last"]);
    expect(calls.details()).toEqual(["raft-last"]);
  });

  test("with no run anywhere, says so for the job, and Back returns to the list", async () => {
    const calls = host({ inbox, loaded: runs([loomRun]) });
    const page = await openMissed(how);
    expect(calls.lookups()).toEqual(ONE_LOOKUP);
    expect(paneHeadings(page)).toEqual([JOB, "No run to show"]);
    expect(pane(page).textContent).toContain("Activity has no run of raft-inspection to show.");
    expect(page.queryByRole("complementary", { name: "Run evidence" })).toBeNull();
    expect(calls.details()).toEqual([]);

    const list = page.getByRole("region", { name: "Actions queue" });
    expect([...list.classList]).toContain("hidden");
    fireEvent.click(page.getByRole("button", { name: "Back" }));
    expect([...list.classList]).not.toContain("hidden");
    expect(paneHeadings(page)).toEqual(["Pick a run"]);
    expect(window.location.hash).toBe("#/activity");
  });

  test("with the request failing, says the run could not be checked, and opening it again retries", async () => {
    let answer = () => Response.json({ error: "adrift" }, { status: 503 });
    const calls = host({ inbox, loaded: runs([loomRun]), lookup: () => answer() });
    const page = await openMissed(how);
    expect(paneHeadings(page)).toEqual([JOB, "Run could not be checked"]);
    expect(pane(page).textContent).not.toContain("No run to show");
    expect(pane(page).textContent).not.toContain("has no run");
    expect(calls.lookups()).toEqual(ONE_LOOKUP);
    expect(calls.details()).toEqual([]);

    answer = () => Response.json(runs([run({ runId: "raft-last" })]));
    act(() => setHash(LINK));
    await settle();
    expect(calls.lookups()).toEqual([...ONE_LOOKUP, ...ONE_LOOKUP]);
    expect(paneHeadings(page)).toEqual(["record of raft-last"]);
  });

  const leaving: Array<[string, (page: Awaited<ReturnType<typeof openMissed>>) => void, string[]]> =
    [
      [
        "opened another run",
        (page) => fireEvent.click(page.getByRole("button", { name: /^loom-ledger/ })),
        ["record of run-loom"],
      ],
      [
        "pressed Back",
        (page) => fireEvent.click(page.getByRole("button", { name: "Back" })),
        ["Pick a run"],
      ],
      ["went back in the browser", () => act(() => setHash("#/activity")), ["Pick a run"]],
    ];
  test.each(leaving)(
    "a reply that arrives after the owner %s changes nothing",
    async (_what, leave, left) => {
      const reply = deferred<Response>();
      const calls = host({ inbox, loaded: runs([loomRun]), lookup: () => reply.promise });
      const page = await openMissed(how);
      expect(calls.lookups()).toEqual(ONE_LOOKUP);
      expect(paneHeadings(page)).toEqual([JOB]);

      leave(page);
      await settle();
      const hash = window.location.hash;
      expect(paneHeadings(page)).toEqual(left);

      reply.resolve(Response.json(runs([run({ runId: "raft-last" })])));
      await settle();
      expect(paneHeadings(page)).toEqual(left);
      expect(window.location.hash).toBe(hash);
      expect(calls.details()).not.toContain("raft-last");
    },
  );

  test("waits for the run list before it asks, and never requests missed:<job> as a run", async () => {
    const list = deferred<Response>();
    const calls = host({ inbox, loaded: () => list.promise });
    const page = await openMissed(how);
    expect(paneHeadings(page)).toEqual([JOB]);
    expect(pane(page).textContent).toContain("Looking for the latest run of raft-inspection");
    expect(calls.lookups()).toEqual([]);
    expect(calls.details()).toEqual([]);

    list.resolve(Response.json(runs([run({ runId: "raft-loaded" })])));
    await settle();
    expect(paneHeadings(page)).toEqual(["record of raft-loaded"]);
    expect(calls.lookups()).toEqual([]);
    expect(calls.details()).toEqual(["raft-loaded"]);
  });
});

// A browser fires `popstate` and then `hashchange` for a link to a new address.
// tests/browser/missed-job.layout.tsx covers a link to the address already shown.
test("both events of one navigation look once, and leaving does not look again (#6408)", async () => {
  const calls = host({
    inbox: [],
    loaded: runs([loomRun]),
    lookup: () => Response.json({ error: "adrift" }, { status: 503 }),
  });
  const page = render(<ActivityPage />);
  await settle();
  const navigate = async (hash: string) => {
    history.replaceState(null, "", hash);
    for (const type of ["popstate", "hashchange"]) {
      act(() => void window.dispatchEvent(new Event(type)));
      await settle();
    }
  };

  await navigate(LINK);
  expect(paneHeadings(page)).toEqual([JOB, "Run could not be checked"]);
  expect(calls.lookups()).toEqual(ONE_LOOKUP);

  await navigate("#/activity/run-loom");
  expect(paneHeadings(page)).toEqual(["record of run-loom"]);
  expect(calls.lookups()).toEqual(ONE_LOOKUP);
});

describe("where a missed job's latest run is found (#6408)", () => {
  test("a run streamed as live is newer than the listed ones", async () => {
    useActivityStore.setState({
      supported: true,
      spans: {
        "raft-streamed": {
          root: {
            spanId: "root",
            runId: "raft-streamed",
            name: `cron ${JOB}`,
            kind: "cron",
            origin: "cron",
            jobName: JOB,
            startedAt: T0 - HOUR,
          },
        },
      },
    });
    const calls = host({ inbox: [], loaded: runs([run({ runId: "raft-listed" })]) });
    const page = await openMissed("link");
    expect(paneHeadings(page)).toEqual(["record of raft-streamed"]);
    expect(calls.lookups()).toEqual([]);
  });

  test("a run listed as live is newer than the finished ones", async () => {
    const calls = host({
      inbox: [],
      loaded: runs(
        [run({ runId: "raft-finished" })],
        [run({ runId: "raft-running", startedAt: T0 - HOUR, running: true, outcome: null })],
      ),
    });
    const page = await openMissed("link");
    expect(paneHeadings(page)).toEqual(["record of raft-running"]);
    expect(calls.lookups()).toEqual([]);
  });

  test("the request's live run is taken before its finished one", async () => {
    host({
      inbox: [],
      lookup: () =>
        Response.json(
          runs([run({ runId: "raft-finished" })], [run({ runId: "raft-running", running: true })]),
        ),
    });
    const page = await openMissed("link");
    expect(paneHeadings(page)).toEqual(["record of raft-running"]);
  });

  test("a run list that could not be loaded does not stop the request", async () => {
    const calls = host({
      inbox: [],
      loaded: () => Response.json({ error: "adrift" }, { status: 503 }),
      lookup: () => Response.json(runs([run({ runId: "raft-last" })])),
    });
    const page = await openMissed("link");
    expect(calls.lookups()).toEqual(ONE_LOOKUP);
    expect(paneHeadings(page)).toEqual(["record of raft-last"]);
  });
});

test("j, k, d and Enter act on a missed job's card as on a failed one's (#6408)", async () => {
  const calls = host({
    inbox: [missed, failed],
    loaded: runs([run({ runId: "raft-newest" }), loomRun]),
  });
  const page = render(<ActivityPage />);
  await settle();
  const missedCard = page.getByRole("button", { name: /raft-inspection missed/ });
  const failedCard = page.getByRole("button", { name: /loom-ledger failed/ });

  missedCard.focus();
  fireEvent.keyDown(missedCard, { key: "j" });
  expect(document.activeElement).toBe(failedCard);
  fireEvent.keyDown(failedCard, { key: "k" });
  expect(document.activeElement).toBe(missedCard);

  fireEvent.keyDown(missedCard, { key: "d" });
  await settle();
  expect(useActivityStore.getState().inbox.map((i) => i.id)).toEqual([failed.id]);
  expect(document.activeElement).toBe(page.getByRole("button", { name: /loom-ledger failed/ }));
  expect(paneHeadings(page)).toEqual(["Pick a run"]);

  act(() => useActivityStore.setState({ inbox: [missed] }));
  const again = page.getByRole("button", { name: /raft-inspection missed/ });
  again.focus();
  // A native <button> turns Enter into a click; happy-dom does not synthesise
  // that, so assert the native button and dispatch its click.
  expect(again.tagName).toBe("BUTTON");
  expect(again.getAttribute("type")).toBe("button");
  fireEvent.click(again);
  await settle();
  expect(paneHeadings(page)).toEqual(["record of raft-newest"]);
  expect(useActivityStore.getState().inbox).toEqual([]);
  // The card leaves with the item and nothing takes the focus, as for any other card.
  expect(document.activeElement).toBe(document.body);
  expect(calls.lookups()).toEqual([]);
});
