import preview from "#.storybook/preview";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { ChatPolicyPanel, PolicyDisc, type ChatPolicyState } from "../../src/chrome/ChatPolicy.js";
import {
  PolicyFilters,
  PolicyHostList,
  PolicyHostRow,
  PolicyPlaceholderRow,
  PolicySpend,
  policyBandAction,
  type ChatPolicyUnknown,
  type PolicyFilter,
  type PolicyHostRowProps,
  type PolicyLimitLine,
  type PolicySpendFigure,
} from "../../src/chrome/ChatPolicyOverview.js";
import { viewportAt } from "../_viewports.js";
import { escapes, smallTargets } from "../google/_gmail.js";

/**
 * The chat policy panel's overview (#5978, epic #5914): the state band, the
 * restriction tooltip, the count filters, the host rows and the spend
 * summary, composed in `ChatPolicyPanel`. One story per numbered state of the
 * design file (sheets 1, 2, 4.6 and 5), each drawn as the desktop popover and,
 * as `…Narrow`, as the 320px bottom sheet. Example content is the Odysseus
 * world on its pinned 2026-07-12: pages fetched for the raft's sailing notice.
 * Only hosts are grouped (ruling 4 on the epic): an input that is not a
 * network input is one row, labelled by its source.
 */

interface Scene {
  state: ChatPolicyState;
  unknown?: ChatPolicyUnknown;
  count?: number;
  title?: string;
  subtitle?: string;
  reason?: string;
  /** The tooltip's lines; omitted, the band draws no "What's limited?". */
  limits?: PolicyLimitLine[];
  filters?: {
    total: number;
    counts: Partial<Record<PolicyFilter, number>>;
    active?: PolicyFilter;
    dimmed?: boolean;
  };
  rows?: (Omit<PolicyHostRowProps, "onOpen" | "action"> & { opens?: boolean; action?: string })[];
  placeholders?: number;
  note?: string;
  showAll?: boolean;
  more?: number;
  spend?: { figures: PolicySpendFigure[]; asOf?: string; note?: string } | null;
}

const LIMITS: PolicyLimitLine[] = [
  { icon: "link", text: "Pushes, GitHub writes and sends ask you first" },
  { icon: "edit", text: "Skill, instruction and memory edits are flagged" },
  { icon: "repeat", text: "Web only to sites this chat already used, or that you allow" },
];

const LIMITS_EXTRA: PolicyLimitLine[] = [
  {
    icon: "link",
    text: "Pushes, GitHub writes and sends ask you first. In a voice turn they're refused",
  },
  LIMITS[1]!,
  LIMITS[2]!,
  { icon: "mail", text: "Gmail: you allowed reading 2 labels in this chat" },
  { icon: "scope", text: "Strict mode: the brain is read-only, and edits go through server tools" },
];

const SPEND: NonNullable<Scene["spend"]> = {
  asOf: "as of 09:02",
  figures: [
    { label: "turn", usd: 4, warnUsd: 100, stopUsd: 200 },
    { label: "chat", usd: 310, warnUsd: 2000, stopUsd: 4000 },
    { label: "today", usd: 1200, warnUsd: 2000, stopUsd: 4000 },
  ],
};

const HARBOR = {
  state: "review",
  label: "harbor.ithaca.example",
  meta: "4 times · last 09:02 · tool unknown",
  opens: true,
} as const;
const TIDES = {
  state: "blocked",
  label: "tides.ithaca.example",
  meta: "26 times · last 08:31 · not confirmed",
  opens: true,
} as const;
const PHAROS = {
  state: "blocked",
  label: "pharos.example",
  meta: "2 times · last 08:27 · not confirmed",
  opens: true,
} as const;
const CELLAR = {
  state: "blocked",
  label: "cellar.ithaca.example",
  meta: "2 times · last 08:27 · not confirmed",
  opens: true,
} as const;

const RESTRICTED: Scene = {
  state: "restricted",
  subtitle: "30 inputs can't be cleared",
  limits: LIMITS,
  filters: { total: 34, counts: { review: 4, blocked: 30 } },
  rows: [HARBOR, TIDES, PHAROS],
  spend: SPEND,
};

/** The design file's states, by their numbers. */
const SCENES = {
  "1.1": {
    state: "review",
    count: 4,
    subtitle: "Clear them to return to normal",
    limits: LIMITS,
    filters: { total: 4, counts: { review: 4 } },
    rows: [HARBOR],
    spend: SPEND,
  },
  "1.2": {
    ...RESTRICTED,
    subtitle: "30 inputs can't be cleared · since 22:41",
    rows: [HARBOR, TIDES, PHAROS, CELLAR],
  },
  "1.3": {
    state: "restricted",
    subtitle: "Recording stopped · since 11:05",
    reason: "The host stopped recording inputs. Restrictions stay on, whatever you accept here.",
    limits: LIMITS,
    filters: { total: 12, counts: { review: 2, cleared: 10 } },
    rows: [
      {
        state: "review",
        label: "sparta.example",
        meta: "2 times · last 11:04 · GitHub result",
        opens: true,
      },
      { state: "cleared", label: "pylos.example", meta: "10 times · accepted by you", opens: true },
    ],
    spend: SPEND,
  },
  "1.4": {
    state: "recording",
    subtitle: "New actions stay restricted until it finishes",
    limits: LIMITS,
    filters: { total: 3, counts: { review: 3 } },
    rows: [
      {
        state: "arriving",
        label: "ogygia-shipyard.example",
        meta: "1 time · arriving now",
        opens: true,
      },
      {
        state: "review",
        label: "harbor.ithaca.example",
        meta: "2 times · last 09:40",
        opens: true,
      },
    ],
    spend: SPEND,
  },
  "1.5": {
    state: "recording",
    title: "Starting recording",
    subtitle: "Restricted until the host confirms recording",
    limits: LIMITS,
    note: "No inputs yet.",
    spend: SPEND,
  },
  "1.6": {
    state: "unknown",
    unknown: "reading",
    subtitle: "Reading input history…",
    placeholders: 2,
    note: "Reading…",
  },
  "1.7": {
    state: "unknown",
    unknown: "offline",
    subtitle: "Showing the last read · refreshes on reconnect",
    filters: { total: 34, counts: { review: 4, blocked: 30 }, dimmed: true },
    rows: [
      { ...HARBOR, dimmed: true },
      { ...TIDES, dimmed: true },
    ],
    spend: SPEND,
  },
  "1.8": {
    state: "unknown",
    unknown: "unavailable",
    subtitle: "Safety evidence is unavailable",
    note: "Treat this chat as restricted until it can be read.",
  },
  "1.9": {
    state: "normal",
    subtitle: "Every input is accepted, trusted or refused",
    filters: { total: 6, counts: { cleared: 6, rules: 1 } },
    rows: [
      {
        state: "cleared",
        label: "harbor.ithaca.example",
        meta: "4 times · trusted from now on",
        action: "Undo",
      },
      {
        state: "cleared",
        label: "Chat attachment",
        meta: "2 photos · accepted by you",
        opens: true,
      },
    ],
    spend: SPEND,
  },
  "1.10": { state: "normal", subtitle: "No untrusted input in this chat", spend: SPEND },
  "2.1": {
    ...RESTRICTED,
    filters: { total: 34, counts: { review: 4, blocked: 30 }, active: "review" },
    rows: [HARBOR],
    note: "Showing to review only · 1 host",
    showAll: true,
    spend: null,
  },
  "2.2": {
    ...RESTRICTED,
    filters: { total: 34, counts: { review: 4, blocked: 30 }, active: "blocked" },
    rows: [TIDES, PHAROS, CELLAR],
    note: "Showing blocked only · 3 hosts",
    showAll: true,
    spend: null,
  },
  "2.3": {
    ...RESTRICTED,
    filters: { total: 34, counts: { review: 4, blocked: 30, rules: 0 }, active: "rules" },
    rows: [],
    note: "No rules in this chat.",
    showAll: true,
    spend: null,
  },
  "2.4": {
    ...RESTRICTED,
    subtitle: "1 input can't be cleared",
    filters: { total: 4, counts: { review: 3, blocked: 1 } },
    rows: [
      {
        state: "review",
        label: "sparta.example",
        meta: "3 to review · 1 blocked · last 10:12",
        opens: true,
      },
    ],
    spend: null,
  },
  "2.5": {
    state: "review",
    count: 7,
    subtitle: "Clear them to return to normal",
    limits: LIMITS,
    filters: { total: 7, counts: { review: 7 } },
    rows: [
      {
        state: "review",
        label: "harbor.ithaca.example",
        meta: "3 times · last 09:50",
        opens: true,
      },
      {
        state: "review",
        label: "Workspace read",
        meta: "1 input · origin not verified",
        opens: true,
      },
      { state: "review", label: "Chat attachment", meta: "1 input · last 09:41", opens: true },
      {
        state: "review",
        label: "Unknown source",
        meta: "1 input · the host couldn't identify it",
        opens: true,
      },
      { state: "review", label: "pylos.example", meta: "1 time · last 09:12", opens: true },
    ],
    spend: null,
  },
  "2.6": {
    ...RESTRICTED,
    subtitle: "112 inputs can't be cleared",
    filters: { total: 140, counts: { review: 28, blocked: 112 } },
    rows: [HARBOR, TIDES],
    more: 46,
    spend: null,
  },
  "2.7": {
    ...RESTRICTED,
    rows: [
      { ...HARBOR, meta: "4 times · last 09:02", highlighted: true },
      { ...TIDES, meta: "26 times · not confirmed", highlighted: true },
      PHAROS,
    ],
    spend: null,
  },
  "4.6": {
    ...RESTRICTED,
    filters: { total: 34, counts: { blocked: 30, cleared: 4, rules: 2 } },
    rows: [
      {
        state: "cleared",
        label: "harbor.ithaca.example",
        meta: "4 times · accepted · trusted from now on",
        action: "Undo",
      },
      {
        state: "rule",
        label: "tides.ithaca.example",
        meta: "26 blocked · trusted from now on",
        action: "Undo",
      },
      { state: "unconfirmed", label: "pylos.example", meta: "Rule not confirmed", action: "Check" },
    ],
    spend: null,
  },
  "5.1": { ...RESTRICTED, spend: null },
  "5.2": {
    ...RESTRICTED,
    limits: LIMITS_EXTRA,
    rows: [HARBOR, TIDES, PHAROS, CELLAR],
    spend: null,
  },
  "5.3": {
    state: "normal",
    subtitle: "No untrusted input in this chat",
    spend: {
      asOf: "as of 09:02",
      figures: [
        { label: "turn", usd: 4, warnUsd: 100, stopUsd: 200 },
        { label: "chat", usd: 310, warnUsd: 2000, stopUsd: 4000 },
        { label: "today", usd: 2500, warnUsd: 2000, stopUsd: 4000 },
      ],
    },
  },
  "5.4": {
    state: "normal",
    subtitle: "No untrusted input in this chat",
    spend: {
      asOf: "as of 09:02",
      note: "Today's figure is not reported by this turn's receipt.",
      figures: [
        { label: "turn", usd: 200, warnUsd: 100, stopUsd: 200 },
        { label: "chat", usd: 310, warnUsd: 2000, stopUsd: 4000 },
        { label: "today", usd: null, warnUsd: 2000, stopUsd: 4000 },
      ],
    },
  },
  "5.5": {
    ...RESTRICTED,
    subtitle: "30 can't be cleared",
    filters: { total: 34, counts: { review: 4, blocked: 30, rules: 1 } },
    spend: { ...SPEND, note: "Web search and the host's relays are not metered." },
  },
} satisfies Record<string, Scene>;

type Code = keyof typeof SCENES;

/** Callbacks a play can read. */
const calls = {
  action: fn(),
  open: fn(),
  row: fn(),
  filter: fn(),
  showAll: fn(),
  more: fn(),
  limits: fn(),
  exactRules: fn(),
};

function Overview({
  scene,
  phone,
  focusRow,
  children,
}: {
  scene: Scene;
  phone: boolean;
  focusRow?: boolean;
  children?: ReactNode;
}) {
  const disc = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const rows = scene.rows ?? [];
  const list =
    rows.length || scene.placeholders || scene.note || scene.more ? (
      <PolicyHostList
        note={scene.note}
        onShowAll={scene.showAll ? calls.showAll : undefined}
        more={scene.more ? { left: scene.more, onMore: calls.more } : undefined}
      >
        {rows.length || scene.placeholders ? (
          <>
            {rows.map(({ opens, action, ...row }, i) => (
              <PolicyHostRow
                key={row.label}
                ref={i === 0 ? first : undefined}
                {...row}
                onOpen={opens ? () => calls.row(row.label) : undefined}
                action={action ? { label: action, onPress: () => calls.row(action) } : undefined}
              />
            ))}
            {Array.from({ length: scene.placeholders ?? 0 }, (_, i) => (
              <PolicyPlaceholderRow key={i} />
            ))}
          </>
        ) : null}
      </PolicyHostList>
    ) : undefined;
  return (
    <div
      data-policy-frame=""
      style={{
        position: "relative",
        width: "100%",
        height: phone ? 200 : 760,
        background: "var(--bk-color-canvas)",
      }}
    >
      <PolicyDisc
        ref={disc}
        state={scene.state}
        count={scene.filters?.counts.review}
        expanded={open}
        controls="policy-panel"
        onClick={() => setOpen((v) => !v)}
        style={{ position: "absolute", left: 16, top: 10 }}
      />
      <ChatPolicyPanel
        id="policy-panel"
        open={open}
        phone={phone}
        anchor={disc}
        state={scene.state}
        count={scene.count}
        title={scene.title}
        initialFocus={focusRow ? (first as RefObject<HTMLElement | null>) : undefined}
        band={{
          unknown: scene.unknown,
          subtitle: scene.subtitle,
          reason: scene.reason,
          limits: scene.limits
            ? { lines: scene.limits, onExactRules: calls.exactRules }
            : undefined,
          onAction: calls.action,
        }}
        filters={
          scene.filters ? (
            <PolicyFilters
              total={scene.filters.total}
              counts={scene.filters.counts}
              active={scene.filters.active}
              dimmed={scene.filters.dimmed}
              onFilter={calls.filter}
            />
          ) : undefined
        }
        list={list}
        spend={
          scene.spend ? (
            <PolicySpend
              figures={scene.spend.figures}
              asOf={scene.spend.asOf}
              note={scene.spend.note}
              linkLabel="Governed · Limits"
              onLink={calls.limits}
            />
          ) : undefined
        }
        onClose={() => setOpen(false)}
      />
      {children}
    </div>
  );
}

const meta = preview.meta({
  title: "Chrome/ChatPolicyOverview",
  parameters: { stageWidth: 900 },
});

/** A state's story body: the popover, or the sheet when the story is narrow. */
const scene =
  (code: Code) => (_args: unknown, context: { parameters: Record<string, unknown> }) => (
    <Overview
      scene={SCENES[code]}
      phone={context.parameters.policyPhone === true}
      focusRow={context.parameters.focusRow === true}
    />
  );

/** The 320px phone: the viewport and the sheet. */
const narrow = {
  globals: viewportAt(320),
  parameters: { stageWidth: "none", policyPhone: true },
};

const panelOf = (root: HTMLElement) =>
  root.ownerDocument.querySelector<HTMLElement>("[data-policy-panel]");

/** What a baseline captures: the popover, or the sheet's surface. */
const surfaceOf = (root: HTMLElement) => {
  const panel = panelOf(root)!;
  return panel.dataset.policyPanel === "sheet"
    ? panel.querySelector<HTMLElement>(".bk-overlay-surface")!
    : panel;
};

/** Opens the panel the way a person does, with a press on the disc. */
async function openPanel(canvasElement: HTMLElement): Promise<HTMLElement> {
  calls.action.mockClear();
  const disc = canvasElement.querySelector<HTMLElement>("button[aria-controls='policy-panel']")!;
  await userEvent.click(disc);
  await waitFor(() => expect(panelOf(canvasElement)).not.toBeNull());
  const panel = panelOf(canvasElement)!;
  await waitFor(() =>
    expect(getComputedStyle(panel).visibility, "the panel is placed").not.toBe("hidden"),
  );
  return panel;
}

/**
 * What every state claims: the band draws its state's one action or none, no
 * glyph or tone goes without a word, every control reaches 44px under a coarse
 * pointer, and nothing scrolls sideways or clips.
 */
async function looksRight(canvasElement: HTMLElement, code: Code) {
  const scene: Scene = SCENES[code];
  const panel = await openPanel(canvasElement);
  const surface = surfaceOf(canvasElement);
  const band = panel.querySelector<HTMLElement>("[data-policy-band]")!;
  const expected = policyBandAction(scene.state, scene.unknown);
  await expect(
    [...band.querySelectorAll("[data-policy-action]")].map((b) => b.textContent),
    `${code}: the band's one action, or none`,
  ).toEqual(expected ? [expected] : []);
  await expect(panel, `${code}: the panel is named by its band`).toHaveAccessibleName(
    band.querySelector("h2")!.textContent!,
  );
  // Not by colour alone: each row's glyph has its word, each filter its word.
  for (const row of panel.querySelectorAll<HTMLElement>("[data-policy-row]")) {
    if (row.dataset.policyRow === "placeholder") continue;
    await expect(
      row.querySelector(".bk-sr-only")?.textContent,
      `${code}: a row's state word`,
    ).toMatch(/^(To review|Arriving|Blocked|Cleared|Rule saved|Rule not confirmed): $/);
  }
  for (const filter of panel.querySelectorAll<HTMLElement>("[data-filter]"))
    await expect(filter, `${code}: a filter's word`).toHaveAccessibleName(
      /^\d+ (to review|blocked|cleared|rules)$/,
    );
  for (const figure of panel.querySelectorAll<HTMLElement>("[data-spend-figure]")) {
    const level = figure.dataset.spendLevel;
    const caption = figure.querySelector("[data-spend-caption]")!.textContent!;
    if (level === "warned") await expect(caption).toMatch(/warned/);
    if (level === "stopped") await expect(caption).toMatch(/stopped/);
    if (level === "unknown") await expect(caption).toMatch(/not reported/);
  }
  if (scene.state === "unknown")
    await expect(band.dataset.bandTone, `${code}: unknown never takes normal's tone`).toBe(
      "unknown",
    );
  // Group by group, each scrolled to the middle of the panel's view first:
  // the measurement applies the coarse pointer's rules after the scroll, and
  // a reach the scroll box clips at its edge is not a short target.
  const groups = [
    ...surface.querySelectorAll<HTMLElement>(
      "[data-policy-band], [data-policy-filters], [data-policy-row], [data-policy-note], [data-policy-spend]",
    ),
    ...[...surface.querySelectorAll<HTMLElement>("[data-policy-more]")].map(
      (b) => b.parentElement!,
    ),
  ];
  for (const group of groups) {
    group.scrollIntoView({ block: "center" });
    await expect(smallTargets(group), `${code}: every target reaches 44px`).toEqual([]);
  }
  surface.querySelector<HTMLElement>("[data-policy-band]")!.scrollIntoView({ block: "nearest" });
  await expect(escapes(surface), `${code}: nothing scrolls sideways or clips`).toEqual([]);
  return panel;
}

/** 1.1 Review: everything can be cleared. "Review" opens the first host. */
export const ReviewAll = meta.story({
  render: scene("1.1"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "1.1");
    await userEvent.click(within(panel).getByRole("button", { name: "Review" }));
    await expect(calls.action).toHaveBeenCalledTimes(1);
  },
});
export const ReviewAllNarrow = ReviewAll.extend(narrow);

/** 1.2 Restricted: some inputs can never be cleared, so the action is New chat. */
export const RestrictedSome = meta.story({
  render: scene("1.2"),
  play: async ({ canvasElement }) => {
    await looksRight(canvasElement, "1.2");
  },
});
export const RestrictedSomeNarrow = RestrictedSome.extend(narrow);

/** 1.3 Restricted: recording failed. A red reason line under the band. */
export const RecordingFailed = meta.story({
  render: scene("1.3"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "1.3");
    await expect(panel.querySelector("[data-policy-reason]")!.textContent).toBe(
      SCENES["1.3"].reason,
    );
  },
});
export const RecordingFailedNarrow = RecordingFailed.extend(narrow);

/** 1.4 Recording: input still arriving. A tinted band and no action. */
export const RecordingArriving = meta.story({
  render: scene("1.4"),
  play: async ({ canvasElement }) => {
    await looksRight(canvasElement, "1.4");
  },
});
export const RecordingArrivingNarrow = RecordingArriving.extend(narrow);

/** 1.5 Recording: waiting for the host. Wait, don't leave: no New chat. */
export const RecordingWaiting = meta.story({
  render: scene("1.5"),
  play: async ({ canvasElement }) => {
    await looksRight(canvasElement, "1.5");
  },
});
export const RecordingWaitingNarrow = RecordingWaiting.extend(narrow);

/** 1.6 Unknown: reading. Placeholder rows, never "nothing to review". */
export const UnknownReading = meta.story({
  render: scene("1.6"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "1.6");
    await expect(panel.textContent).not.toMatch(/nothing to review/i);
  },
});
export const UnknownReadingNarrow = UnknownReading.extend(narrow);

/** 1.7 Unknown: offline, the last read dimmed and read-only. */
export const UnknownOffline = meta.story({
  render: scene("1.7"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "1.7");
    await expect(
      panel.querySelectorAll("[data-policy-list] button"),
      "no row action while offline",
    ).toHaveLength(0);
    for (const filter of panel.querySelectorAll("[data-filter]"))
      await expect(filter, "the filters are inert").toBeDisabled();
  },
});
export const UnknownOfflineNarrow = UnknownOffline.extend(narrow);

/** 1.8 Unknown: couldn't read. Refresh, because a fresh read can help. */
export const UnknownUnavailable = meta.story({
  render: scene("1.8"),
  play: async ({ canvasElement }) => {
    await looksRight(canvasElement, "1.8");
  },
});
export const UnknownUnavailableNarrow = UnknownUnavailable.extend(narrow);

/** 1.9 Normal, with history. No tooltip link, no action; Undo stays. */
export const NormalHistory = meta.story({
  render: scene("1.9"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "1.9");
    await expect(panel.querySelector("[data-policy-limits]"), "no tooltip in normal").toBeNull();
    await expect(
      within(panel).getByRole("button", { name: "Undo harbor.ithaca.example" }),
    ).toBeVisible();
  },
});
export const NormalHistoryNarrow = NormalHistory.extend(narrow);

/** 1.10 Normal, no untrusted input: no counts, no list, only spend. */
export const NormalQuiet = meta.story({
  render: scene("1.10"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "1.10");
    await expect(panel.querySelector("[data-policy-filters]")).toBeNull();
    await expect(panel.querySelector("[data-policy-list]")).toBeNull();
  },
});
export const NormalQuietNarrow = NormalQuiet.extend(narrow);

/** 2.1 Filter: to review. The note names the filter and offers Show all. */
export const FilterReview = meta.story({
  render: scene("2.1"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "2.1");
    await expect(within(panel).getByRole("button", { name: "4 to review" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(panel.querySelector("[data-policy-note]")!.textContent).toBe(
      "Showing to review only · 1 hostShow all",
    );
  },
});
export const FilterReviewNarrow = FilterReview.extend(narrow);

/** 2.2 Filter: blocked. Blocked hosts still open a detail view. */
export const FilterBlocked = meta.story({
  render: scene("2.2"),
  play: async ({ canvasElement }) => {
    await looksRight(canvasElement, "2.2");
  },
});
export const FilterBlockedNarrow = FilterBlocked.extend(narrow);

/** 2.3 Filter left empty: the active filter stays, at 0, so the list doesn't jump. */
export const FilterEmptied = meta.story({
  render: scene("2.3"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "2.3");
    await expect(within(panel).getByRole("button", { name: "0 rules" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  },
});
export const FilterEmptiedNarrow = FilterEmptied.extend(narrow);

/** 2.4 Mixed host: sorted as "to review", the meta line counts both. */
export const MixedHost = meta.story({
  render: scene("2.4"),
  play: async ({ canvasElement }) => {
    await looksRight(canvasElement, "2.4");
  },
});
export const MixedHostNarrow = MixedHost.extend(narrow);

/**
 * 2.5 Not only network, redrawn after ruling 4: hosts group, and every other
 * input is its own row labelled by its source, with no path, file or account.
 */
export const NotOnlyNetwork = meta.story({
  render: scene("2.5"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "2.5");
    await expect(
      [...panel.querySelectorAll("[data-policy-row-label]")].map((l) => l.textContent),
    ).toEqual([
      "harbor.ithaca.example",
      "Workspace read",
      "Chat attachment",
      "Unknown source",
      "pylos.example",
    ]);
  },
});
export const NotOnlyNetworkNarrow = NotOnlyNetwork.extend(narrow);

/** 2.6 Long lists: the first 20, then "Show 20 more hosts (N left)". */
export const LongList = meta.story({
  render: scene("2.6"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "2.6");
    calls.more.mockClear();
    await userEvent.click(
      within(panel).getByRole("button", { name: "Show 20 more hosts (46 left)" }),
    );
    await expect(calls.more).toHaveBeenCalledTimes(1);
  },
});
export const LongListNarrow = LongList.extend(narrow);

/** 2.7 Opened from a step mark: the targeted rows highlighted, focus on the first. */
export const FromStepMark = meta.story({
  render: scene("2.7"),
  parameters: { focusRow: true },
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "2.7");
    await expect(panel.querySelectorAll("[data-highlighted]")).toHaveLength(2);
    await waitFor(() =>
      expect(
        within(panel).getByRole("button", { name: /^To review: harbor\.ithaca\.example/ }),
      ).toHaveFocus(),
    );
  },
});
export const FromStepMarkNarrow = FromStepMark.extend(narrow);

/** 4.6 Receipts in the list: Undo on a saved rule, Check on an unconfirmed one. */
export const Receipts = meta.story({
  render: scene("4.6"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "4.6");
    await expect(
      within(panel)
        .getAllByRole("button", { name: /^(Undo|Check) / })
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Undo harbor.ithaca.example", "Undo tides.ithaca.example", "Check pylos.example"]);
  },
});
export const ReceiptsNarrow = Receipts.extend(narrow);

/** Opens the tooltip with a tap, the way the baselines show it. */
async function tapTooltip(panel: HTMLElement) {
  const trigger = within(panel).getByRole("button", { name: "What's limited?" });
  await userEvent.click(trigger);
  await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "true"));
  return within(panel).getByRole("group", { name: "While restricted" });
}

/** 5.1 Tooltip: the three lines that hold everywhere, and "Exact rules". */
export const TooltipRestricted = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "5.1");
    const tip = await tapTooltip(panel);
    await expect([...tip.querySelectorAll("li")].map((li) => li.textContent)).toEqual(
      LIMITS.map((l) => l.text),
    );
    await expect(escapes(surfaceOf(canvasElement)), "the tooltip stays inside").toEqual([]);
    tip.scrollIntoView({ block: "nearest" });
    await expect(smallTargets(tip), "Exact rules reaches 44px").toEqual([]);
    panel.querySelector<HTMLElement>("[data-policy-band]")!.scrollIntoView({ block: "nearest" });
  },
});
export const TooltipRestrictedNarrow = TooltipRestricted.extend(narrow);

/** 5.2 Tooltip with extras: a voice turn, Gmail allowances, Strict. */
export const TooltipExtras = meta.story({
  render: scene("5.2"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "5.2");
    const tip = await tapTooltip(panel);
    await expect(tip.querySelectorAll("li")).toHaveLength(5);
    await expect(escapes(surfaceOf(canvasElement)), "the tooltip stays inside").toEqual([]);
  },
});
export const TooltipExtrasNarrow = TooltipExtras.extend(narrow);

/** 5.3 Spend: today past its warn mark, in gold and in words. */
export const SpendWarned = meta.story({
  render: scene("5.3"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "5.3");
    await expect(
      panel.querySelector("[data-spend-figure='today'] [data-spend-caption]")!.textContent,
    ).toBe("today · warned at $2k");
  },
});
export const SpendWarnedNarrow = SpendWarned.extend(narrow);

/** 5.4 Spend: the turn stopped, and today not reported: "—", never $0. */
export const SpendStopped = meta.story({
  render: scene("5.4"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "5.4");
    const today = panel.querySelector<HTMLElement>("[data-spend-figure='today']")!;
    await expect(today.querySelector("[data-spend-value]")!.textContent).toBe("—");
    await expect(today.textContent).toContain("not reported");
    await expect(today.textContent).not.toContain("$0");
    await expect(
      panel.querySelector("[data-spend-figure='turn'] [data-spend-caption]")!.textContent,
    ).toBe("turn · stopped at $200");
  },
});
export const SpendStoppedNarrow = SpendStopped.extend(narrow);

/**
 * 5.5 The 320px sheet: the same parts, the as-of label and the coverage note
 * drawn, and nothing scrolls sideways or clips.
 */
export const PhoneSheet = meta.story({
  render: scene("5.5"),
  play: async ({ canvasElement }) => {
    const panel = await looksRight(canvasElement, "5.5");
    await expect(panel.querySelector("[data-policy-as-of]")!.textContent).toBe(" · as of 09:02");
    await expect(panel.querySelector("[data-policy-spend-note]")!.textContent).toBe(
      "Web search and the host's relays are not metered.",
    );
    const surface = surfaceOf(canvasElement);
    await expect(surface.scrollWidth, "no sideways scroll").toBeLessThanOrEqual(
      surface.clientWidth,
    );
  },
});
export const PhoneSheetNarrow = PhoneSheet.extend(narrow);

/* ── Behaviour: the tooltip, the filters, reduced motion ────────────────── */

const triggerIn = (panel: HTMLElement) =>
  within(panel).getByRole("button", { name: "What's limited?" });
const tipIn = (panel: HTMLElement) => panel.querySelector<HTMLElement>("[data-policy-tip]")!;

/** The tooltip opens on hover, and closes when the pointer leaves. */
export const TooltipHover = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await expect(tipIn(panel)).not.toBeVisible();
    await userEvent.hover(trigger);
    await waitFor(() => expect(tipIn(panel), "hover opens it").toBeVisible());
    await userEvent.unhover(trigger);
    await waitFor(() => expect(tipIn(panel), "leaving closes it").not.toBeVisible());
  },
});

/** The tooltip opens on keyboard focus, and closes when focus leaves it. */
export const TooltipFocus = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await expect(tipIn(panel)).not.toBeVisible();
    // From the title, the first stop is the tooltip's trigger.
    await userEvent.tab();
    await expect(trigger).toHaveFocus();
    await waitFor(() => expect(tipIn(panel), "focus opens it").toBeVisible());
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    // Into the tooltip and out past it.
    await userEvent.tab();
    await expect(within(tipIn(panel)).getByRole("button", { name: "Exact rules" })).toHaveFocus();
    await userEvent.tab();
    await waitFor(() => expect(tipIn(panel), "focus leaving closes it").not.toBeVisible());
  },
});

/** The tooltip opens on a tap, and a second tap closes it. */
export const TooltipTap = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await userEvent.pointer({ keys: "[TouchA]", target: trigger });
    await waitFor(() => expect(tipIn(panel), "a tap opens it").toBeVisible());
    await userEvent.pointer({ keys: "[TouchA]", target: trigger });
    await waitFor(() => expect(tipIn(panel), "a second tap closes it").not.toBeVisible());
  },
});
export const TooltipTapNarrow = TooltipTap.extend(narrow);

/** Escape closes the tooltip, and the panel stays open. */
export const TooltipEscape = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await userEvent.click(trigger);
    await waitFor(() => expect(tipIn(panel)).toBeVisible());
    trigger.focus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(tipIn(panel), "Escape closes the tooltip").not.toBeVisible());
    await expect(panelOf(canvasElement), "the panel stays open").not.toBeNull();
    await expect(trigger, "focus stays on the trigger").toHaveFocus();
    // A second Escape, with nothing open inside, closes the panel.
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(panelOf(canvasElement), "then Escape closes the panel").toBeNull());
  },
});
export const TooltipEscapeNarrow = TooltipEscape.extend(narrow);

/** Moving the pointer away does not hide a tooltip that holds keyboard focus. */
export const TooltipHoverKeepsFocus = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await userEvent.hover(trigger);
    await waitFor(() => expect(tipIn(panel), "hover opens it").toBeVisible());
    await userEvent.tab();
    await userEvent.tab();
    const exact = within(tipIn(panel)).getByRole("button", { name: "Exact rules" });
    await expect(exact).toHaveFocus();
    await userEvent.unhover(trigger);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expect(tipIn(panel), "focus inside keeps it open").toBeVisible();
    await expect(exact).toHaveFocus();
  },
});

/** A press dragged off the trigger leaves keyboard focus able to open it. */
export const TooltipDragOff = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    const heading = panel.querySelector<HTMLElement>("[data-policy-heading]")!;
    await userEvent.pointer([
      { keys: "[MouseLeft>]", target: trigger },
      { target: heading },
      { keys: "[/MouseLeft]", target: heading },
    ]);
    heading.focus();
    await waitFor(() => expect(tipIn(panel)).not.toBeVisible());
    await userEvent.tab();
    await expect(trigger).toHaveFocus();
    await waitFor(() => expect(tipIn(panel), "focus opens it").toBeVisible());
  },
});

/** A modal opened above the panel keeps its own Escape; the tooltip ignores it. */
export const TooltipUnderModal = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await userEvent.hover(trigger);
    await waitFor(() => expect(tipIn(panel), "hover opens it").toBeVisible());
    const modal = document.createElement("dialog");
    const inside = document.createElement("button");
    inside.textContent = "Inside the modal";
    modal.append(inside);
    canvasElement.append(modal);
    const seen: boolean[] = [];
    modal.addEventListener("keydown", (event) => seen.push(event.defaultPrevented));
    try {
      modal.showModal();
      inside.focus();
      await userEvent.keyboard("{Escape}");
      await expect(seen, "the modal gets Escape, untaken").toEqual([false]);
      await expect(tipIn(panel), "the tooltip under it stays").toBeVisible();
    } finally {
      modal.close();
      modal.remove();
      await userEvent.unhover(trigger);
    }
  },
});

/** Escape after a hover, with focus still on the panel, closes only the tooltip. */
export const TooltipHoverEscape = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await userEvent.hover(trigger);
    await waitFor(() => expect(tipIn(panel), "hover opens it").toBeVisible());
    await expect(trigger, "focus is not on the trigger").not.toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(tipIn(panel), "Escape closes the tooltip").not.toBeVisible());
    await expect(panelOf(canvasElement), "the panel stays open").not.toBeNull();
    await userEvent.unhover(trigger);
  },
});

/** Escape from inside the tooltip closes it and leaves it closed on the trigger. */
export const TooltipEscapeFromInside = meta.story({
  render: scene("5.1"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const trigger = triggerIn(panel);
    await userEvent.tab();
    await expect(trigger).toHaveFocus();
    await userEvent.tab();
    const exact = within(tipIn(panel)).getByRole("button", { name: "Exact rules" });
    await expect(exact).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect(trigger, "focus returns to the trigger").toHaveFocus();
    await waitFor(() => expect(tipIn(panel), "Escape closes the tooltip").not.toBeVisible());
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(panelOf(canvasElement), "the panel stays open").not.toBeNull();
  },
});

/** The filters: single select; pressing the active one asks for none. */
function FilterToggle() {
  const [active, setActive] = useState<PolicyFilter | null>(null);
  return (
    <div style={{ width: 360 }}>
      <PolicyFilters
        total={34}
        counts={{ review: 4, blocked: 30, rules: 1 }}
        active={active}
        onFilter={(next) => {
          calls.filter(next);
          setActive(next);
        }}
      />
    </div>
  );
}

export const FiltersSingleSelect = meta.story({
  render: () => <FilterToggle />,
  play: async ({ canvas }) => {
    calls.filter.mockClear();
    const toolbar = canvas.getByRole("toolbar", { name: "Filter inputs" });
    await expect(
      within(toolbar).queryByText("total"),
      "the total is outside the toolbar",
    ).toBeNull();
    const review = canvas.getByRole("button", { name: "4 to review" });
    const blocked = canvas.getByRole("button", { name: "30 blocked" });
    await userEvent.click(review);
    await expect(review).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(blocked);
    await expect(review).toHaveAttribute("aria-pressed", "false");
    await expect(blocked).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(blocked);
    await expect(blocked, "pressing the active filter clears it").toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(calls.filter.mock.calls).toEqual([["review"], ["blocked"], [null]]);
    // One tab stop; the arrow keys move along the toolbar.
    review.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(blocked).toHaveFocus();
    await userEvent.keyboard("{End}");
    await expect(canvas.getByRole("button", { name: "1 rules" })).toHaveFocus();
  },
});

/** The tab stop follows the arrow keys, not the active filter. */
export const FiltersRovingTabStop = meta.story({
  render: () => <FilterToggle />,
  play: async ({ canvas }) => {
    const review = canvas.getByRole("button", { name: "4 to review" });
    const blocked = canvas.getByRole("button", { name: "30 blocked" });
    await userEvent.click(review);
    await expect(review).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{ArrowRight}");
    await expect(blocked).toHaveFocus();
    await expect(blocked, "the focused filter is the tab stop").toHaveAttribute("tabindex", "0");
    await expect(review, "the active one is not a second stop").toHaveAttribute("tabindex", "-1");
  },
});

/** Recording: the band's glyph pulses under normal motion. */
export const RecordingPulse = meta.story({
  render: scene("1.4"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const glyph = panel.querySelector<HTMLElement>(".bk-policy-band-glyph")!;
    const pulses = glyph.getAnimations().filter((a) => a instanceof CSSAnimation);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches)
      await expect(pulses, "reduced motion: no pulse").toHaveLength(0);
    else await expect(pulses.length, "the recording glyph pulses").toBeGreaterThan(0);
  },
});

/** Under reduced motion the recording glyph is static. */
export const RecordingReducedMotion = meta.story({
  render: () => (
    <div data-motion="reduce" style={{ width: "100%" }}>
      <Overview scene={SCENES["1.4"]} phone={false} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const glyph = panel.querySelector<HTMLElement>(".bk-policy-band-glyph")!;
    await expect(getComputedStyle(glyph).animationName, "no animation").toBe("none");
    await expect(
      glyph.getAnimations().filter((a) => a instanceof CSSAnimation),
      "no pulse runs",
    ).toHaveLength(0);
  },
});
