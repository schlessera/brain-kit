import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, within } from "storybook/test";

import {
  busyHarbours,
  deniedTroy,
  everyOutcome,
  harbours,
  longHost,
  wholeVoyage,
} from "../../fixtures/network-turns.js";
import {
  NetworkTurnSummary,
  type NetworkTurnSummaryProps,
} from "../../src/decisions/NetworkTurnSummary.js";
import { CONTROL_RING, overflowing, ring, stage } from "../_stage.js";

const meta = preview.meta({
  title: "Decisions/NetworkTurnSummary",
  component: NetworkTurnSummary,
  decorators: [stage],
  parameters: { stageWidth: 640 },
  args: { sites: harbours, exceptions: [], open: false, onOpenChange: fn() },
  render: (args) => <Held {...args} />,
});

/** The chat owns `open`, so a story does too. */
function Held(p: NetworkTurnSummaryProps) {
  const [open, setOpen] = useState(p.open);
  return (
    <NetworkTurnSummary
      {...p}
      open={open}
      onOpenChange={(next) => {
        p.onOpenChange(next);
        setOpen(next);
      }}
    />
  );
}

const narrow = { stageWidth: 288 };
const line = (root: HTMLElement) =>
  root.querySelector<HTMLElement>("[data-kit-network-turn] [role=button]")!;

/** What the row draws at this width, as a reader sees it. */
function drawn(root: HTMLElement): string {
  return line(root).innerText.replace(/\s+/g, " ").trim();
}

/** Whatever escapes the line. The label clips what it cuts, so the words inside it are not measured. */
const escaping = (root: HTMLElement) => overflowing(root, ":not([role=button] > span *)");

/** One 44px row, whatever it says, with nothing outside it. */
async function oneRow(root: HTMLElement) {
  await expect(line(root).getBoundingClientRect().height).toBe(44);
  await expect(escaping(root.querySelector("[data-kit-network-turn]")!)).toEqual([]);
}

/** The icon is the line's first span; its label is the one after it. */
const labelOf = (root: HTMLElement) =>
  line(root).querySelector<HTMLElement>(":scope > span + span")!;

/** Whether any word on the line is cut. */
const cut = (root: HTMLElement) =>
  [labelOf(root), ...labelOf(root).querySelectorAll("*")].some(
    (words) => words.scrollWidth > words.clientWidth && words.clientWidth > 0,
  );

/** The words that must never be cut: the count. A line that is one answer has none. */
function countDrawn(root: HTMLElement): boolean {
  const count = root.querySelector("[data-network-turn-count]");
  if (!count) return !cut(root);
  const box = count.getBoundingClientRect();
  const label = labelOf(root).getBoundingClientRect();
  const inside = box.left >= label.left - 0.5 && box.right <= label.right + 0.5;
  return box.width > 0 && inside && count.scrollWidth <= count.clientWidth + 1;
}

/** Thirty-four connections to six sites: the width decides how much of that is spelled out. */
export const ManySites = meta.story({
  play: async ({ canvasElement }) => {
    await oneRow(canvasElement);
    await expect(drawn(canvasElement)).toBe("Network · 34 connections allowed · 6 sites");
    await expect(line(canvasElement)).toHaveAccessibleName(
      "Network, 34 connections allowed, 6 sites",
    );
    await expect(
      canvasElement.querySelector('[role="status"], [aria-live]'),
      "the line is not a live region",
    ).toBeNull();
  },
});
export const ManySitesNarrow = ManySites.extend({
  parameters: narrow,
  play: async ({ canvasElement }) => {
    await oneRow(canvasElement);
    await expect(drawn(canvasElement)).toBe("Network · 34 allowed · 6 sites");
    await expect(cut(canvasElement)).toBe(false);
    await expect(line(canvasElement), "the name keeps the wide wording").toHaveAccessibleName(
      "Network, 34 connections allowed, 6 sites",
    );
  },
});

/** Sites in order of first contact, each with its count and what allowed it. */
export const Opened = meta.story({
  play: async ({ canvasElement, userEvent, args }) => {
    await userEvent.tab();
    await expect(line(canvasElement)).toHaveFocus();
    await expect(ring(line(canvasElement))).toEqual(CONTROL_RING);
    await userEvent.keyboard("{Enter}");
    await expect(args.onOpenChange).toHaveBeenLastCalledWith(true);
    await expect(line(canvasElement)).toHaveAttribute("aria-expanded", "true");
    await oneRow(canvasElement);
    const rows = [...canvasElement.querySelectorAll<HTMLElement>("[data-network-turn-site]")];
    await expect(
      rows.map((row) => [...row.children].map((cell) => cell.textContent!.trim())),
    ).toEqual([
      ["ithaca.example", "all-sites grant", "12"],
      ["pylos.example", "all-sites grant", "8"],
      ["sparta.example", "site grant 5 · once 1", "6"],
      ["ogygia.example", "all-sites grant", "4"],
      ["aeaea.example", "all-sites grant", "3"],
      ["phaeacia.example", "all-sites grant", "1"],
    ]);
    await expect(canvasElement.querySelector("[data-network-turn-note]")).toHaveTextContent(
      "May include subagents and commands. The host doesn't report which one opened a connection.",
    );
  },
});
export const OpenedNarrow = Opened.extend({ parameters: narrow });

/** One refusal among fifty: it is on the closed line, and first in the open one. */
export const OneDenied = meta.story({
  args: { sites: busyHarbours, exceptions: [deniedTroy] },
  play: async ({ canvasElement }) => {
    await oneRow(canvasElement);
    await expect(drawn(canvasElement)).toBe("Network · 50 connections allowed · 6 sites 1 denied");
    await expect(line(canvasElement)).toHaveAccessibleName(
      "Network, 50 connections allowed, 6 sites, 1 denied",
    );
  },
});
export const OneDeniedNarrow = OneDenied.extend({
  parameters: narrow,
  play: async ({ canvasElement }) => {
    await oneRow(canvasElement);
    await expect(drawn(canvasElement), "the sites give way, the outcome does not").toBe(
      "Network · 50 allowed 1 denied",
    );
    await expect(cut(canvasElement)).toBe(false);
    await expect(line(canvasElement)).toHaveAccessibleName(
      "Network, 50 connections allowed, 6 sites, 1 denied",
    );
  },
});
export const OneDeniedOpen = OneDenied.extend({
  args: { open: true },
  play: async ({ canvasElement }) => {
    const lists = [...canvasElement.querySelectorAll<HTMLElement>("[data-network-turn-list]")];
    await expect(lists.map((list) => list.dataset.networkTurnList)).toEqual(["outcomes", "sites"]);
    await expect(lists[0]!.textContent).toBe("Denied · troy.example");
    await expect(escaping(canvasElement)).toEqual([]);
  },
});
export const OneDeniedOpenNarrow = OneDeniedOpen.extend({ parameters: narrow });

/** Several kinds of outcome, and connections whose site the host did not report. */
export const SeveralOutcomes = meta.story({
  args: { sites: busyHarbours, unreported: { session: 50 }, exceptions: everyOutcome },
  play: async ({ canvasElement }) => {
    await oneRow(canvasElement);
    await expect(line(canvasElement)).toHaveAccessibleName(
      "Network, 100 connections allowed, 6 known sites, 5 exceptions",
    );
  },
});
export const SeveralOutcomesNarrow = SeveralOutcomes.extend({
  parameters: narrow,
  play: async ({ canvasElement }) => {
    await oneRow(canvasElement);
    await expect(drawn(canvasElement)).toBe("Network · 100 allowed 5 exceptions");
    await expect(cut(canvasElement)).toBe(false);
  },
});
export const SeveralOutcomesOpen = SeveralOutcomes.extend({
  args: { open: true, incomplete: true },
  play: async ({ canvasElement }) => {
    await expect(
      [...canvasElement.querySelectorAll("[data-network-turn-outcome]")].map(
        (row) => row.textContent,
      ),
    ).toEqual([
      "Denied · troy.example",
      "Expired · scylla.example2",
      "Withdrawn · charybdis.example",
      "Unknown · site not reported",
    ]);
    const rows = [...canvasElement.querySelectorAll<HTMLElement>("[data-network-turn-site]")];
    await expect(rows.at(-1)!.textContent, "connections without a site come last").toBe(
      "Site not reportedall-sites grant50",
    );
    await expect(canvasElement.querySelector("[data-network-turn-incomplete]")).toBeVisible();
    await expect(line(canvasElement)).toHaveAccessibleName(
      "Network, at least 100 connections allowed, 6 known sites, 5 exceptions",
    );
    await expect(escaping(canvasElement)).toEqual([]);
  },
});
export const SeveralOutcomesOpenNarrow = SeveralOutcomesOpen.extend({ parameters: narrow });

/** Twenty-three sites: six, then all of them inside a box that scrolls and takes the keyboard. */
export const ManyMoreSites = meta.story({
  args: { sites: wholeVoyage, open: true },
  play: async ({ canvas, canvasElement, userEvent }) => {
    const rows = () => canvasElement.querySelectorAll("[data-network-turn-site]");
    await expect(rows()).toHaveLength(6);
    await userEvent.click(canvas.getByRole("button", { name: "Show all 23 sites" }));
    await expect(rows()).toHaveLength(23);
    const box = canvas.getByRole("group", { name: "Allowed sites" });
    await expect(box.clientHeight).toBeLessThanOrEqual(Math.min(innerHeight / 2, 360));
    await expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
    box.focus();
    await expect(box).toHaveFocus();
    await userEvent.click(canvas.getByRole("button", { name: "Show first 6 sites" }));
    await expect(rows()).toHaveLength(6);
    await expect(canvas.queryByRole("group", { name: "Allowed sites" })).toBeNull();
  },
});
export const ManyMoreSitesNarrow = ManyMoreSites.extend({ parameters: narrow });

/** A host longer than the line: its end is cut, the count is not, and the open row shows all of it. */
export const LongHost = meta.story({
  args: { sites: [longHost] },
  play: async ({ canvasElement, parameters, userEvent }) => {
    await oneRow(canvasElement);
    await expect(drawn(canvasElement), "the count comes before what gives way").toMatch(
      /^Network · 5 (connections )?allowed · tide-tables/,
    );
    if (parameters.stageWidth === narrow.stageWidth)
      await expect(cut(canvasElement), "the host is what gives way").toBe(true);
    await expect(countDrawn(canvasElement)).toBe(true);
    await userEvent.click(line(canvasElement));
    await expect(
      canvasElement.querySelector("[data-network-turn-site] .bk-network-turn-host"),
    ).toHaveTextContent(longHost.host);
    await expect(escaping(canvasElement)).toEqual([]);
  },
});
export const LongHostNarrow = LongHost.extend({ parameters: narrow });

const WORDINGS: [caption: string, args: Partial<NetworkTurnSummaryProps>][] = [
  ["1, by a grant", { sites: [{ host: "ithaca.example", session: 1 }] }],
  ["5, one site", { sites: [{ host: "ithaca.example", origin: 5 }] }],
  [
    "5, several sites",
    {
      sites: [
        { host: "ithaca.example", session: 3 },
        { host: "pylos.example", session: 1 },
        { host: "sparta.example", session: 1 },
      ],
    },
  ],
  [
    "100, 12 sites",
    {
      sites: wholeVoyage.slice(0, 12).map((site, i) => ({ host: site.host, session: i ? 8 : 12 })),
    },
  ],
  [
    "some sites not reported",
    {
      sites: harbours.slice(0, 5).map((site) => ({ host: site.host, session: 10 })),
      unreported: { session: 50 },
    },
  ],
  ["no site reported", { sites: [], unreported: { session: 100 } }],
  ["one answer on a card", { sites: [{ host: "ithaca.example", once: 1 }] }],
  ["turn not reported", { sites: [{ host: "ithaca.example", session: 3 }], turnReported: false }],
  ["counts incomplete", { sites: [{ host: "ithaca.example", session: 3 }], incomplete: true }],
  [
    "one expired, nothing else",
    { sites: [], exceptions: [{ outcome: "expired", host: "ithaca.example", count: 1 }] },
  ],
  ["two denied, nothing allowed", { sites: [], exceptions: [{ ...deniedTroy, count: 2 }] }],
  [
    "two expired",
    { sites: busyHarbours, exceptions: [{ outcome: "expired", host: "troy.example", count: 2 }] },
  ],
  [
    "one withdrawn",
    { sites: busyHarbours, exceptions: [{ outcome: "withdrawn", host: "troy.example", count: 1 }] },
  ],
  [
    "counts incomplete, several kinds",
    { sites: wholeVoyage, exceptions: everyOutcome, incomplete: true },
  ],
  [
    "turn not reported, several kinds",
    { sites: wholeVoyage, exceptions: everyOutcome, turnReported: false },
  ],
  ["one unknown", { sites: busyHarbours, exceptions: [{ outcome: "unknown", count: 1 }] }],
  ["several kinds", { sites: busyHarbours, exceptions: everyOutcome.slice(0, 2) }],
];

/** Every closed wording of the design, one under another. */
export const Wordings = meta.story({
  render: () => (
    <div style={{ width: "100%" }}>
      {WORDINGS.map(([caption, args]) => (
        <div key={caption} data-wording={caption}>
          <Held sites={[]} exceptions={[]} open={false} onOpenChange={() => {}} {...args} />
        </div>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    await expect(wordings(canvasElement)).toEqual({
      "1, by a grant": "Network · 1 connection allowed · ithaca.example",
      "5, one site": "Network · 5 connections allowed · ithaca.example",
      "5, several sites": "Network · 5 connections allowed · 3 sites",
      "100, 12 sites": "Network · 100 connections allowed · 12 sites",
      "some sites not reported": "Network · 100 connections allowed · 5 known sites",
      "no site reported": "Network · 100 connections allowed",
      "one answer on a card": "Allowed once · ithaca.example",
      "turn not reported": "Network, turn not reported · 3 connections allowed · ithaca.example",
      "counts incomplete": "Network · at least 3 connections allowed · 1 known site",
      "one expired, nothing else": "Expired · ithaca.example",
      "two denied, nothing allowed": "Network · 0 connections allowed 2 denied",
      "two expired": "Network · 50 connections allowed · 6 sites 2 expired",
      "one withdrawn": "Network · 50 connections allowed · 6 sites 1 withdrawn",
      "counts incomplete, several kinds":
        "Network · at least 276 connections allowed · 23 known sites 5 exceptions",
      "turn not reported, several kinds":
        "Network, turn not reported · 276 connections allowed · 23 sites 5 exceptions",
      "one unknown": "Network · 50 connections allowed · 6 sites 1 unknown",
      "several kinds": "Network · 50 connections allowed · 6 sites 3 exceptions",
    });
  },
});
export const WordingsNarrow = Wordings.extend({
  parameters: narrow,
  play: async ({ canvasElement }) => {
    await expect(wordings(canvasElement)).toEqual({
      "1, by a grant": "Network · 1 allowed · ithaca.example",
      "5, one site": "Network · 5 allowed · ithaca.example",
      "5, several sites": "Network · 5 allowed · 3 sites",
      "100, 12 sites": "Network · 100 allowed · 12 sites",
      "some sites not reported": "Network · 100 allowed · 5 known sites",
      "no site reported": "Network · 100 allowed",
      "one answer on a card": "Allowed once · ithaca.example",
      "turn not reported": "Network, no turn · 3 allowed · ithaca.example",
      "counts incomplete": "Network · at least 3 allowed",
      "one expired, nothing else": "Expired · ithaca.example",
      "two denied, nothing allowed": "Network · 0 allowed 2 denied",
      "two expired": "Network · 50 allowed 2 expired",
      "one withdrawn": "Network · 50 allowed 1 withdrawn",
      "counts incomplete, several kinds": "At least 276 allowed 5 exceptions",
      "turn not reported, several kinds": "No turn · 276 allowed 5 exceptions",
      "one unknown": "Network · 50 allowed 1 unknown",
      "several kinds": "Network · 50 allowed 3 exceptions",
    });
    // Where glyphs are laid out on whole pixels these sites lose their last characters.
    const siteGivesWay = [
      "1, by a grant",
      "5, one site",
      "some sites not reported",
      "turn not reported",
    ];
    for (const row of canvasElement.querySelectorAll<HTMLElement>("[data-wording]")) {
      const wording = row.dataset.wording!;
      await expect(countDrawn(row), `${wording}: the count is drawn`).toBe(true);
      if (!siteGivesWay.includes(wording)) await expect(cut(row), `${wording} is cut`).toBe(false);
    }
  },
});

function wordings(root: HTMLElement): Record<string, string> {
  return Object.fromEntries(
    [...root.querySelectorAll<HTMLElement>("[data-wording]")].map((row) => [
      row.dataset.wording!,
      drawn(row),
    ]),
  );
}

/** Connections arriving while the line is open: digits change, the line stays open and the same height. */
export const CountsRising = meta.story({
  render: () => <Rising />,
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(line(canvasElement));
    const top = line(canvasElement).getBoundingClientRect().top;
    const height = canvasElement.querySelector("[data-kit-network-turn]")!.clientHeight;
    for (let i = 0; i < 3; i++)
      await userEvent.click(canvas.getByRole("button", { name: "Connect" }));
    await expect(drawn(canvasElement)).toBe("Network · 40 connections allowed · 6 sites");
    await expect(line(canvasElement)).toHaveAttribute("aria-expanded", "true");
    await expect(line(canvasElement).getBoundingClientRect().top).toBe(top);
    await expect(canvasElement.querySelector("[data-kit-network-turn]")!.clientHeight).toBe(height);
  },
});

function Rising() {
  const [extra, setExtra] = useState(0);
  const sites = harbours.map((site, i) => (i ? site : { ...site, session: 12 + extra }));
  return (
    <>
      <Held sites={sites} exceptions={[]} open={false} onOpenChange={() => {}} />
      <button type="button" onClick={() => setExtra(extra + 2)}>
        Connect
      </button>
    </>
  );
}
