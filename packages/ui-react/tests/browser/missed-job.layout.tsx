/**
 * A missed scheduled job in the real Activity page (#6408), with the published
 * stylesheet at phone and desktop width: its inbox card, and the three places
 * that opening it can end. Only the network is scripted.
 */
import { expect, onTestFinished, test } from "vitest";
import { userEvent } from "vitest/browser";
import { until } from "../../../../tests/helpers/until.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import {
  createTestRoot,
  expectNoAxeViolations,
  installConsumerStyles,
  mount,
  setDocumentTheme,
  sizeViewport,
} from "./harness.js";
import { installFaultNetwork } from "./offline/fault-network.ts";

installConsumerStyles();

const T0 = Date.parse("2026-07-12T06:00:00Z");
/** Longer than a 320px line, with no place to break but its hyphens. */
const JOB = "raft-inspection-of-the-twenty-felled-trees-on-ogygia";
const TITLE = `${JOB} missed its schedule`;
const inbox = [
  {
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
  },
  {
    id: 42,
    runId: "run-loom",
    spanId: null,
    kind: "failure",
    tag: "failure:loom-ledger",
    title: "loom-ledger failed",
    body: "Failed 3 times in a row over 3 days. Open to see the run.",
    lastError: "exit code 2; stderr tail: the shroud is unravelled",
    status: "sent",
    acknowledged: false,
    createdAt: T0,
  },
];
const run = {
  runId: "raft-last",
  origin: "cron",
  name: `cron ${JOB}`,
  sessionId: null,
  jobName: JOB,
  startedAt: T0 - 72 * 3_600_000,
  endedAt: T0 - 72 * 3_600_000 + 9000,
  outcome: "success",
  running: false,
  durationMs: 9000,
  costUsd: 0,
  failureReason: null,
  detailPruned: false,
};
const runDetail = {
  runId: run.runId,
  detailPruned: false,
  spans: [],
  events: [],
  highWaterSeq: 0,
  rollup: { ...run, spanCount: 0 },
};

/** The page on a host that answers the request for the job's runs with `lookup`. */
async function openPage(
  width: number,
  height: number,
  theme: "light" | "dark",
  lookup: () => Response,
) {
  await sizeViewport(width, height);
  setDocumentTheme(theme);
  const net = installFaultNetwork({
    routes(url) {
      if (url.pathname.endsWith("/activity/inbox")) return Response.json({ intents: inbox });
      if (url.pathname.endsWith("/activity/runs"))
        return url.searchParams.has("job") ? lookup() : Response.json({ live: [], history: [] });
      if (url.pathname.endsWith("/activity/runs/raft-last")) return Response.json(runDetail);
      if (url.pathname.endsWith("/activity/rollups"))
        return Response.json({ timeZone: "UTC", days: [] });
      return Response.json({ entries: [], providers: [], stale: false, error: null });
    },
  });
  onTestFinished(() => net.restore());
  const address = location.href;
  onTestFinished(() => history.replaceState(null, "", address));
  history.replaceState(null, "", "#/activity");
  const { host, render } = mount({
    root: createTestRoot({ request: net.request }),
    className: "bg-background text-foreground",
    style: `position:fixed;inset:0;display:flex;flex-direction:column;width:${width}px;height:${height}px`,
  });
  render(<ActivityPage />);
  await until(() => host.textContent.includes(TITLE), "the missed job's card");
  return {
    host,
    card: [...host.querySelectorAll<HTMLElement>(".bk-stretched-card")].find((el) =>
      el.textContent.includes(TITLE),
    )!,
    list: host.querySelector<HTMLElement>('[aria-label="Actions queue"]')!,
    detail: host.querySelector<HTMLElement>("[data-actions-detail]")!,
  };
}

const shown = (el: Element) => el.getClientRects().length > 0;
/** Elements whose text runs out of the box that the viewport leaves them. */
const overflowing = (root: HTMLElement, width: number) =>
  [...root.querySelectorAll<HTMLElement>("*")]
    .filter((el) => shown(el) && el.getBoundingClientRect().right > width + 0.5)
    .map((el) => el.textContent);

const ENDINGS: Array<{
  ending: string;
  lookup: () => Response;
  heading: [selector: string, text: string];
  says: string | null;
}> = [
  {
    ending: "run",
    lookup: () => Response.json({ live: [], history: [run] }),
    // The lookup's own heading names the job too, so this one is the run's.
    heading: ["[data-run-detail-heading]", JOB],
    says: null,
  },
  {
    ending: "empty state",
    lookup: () => Response.json({ live: [], history: [] }),
    heading: ["[role=heading]", "No run to show"],
    says: `Activity has no run of ${JOB} to show.`,
  },
  {
    ending: "failed lookup",
    lookup: () => Response.json({ error: "adrift" }, { status: 503 }),
    heading: ["[role=heading]", "Run could not be checked"],
    says: `The request for the latest run of ${JOB} failed. There may still be one.`,
  },
];

for (const theme of ["light", "dark"] as const) {
  for (const [width, height] of [
    [320, 640],
    [1280, 800],
  ] as const) {
    for (const { ending, lookup, heading, says } of ENDINGS)
      test(`${theme} ${width}px: a missed job's card opens its ${ending}`, async () => {
        const { host, card, list, detail } = await openPage(width, height, theme, lookup);
        expect(card.textContent).toContain("Missed");
        expect(overflowing(list, width), "the card stays on screen").toEqual([]);

        await userEvent.click(card.querySelector<HTMLElement>("button.bk-stretched-trigger")!);
        const [selector, text] = heading;
        await until(() => detail.querySelector(selector)?.textContent === text, `heading ${text}`);
        expect(shown(detail.querySelector(selector)!)).toBe(true);
        if (says) expect(detail.textContent).toContain(says);
        expect(overflowing(detail, width), "the detail stays on screen").toEqual([]);
        expect(host.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(width);
        // A run's own detail is not this spec's subject.
        if (says) await expectNoAxeViolations(detail);

        const phone = width < 900;
        expect(shown(list), "the list gives way to the detail on a phone only").toBe(!phone);
        const back = detail.querySelector<HTMLElement>('[aria-label="Back"]')!;
        expect(shown(back), "Back is a phone control").toBe(phone);
        if (phone) {
          await userEvent.click(back);
          expect(shown(list)).toBe(true);
          expect(shown(detail)).toBe(false);
        }
      });
  }
}

// A push tap can go to the address that the page already shows. A browser then
// fires `popstate` and no `hashchange`, which happy-dom does not imitate.
test("opening the same address again looks again after a failure and after no run, once each", async () => {
  const answers = [
    () => Response.json({ error: "adrift" }, { status: 503 }),
    () => Response.json({ live: [], history: [] }),
    () => Response.json({ live: [], history: [run] }),
  ];
  let lookups = 0;
  const { host, detail } = await openPage(1280, 800, "light", () => answers[lookups++]!());
  const push = document.createElement("a");
  push.href = `#/activity/${encodeURIComponent(`missed:${JOB}`)}`;
  push.textContent = "The push notification";
  host.append(push);

  await userEvent.click(push);
  await until(() => detail.textContent.includes("Run could not be checked"), "the failed lookup");
  expect(lookups).toBe(1);

  await userEvent.click(push);
  await until(() => detail.textContent.includes("No run to show"), "the empty state");
  expect(lookups).toBe(2);

  await userEvent.click(push);
  await until(() => detail.querySelector("[data-run-detail-heading]") !== null, "the run");
  expect(lookups).toBe(3);
});
