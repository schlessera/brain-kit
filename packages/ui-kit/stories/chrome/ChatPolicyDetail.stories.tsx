import preview from "#.storybook/preview";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { ChatPolicyPanel, PolicyDisc } from "../../src/chrome/ChatPolicy.js";
import {
  PolicyHostDetail,
  PolicyInnerView,
  PolicyRuleScreen,
  type PolicyHostDetailProps,
  type PolicyInnerViewProps,
  type PolicyOccurrence,
  type PolicyRuleScreenProps,
  type PolicyScopeOption,
} from "../../src/chrome/ChatPolicyDetail.js";
import {
  PolicyFilters,
  PolicyHostList,
  PolicyHostRow,
} from "../../src/chrome/ChatPolicyOverview.js";
import { viewportAt } from "../_viewports.js";
import { escapes, smallTargets, targets } from "../google/_gmail.js";

/**
 * The chat policy panel's inner views (#5982, epic #5914): a host's detail
 * (sheet 3), the rule screen (sheet 4) and the 320px drill-in (5.6), drawn in
 * `ChatPolicyPanel` in place of the overview. One story per numbered state,
 * as the desktop popover and, as `…Narrow`, as the 320px bottom sheet. The
 * panel opens straight into the state's view; Back leads to the overview.
 * Example content is the Odysseus world on its pinned 2026-07-12: the pages
 * and signals fetched while the raft's sailing notice was drafted. Three
 * states follow the maintainer's rulings rather than the sheet: an accept
 * settles a host's inputs together (3.6, 3.7), and an input that is not a
 * network input is one input labelled by its source (3.9). Two have no
 * design number (#6025): a turn's inputs of one source, each with its step
 * and its own Accept (3.10), and the same group where the host offers one
 * Accept for all of it (3.11).
 */

const calls = {
  show: fn(),
  accept: fn(),
  rule: fn(),
  plain: fn(),
  scope: fn(),
  save: fn(),
  switched: fn(),
};

const HARBOR = "harbor.ithaca.example";
const SIGNALS = "signals.pharos.example";

const review = (time: string, meta: string): PolicyOccurrence => ({
  id: time,
  state: "review",
  time,
  meta,
  onShow: calls.show,
});

const HARBOR_FOUR: PolicyOccurrence[] = [
  review("Yesterday 22:41", "http · :80"),
  review("Today 08:27", "http · :80"),
  review("Today 08:40", "http · :80"),
  review("Today 09:02", "http · :80"),
];

/** A turn's input of one source: its step, as the transcript labels it, and its own Accept. */
const grouped = (
  time: string,
  tool: string,
  argument: string | undefined,
  meta?: string,
): PolicyOccurrence => ({
  ...review(time, meta ?? ""),
  meta,
  step: { tool, argument },
  accept: { onPress: calls.accept, ariaLabel: `Accept the input from ${time}` },
});

const WORKSPACE_SEARCHES: PolicyOccurrence[] = [
  grouped("Today 09:41", "Grep", "suitors* knowledge/", "files in a workspace"),
  grouped("Today 09:38", "Grep", "loom|shroud journal/", "files in a workspace"),
  grouped("Today 09:33", "Glob", "**/ithaca-*.md", "files in a workspace"),
  grouped("Today 09:30", "brain_search", "the bow of Odysseus", "files in a workspace"),
];

const GMAIL_READS: PolicyOccurrence[] = [
  grouped("Today 08:41", "Gmail search", "“from:penelope subject:‘the loom’”"),
  grouped("Today 08:40", "Gmail", "thread · 5 messages"),
  grouped("Today 08:40", "Gmail", "message"),
];

const PROXY_SAW = "The proxy saw these connections but couldn't tell which tool opened them.";

/** A host-detail state: its strip and its detail. */
interface DetailScene {
  kind: "detail";
  status: string;
  tone?: PolicyInnerViewProps["statusTone"];
  detail: Omit<PolicyHostDetailProps, "primary" | "secondary"> & {
    primary?: Action;
    secondary?: Action;
  };
}
interface Action {
  label: string;
  look?: "fill" | "rule" | "plain";
  disabled?: boolean;
  /** Opens the rule screen. */
  rule?: boolean;
}
/** A rule-screen state: the host it is for and its starting values. */
interface RuleScene {
  kind: "rule";
  host: string;
  scopes: PolicyScopeOption[];
  value: string;
  trust: boolean;
  send: boolean;
  effects: PolicyRuleScreenProps["effects"];
  warning?: string;
  notConfirmed?: string;
  save: { label: string; disabled?: boolean };
}
type Scene = DetailScene | RuleScene;

const ALWAYS: Action = { label: "Always allow…", look: "rule", rule: true };

const ITHACA_SCOPES = (host: string, exact: string, notYet = false): PolicyScopeOption[] => [
  {
    value: "domain",
    label: "*.ithaca.example",
    sublabel: "every host under ithaca.example",
    tag: notYet ? "not-yet" : "broad",
    disabled: notYet ? "needs host support" : undefined,
  },
  { value: "host", label: host, sublabel: "this host, any port", tag: "recommended" },
  { value: "exact", label: exact, sublabel: "this exact address" },
];

const RULE_EFFECTS: PolicyRuleScreenProps["effects"] = [
  { will: true, text: "Accept 4 inputs in this chat" },
  { will: true, text: "Trust it in every future chat" },
  { will: false, text: "Not lift this chat's restriction (30 others)" },
];

const SCENES = {
  "3.1": {
    kind: "detail",
    status: "4 to review",
    detail: {
      source: "Network",
      label: HARBOR,
      summary: PROXY_SAW,
      occurrences: HARBOR_FOUR,
      primary: { label: "Accept 4" },
      secondary: ALWAYS,
    },
  },
  "3.2": {
    kind: "detail",
    status: "3 to review · 1 blocked",
    detail: {
      source: "Tide tables result",
      label: "tides.ithaca.example",
      summary: "Results from the tide tables tool in this chat.",
      occurrences: [
        review("Today 10:12", "tide search"),
        review("Today 10:05", "tide search"),
        review("Today 09:58", "Read chart #4421"),
        {
          id: "Today 09:41",
          state: "blocked",
          time: "Today 09:41",
          meta: "Delivery not confirmed",
          onShow: calls.show,
        },
      ],
      primary: { label: "Accept 3" },
      secondary: ALWAYS,
    },
  },
  "3.3": {
    kind: "detail",
    status: "26 blocked",
    tone: "muted",
    detail: {
      source: "Network",
      label: SIGNALS,
      summary: "Signal downloads seen by the proxy.",
      seenCount: 26,
      occurrences: [
        { id: "a", state: "blocked", time: "Today 08:31:58", meta: "not confirmed", repeat: 18 },
        { id: "b", state: "blocked", time: "Today 08:31:57", meta: "not confirmed", repeat: 8 },
      ],
      reason: {
        kind: "blocked",
        text: "These were never confirmed as delivered, so they can't be accepted. A rule still trusts this host from now on.",
      },
      primary: { label: "Always allow…", look: "fill", rule: true },
      secondary: { label: "New chat" },
    },
  },
  "3.4": {
    kind: "detail",
    status: "Arriving",
    detail: {
      source: "Network",
      label: "cellar.ithaca.example",
      summary: "A download that is still in progress.",
      occurrences: [
        { id: "now", state: "arriving", time: "Now", meta: "arriving", onShow: calls.show },
      ],
      reason: {
        kind: "arriving",
        text: "Still arriving. You can accept it when delivery finishes.",
      },
      primary: { label: "Accept", disabled: true },
      secondary: ALWAYS,
    },
  },
  "3.5": {
    kind: "detail",
    status: "4 to review",
    detail: {
      source: "Network",
      label: HARBOR,
      summary: PROXY_SAW,
      occurrences: HARBOR_FOUR.slice(0, 2),
      reason: {
        kind: "unavailable",
        text: "Only the signed-in owner can accept inputs. (Reviews off: “This host hasn't enabled safety reviews.”)",
      },
    },
  },
  "3.6": {
    kind: "detail",
    status: "Accepting 4",
    tone: "teal",
    detail: {
      source: "Network",
      label: HARBOR,
      summary: PROXY_SAW,
      occurrences: HARBOR_FOUR.map((o) => ({ ...o, state: "accepting", meta: "accepting" })),
      primary: { label: "Accepting…", disabled: true },
    },
  },
  "3.7": {
    kind: "detail",
    status: "4 unknown",
    detail: {
      source: "Network",
      label: HARBOR,
      summary: PROXY_SAW,
      occurrences: HARBOR_FOUR.map((o) => ({ ...o, state: "unknown", meta: "result unknown" })),
      reason: {
        kind: "unknown",
        text: "The host didn't confirm the accept. Refresh to see where it stands.",
      },
      primary: { label: "Refresh", look: "plain" },
    },
  },
  "3.8": {
    kind: "detail",
    status: "1 to review",
    detail: {
      source: "Web fetch",
      label: "sparta.example",
      summary: "A page fetched during this turn.",
      facts: [
        {
          label: "Tool",
          text: "Unknown. More than one tool used this call ID, so none is proven to be the source.",
        },
        {
          label: "Detail",
          text: "Some source detail has expired. The input and any decision stay recorded.",
        },
      ],
      occurrences: [{ ...review("Today 09:12", "web fetch"), highlighted: true }],
      primary: { label: "Accept" },
      secondary: ALWAYS,
    },
  },
  "3.9": {
    kind: "detail",
    status: "1 to review",
    detail: {
      source: "Input",
      label: "Workspace read",
      summary: "A matched path is in the workspace. Its external origin wasn't verified.",
      occurrences: [review("Today 09:30", "read")],
      primary: { label: "Accept" },
      secondary: { label: "Trusted sources", look: "plain" },
    },
  },
  "4.1": {
    kind: "rule",
    host: HARBOR,
    scopes: ITHACA_SCOPES(HARBOR, "http://harbor.ithaca.example:80"),
    value: "host",
    trust: true,
    send: false,
    effects: RULE_EFFECTS,
    save: { label: "Save rule" },
  },
  "4.2": {
    kind: "rule",
    host: SIGNALS,
    scopes: [
      {
        value: "domain",
        label: "*.pharos.example",
        sublabel: "every host under pharos.example",
        tag: "broad",
      },
      { value: "host", label: SIGNALS, sublabel: "this host, any port", tag: "recommended" },
      {
        value: "exact",
        label: "https://signals.pharos.example:443",
        sublabel: "this exact address",
      },
    ],
    value: "host",
    trust: true,
    send: false,
    effects: [
      { will: true, text: "Trust it in every future chat" },
      { will: false, text: "Not clear the 26 here: they were never confirmed" },
      { will: false, text: "Not lift this chat's restriction" },
    ],
    save: { label: "Save rule" },
  },
  "4.3": {
    kind: "rule",
    host: HARBOR,
    scopes: ITHACA_SCOPES(HARBOR, "http://harbor.ithaca.example:80"),
    value: "domain",
    trust: true,
    send: true,
    effects: RULE_EFFECTS,
    warning:
      "Covers every ithaca.example host, and restricted chats can send data to them without asking.",
    save: { label: "Save rule for *.ithaca.example" },
  },
  "4.4": {
    kind: "rule",
    host: HARBOR,
    scopes: ITHACA_SCOPES(HARBOR, "http://harbor.ithaca.example:80", true),
    value: "host",
    trust: true,
    send: false,
    effects: RULE_EFFECTS,
    save: { label: "Save rule" },
  },
  "4.5": {
    kind: "rule",
    host: HARBOR,
    scopes: ITHACA_SCOPES(HARBOR, "http://harbor.ithaca.example:80"),
    value: "host",
    trust: true,
    send: false,
    effects: RULE_EFFECTS,
    notConfirmed:
      "Couldn't confirm the rule was saved. Nothing was accepted. Check again from the list.",
    save: { label: "Saving rule…", disabled: true },
  },
  "5.6": {
    kind: "detail",
    status: "4 to review",
    detail: {
      source: "Network",
      label: HARBOR,
      summary: PROXY_SAW,
      occurrences: HARBOR_FOUR.slice(0, 3),
      primary: { label: "Accept 4" },
      secondary: { ...ALWAYS, label: "Always…" },
    },
  },
  "3.10": {
    kind: "detail",
    status: "4 to review",
    detail: {
      source: "Inputs",
      label: "Search result · files in a workspace",
      summary:
        "A matched path is in the workspace. Its external origin wasn't verified. 4 inputs from turn 4, 9:30–9:41 AM.",
      seenCount: 4,
      occurrences: WORKSPACE_SEARCHES,
      primary: { label: "Trusted sources", look: "plain" },
    },
  },
  "3.11": {
    kind: "detail",
    status: "3 to review",
    detail: {
      source: "Inputs",
      label: "Gmail content",
      summary: "Gmail content in this chat. 3 inputs from turn 4, 8:40–8:41 AM.",
      seenCount: 3,
      occurrences: GMAIL_READS,
      primary: { label: "Accept 3" },
      secondary: { label: "Trusted sources", look: "plain" },
    },
  },
  /** 3.1 with a long history (no design state): its actions sit below the fold. */
  "3.1 long": {
    kind: "detail",
    status: "12 to review",
    detail: {
      source: "Network",
      label: HARBOR,
      summary: PROXY_SAW,
      occurrences: Array.from({ length: 12 }, (_, i) =>
        review(`Today 09:${String(47 - i * 3).padStart(2, "0")}`, "harbor search"),
      ),
      primary: { label: "Accept 12" },
      secondary: ALWAYS,
    },
  },
} satisfies Record<string, Scene>;

type Code = keyof typeof SCENES;

/** The overview the views lead back to: enough hosts that the list scrolls. */
const HOSTS = [
  HARBOR,
  "tides.ithaca.example",
  SIGNALS,
  "cellar.ithaca.example",
  "sparta.example",
  "pylos.example",
  "ogygia-shipyard.example",
  "scheria.example",
  "aeolia.example",
  "troy-archive.example",
  "calypso-charts.example",
  "phaeacia-port.example",
  "cyclops-cave.example",
  "circe-isle.example",
  "sirens-strait.example",
  "thrinacia.example",
  "mentor-letters.example",
  "telemachus-notes.example",
  "eumaeus-farm.example",
  "argos-kennel.example",
];

/** A rule screen with its own state: scope, switches, save. */
function Rule({ scene }: { scene: RuleScene }) {
  const [value, setValue] = useState(scene.value);
  const [trust, setTrust] = useState(scene.trust);
  const [send, setSend] = useState(scene.send);
  return (
    <PolicyRuleScreen
      scopes={scene.scopes}
      value={value}
      onScope={(next) => {
        calls.scope(next);
        setValue(next);
      }}
      switches={[
        {
          label: "Trust what it sends back",
          description: "Its input won't restrict a chat",
          on: trust,
          onChange: (on) => {
            calls.switched("trust", on);
            setTrust(on);
          },
        },
        {
          label: "Let restricted chats send to it",
          description: "Outward actions to it won't ask",
          on: send,
          onChange: (on) => {
            calls.switched("send", on);
            setSend(on);
          },
        },
      ]}
      effects={scene.effects}
      warning={scene.warning}
      notConfirmed={scene.notConfirmed}
      save={{ ...scene.save, onPress: calls.save }}
    />
  );
}

function View({
  code,
  go,
  highlightRef,
}: {
  code: Code;
  go: (next: Code | null) => void;
  highlightRef: RefObject<HTMLLIElement | null>;
}) {
  const scene: Scene = SCENES[code];
  if (scene.kind === "rule")
    return (
      <PolicyInnerView
        key={code}
        backLabel={scene.host}
        onBack={() => go(code === "4.2" ? "3.3" : "3.1")}
      >
        <Rule scene={scene} />
      </PolicyInnerView>
    );
  const action = (a: Action | undefined) =>
    a
      ? {
          label: a.label,
          look: a.look,
          disabled: a.disabled,
          onPress: () => {
            if (a.rule) {
              calls.rule(code);
              go(code === "3.3" ? "4.2" : "4.1");
            } else (a.look === "plain" || a.look === "rule" ? calls.plain : calls.accept)(a.label);
          },
        }
      : undefined;
  return (
    <PolicyInnerView
      key={code}
      backLabel="Inputs"
      onBack={() => go(null)}
      status={scene.status}
      statusTone={scene.tone}
    >
      <PolicyHostDetail
        {...scene.detail}
        primary={action(scene.detail.primary)}
        secondary={action(scene.detail.secondary)}
        highlightRef={highlightRef}
      />
    </PolicyInnerView>
  );
}

/** The disc, the panel, its overview of twelve hosts, and the inner view. */
function Detail({
  start,
  phone,
  children,
}: {
  start: Code | null;
  phone: boolean;
  children?: ReactNode;
}) {
  const disc = useRef<HTMLButtonElement>(null);
  const highlight = useRef<HTMLLIElement | null>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<Code | null>(start);
  const marked = view === "3.8";
  return (
    <div
      data-policy-frame=""
      style={{
        position: "relative",
        width: "100%",
        height: phone ? 200 : 900,
        background: "var(--bk-color-canvas)",
      }}
    >
      <PolicyDisc
        ref={disc}
        state="review"
        count={12}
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
        state="review"
        count={12}
        initialFocus={marked ? (highlight as RefObject<HTMLElement | null>) : undefined}
        band={{ onAction: calls.plain }}
        filters={
          <PolicyFilters total={30} counts={{ review: 12, blocked: 18 }} onFilter={calls.plain} />
        }
        list={
          <PolicyHostList>
            {HOSTS.map((host, i) => (
              <PolicyHostRow
                key={host}
                state="review"
                label={host}
                meta={`${i + 2} times · last 09:0${i % 10} · tool unknown`}
                onOpen={() => setView("3.1")}
              />
            ))}
          </PolicyHostList>
        }
        view={view ? <View code={view} go={setView} highlightRef={highlight} /> : undefined}
        onClose={() => setOpen(false)}
      />
      {children}
    </div>
  );
}

const meta = preview.meta({
  title: "Chrome/ChatPolicyDetail",
  parameters: { stageWidth: 900 },
});

/** A state's story body: the popover, or the sheet when the story is narrow. */
const scene =
  (code: Code | null) => (_args: unknown, context: { parameters: Record<string, unknown> }) => (
    <Detail start={code} phone={context.parameters.policyPhone === true} />
  );

/** The 320px phone: the viewport and the sheet. */
const narrow = {
  globals: viewportAt(320),
  parameters: { stageWidth: "none", policyPhone: true },
};

const panelOf = (root: HTMLElement) =>
  root.ownerDocument.querySelector<HTMLElement>("[data-policy-panel]");

/** What scrolls the overview: the popover, or the sheet's body. */
function scrollerOf(panel: HTMLElement): HTMLElement {
  const overview = panel.querySelector<HTMLElement>("[data-policy-overview]")!;
  for (let at = overview.parentElement; at; at = at.parentElement) {
    const y = getComputedStyle(at).overflowY;
    if ((y === "auto" || y === "scroll") && at.scrollHeight > at.clientHeight) return at;
  }
  throw new Error("nothing scrolls the overview");
}

/** Opens the panel the way a person does, with a press on the disc. */
async function openPanel(canvasElement: HTMLElement): Promise<HTMLElement> {
  const disc = canvasElement.querySelector<HTMLElement>("button[aria-controls='policy-panel']")!;
  await userEvent.click(disc);
  await waitFor(() => expect(panelOf(canvasElement)).not.toBeNull());
  const panel = panelOf(canvasElement)!;
  await waitFor(() =>
    expect(getComputedStyle(panel).visibility, "the panel is placed").not.toBe("hidden"),
  );
  return panel;
}

const viewOf = (panel: HTMLElement) => panel.querySelector<HTMLElement>("[data-policy-view]")!;

/** Every control a view holds: buttons, the scope radios and the switches. */
const CONTROLS = "button, [role='button'], [role='radio'], a[href]";

const OCCURRENCE_WORDS = {
  review: "To review",
  arriving: "Arriving",
  blocked: "Blocked",
  accepted: "Accepted",
  accepting: "Accepting",
  unknown: "Result unknown",
} as const;

/**
 * What every state claims: the panel opens into the view with focus on Back,
 * the overview is hidden, every glyph and header state has its word, every
 * control reaches 44px under a coarse pointer, and nothing scrolls sideways.
 */
async function looksRight(canvasElement: HTMLElement, code: Code) {
  const s: Scene = SCENES[code];
  const panel = await openPanel(canvasElement);
  const view = viewOf(panel);
  await expect(view).toBeVisible();
  await expect(
    panel.querySelector("[data-policy-overview]"),
    "the overview is hidden",
  ).not.toBeVisible();
  const back = within(view).getByRole("button", { name: /^Back to / });
  if (code !== "3.8") await waitFor(() => expect(back, "focus opens on Back").toHaveFocus());
  if (s.kind === "detail") {
    await expect(back).toHaveAccessibleName("Back to Inputs");
    await expect(view.querySelector("[data-policy-view-status]")).toHaveTextContent(s.status);
    const rows = [...view.querySelectorAll<HTMLElement>("[data-occurrence]")];
    await expect(rows).toHaveLength(s.detail.occurrences.length);
    rows.forEach((row, i) => {
      const o = s.detail.occurrences[i]!;
      expect(row.querySelector(".bk-sr-only"), "the glyph's word").toHaveTextContent(
        `${OCCURRENCE_WORDS[o.state]}:`,
      );
    });
    await expect(Boolean(view.querySelector("[data-policy-facts]")), "facts only when given").toBe(
      Boolean(s.detail.facts),
    );
    await expect(
      Boolean(view.querySelector("[data-policy-detail-reason]")),
      "a reason only when given",
    ).toBe(Boolean(s.detail.reason));
    const actions = [s.detail.primary, s.detail.secondary].filter(Boolean) as Action[];
    const drawn = [...view.querySelectorAll<HTMLElement>("[data-policy-detail-actions] > *")];
    await expect(drawn.map((b) => b.textContent?.trim())).toEqual(actions.map((a) => a.label));
  } else {
    await expect(back).toHaveAccessibleName(`Back to ${s.host}`);
    const group = within(view).getByRole("radiogroup", { name: "Always allow…" });
    const radios = within(group).getAllByRole("radio");
    await expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(
      s.scopes.map((o) => String(o.value === s.value)),
    );
    for (const sw of within(view).getAllByRole("switch")) {
      await expect(sw).toHaveAccessibleDescription(/.+/);
    }
  }
  // Each group with what it measures: its controls and occurrence rows, and
  // Save on its own (a disabled Save is no control, so it is not measured).
  const MEASURED = `${CONTROLS}, [data-occurrence]`;
  const groups: [HTMLElement, string][] = [
    view.querySelector<HTMLElement>("[data-policy-view-strip]")!,
    ...view.querySelectorAll<HTMLElement>(
      "[data-policy-seen], [data-policy-detail-actions], [data-policy-scopes], [data-policy-switch]",
    ),
  ].map((group) => [group, MEASURED]);
  if (s.kind === "rule" && !s.save.disabled)
    groups.push([
      view.querySelector<HTMLElement>("[data-policy-rule]")!,
      ":scope > button, :scope > [role='button']",
    ]);
  if (s.kind === "detail")
    await expect(
      targets(view, "[data-occurrence]"),
      "every occurrence row is measured",
    ).toHaveLength(s.detail.occurrences.length);
  for (const [group, selector] of groups) {
    // Save is measured inside the whole rule screen, so bring Save itself
    // into sight, not the screen's middle.
    (selector.startsWith(":scope")
      ? group.querySelector<HTMLElement>(selector)!
      : group
    ).scrollIntoView({
      block: "center",
    });
    await expect(
      targets(group, selector).length + targets(group, "[role='switch']").length,
      "the group has something to measure",
    ).toBeGreaterThan(0);
    await expect(smallTargets(group, selector), "44px reach").toEqual([]);
    // A switch is the kit's Toggle, 38×22 painted with a 44×44 reach past it.
    for (const t of targets(group, "[role='switch']"))
      await expect(
        t.reach.width >= 43.5 && t.reach.height >= 43.5,
        `${t.name}: touch reach ${Math.round(t.reach.width)}×${Math.round(t.reach.height)}`,
      ).toBe(true);
  }
  const surface =
    panel.dataset.policyPanel === "sheet"
      ? panel.querySelector<HTMLElement>(".bk-overlay-surface")!
      : panel;
  await expect(escapes(surface), "nothing escapes the panel").toEqual([]);
  view.querySelector<HTMLElement>("[data-policy-view-strip]")!.scrollIntoView({ block: "nearest" });
}

/** One state's story body and play: the panel opens into the state's view. */
const state = (code: Code) => ({
  render: scene(code),
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) =>
    looksRight(canvasElement, code),
});

/** 3.1 · Can be accepted. */
export const CanBeAccepted = meta.story(state("3.1"));
export const CanBeAcceptedNarrow = CanBeAccepted.extend(narrow);
/** 3.2 · Mixed: some blocked. */
export const MixedBlocked = meta.story(state("3.2"));
export const MixedBlockedNarrow = MixedBlocked.extend(narrow);
/** 3.3 · Blocked only: "Always allow…" leads, New chat is the way out. */
export const BlockedOnly = meta.story(state("3.3"));
export const BlockedOnlyNarrow = BlockedOnly.extend(narrow);
/** 3.4 · Still arriving: Accept disabled, its reason directly above. */
export const StillArriving = meta.story(state("3.4"));
export const StillArrivingNarrow = StillArriving.extend(narrow);
/** 3.5 · Can't review here: no buttons, only the reason. */
export const CantReviewHere = meta.story(state("3.5"));
export const CantReviewHereNarrow = CantReviewHere.extend(narrow);
/** 3.6 · Accepting: every occurrence at once, all or nothing. */
export const Accepting = meta.story(state("3.6"));
export const AcceptingNarrow = Accepting.extend(narrow);
/** 3.7 · Result unknown: every occurrence, and Refresh. */
export const ResultUnknown = meta.story(state("3.7"));
export const ResultUnknownNarrow = ResultUnknown.extend(narrow);
/** 3.8 · Opened from a step mark: the occurrence highlighted and focused, two facts. */
export const FromStepMark = meta.story(state("3.8"));
export const FromStepMarkNarrow = FromStepMark.extend(narrow);
/** 3.9 · Not a network input: one input, labelled by its source. */
export const NotNetwork = meta.story(state("3.9"));
export const NotNetworkNarrow = NotNetwork.extend(narrow);
/** 3.10 · A turn's inputs of one source: each with its step and its own Accept (#6025). */
export const InputGroup = meta.story(state("3.10"));
export const InputGroupNarrow = InputGroup.extend(narrow);
/** 3.11 · The same group where the host offers one Accept for all of it (#6025). */
export const InputGroupAcceptAll = meta.story(state("3.11"));
export const InputGroupAcceptAllNarrow = InputGroupAcceptAll.extend(narrow);
/** 4.1 · The rule screen's defaults. */
export const RuleDefault = meta.story(state("4.1"));
export const RuleDefaultNarrow = RuleDefault.extend(narrow);
/** 4.2 · From a blocked host: the 26 stay blocked. */
export const RuleFromBlocked = meta.story(state("4.2"));
export const RuleFromBlockedNarrow = RuleFromBlocked.extend(narrow);
/** 4.3 · Broad scope and sending: the gold warning, Save names the scope. */
export const RuleBroadSending = meta.story(state("4.3"));
export const RuleBroadSendingNarrow = RuleBroadSending.extend(narrow);
/** 4.4 · Domain scope not yet: disabled, with its reason. */
export const RuleDomainNotYet = meta.story(state("4.4"));
export const RuleDomainNotYetNarrow = RuleDomainNotYet.extend(narrow);
/** 4.5 · Saving, and not confirmed. */
export const RuleSaving = meta.story(state("4.5"));
export const RuleSavingNarrow = RuleSaving.extend(narrow);
/** 5.6 · The 320px drill-in, and the same view at desktop width. */
export const PhoneDrillIn = meta.story(state("5.6"));
export const PhoneDrillInNarrow = PhoneDrillIn.extend(narrow);

/** 3.8's occurrence is highlighted and takes the panel's first focus. */
export const StepMarkFocus = meta.story({
  render: scene("3.8"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const row = viewOf(panel).querySelector<HTMLElement>("[data-occurrence][data-highlighted]")!;
    await waitFor(() => expect(row, "the targeted occurrence takes focus").toHaveFocus());
  },
});

/**
 * Back restores the overview's scroll position and returns focus to the row
 * the view was opened from, in the popover and (`…Narrow`) in the sheet.
 */
export const BackRestores = meta.story({
  render: scene(null),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const rows = [...panel.querySelectorAll<HTMLElement>("button.bk-policy-row-main")];
    const row = rows[9]!;
    const box = scrollerOf(panel);
    // Scroll the list the way a person does: the row sits near the top.
    box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - 60;
    await waitFor(() => expect(box.scrollTop, "the list is scrolled").toBeGreaterThan(40));
    const scrolled = box.scrollTop;
    await userEvent.click(row);
    const view = await waitFor(() => {
      const v = viewOf(panel);
      expect(v).toBeVisible();
      return v;
    });
    const back = within(view).getByRole("button", { name: "Back to Inputs" });
    await expect(back, "focus moves to Back").toHaveFocus();
    await userEvent.click(back);
    await waitFor(() => expect(viewOf(panel)).toBeNull());
    await expect(row, "focus returns to the row it came from").toHaveFocus();
    await expect(
      Math.abs(box.scrollTop - scrolled),
      "the scroll position is restored",
    ).toBeLessThanOrEqual(1);
  },
});
export const BackRestoresNarrow = BackRestores.extend(narrow);

/** From an inner view, Escape still closes the panel, and focus returns to the disc. */
export const EscapeFromView = meta.story({
  render: scene("3.1"),
  play: async ({ canvasElement }) => {
    await openPanel(canvasElement);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(panelOf(canvasElement)).toBeNull());
    const disc = canvasElement.querySelector<HTMLElement>("button[aria-controls='policy-panel']")!;
    await waitFor(() => expect(disc, "focus returns to the disc").toHaveFocus());
  },
});
export const EscapeFromViewNarrow = EscapeFromView.extend(narrow);

/** From an inner view, a press outside still closes the panel. */
export const OutsidePressFromView = meta.story({
  render: scene("4.1"),
  play: async ({ canvasElement, parameters }) => {
    const panel = await openPanel(canvasElement);
    const outside =
      parameters.policyPhone === true
        ? panel.querySelector<HTMLElement>(".bk-overlay-scrim")!
        : canvasElement.querySelector<HTMLElement>("[data-policy-frame]")!;
    await userEvent.pointer({ keys: "[MouseLeft]", target: outside, coords: { x: 300, y: 600 } });
    await waitFor(() => expect(panelOf(canvasElement)).toBeNull());
  },
});
export const OutsidePressFromViewNarrow = OutsidePressFromView.extend(narrow);

/**
 * The scope picker is one radio group with a roving tab stop: the arrow keys
 * select, and skip the disabled domain scope, which still says why.
 */
export const ScopeKeyboard = meta.story({
  render: scene("4.4"),
  play: async ({ canvasElement }) => {
    calls.scope.mockClear();
    const panel = await openPanel(canvasElement);
    const view = viewOf(panel);
    const group = within(view).getByRole("radiogroup", { name: "Always allow…" });
    const [domain, host, exact] = within(group).getAllByRole("radio") as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    await expect(domain).toHaveAttribute("aria-disabled", "true");
    await expect(domain, "the reason reaches assistive technology").toHaveAccessibleDescription(
      /needs host support/,
    );
    await expect(
      [domain, host, exact].map((r) => r.tabIndex),
      "one tab stop, on the selected scope",
    ).toEqual([-1, 0, -1]);
    host.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect(exact).toHaveFocus();
    await expect(exact).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard("{ArrowDown}");
    await expect(host, "past the last, back to the first enabled").toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await expect(exact, "up from the first enabled skips the disabled domain").toHaveFocus();
    await userEvent.keyboard("{Home}");
    await expect(host, "Home is the first enabled scope").toHaveFocus();
    await userEvent.click(domain);
    await expect(domain, "a press on the disabled scope selects nothing").toHaveAttribute(
      "aria-checked",
      "false",
    );
    await expect(host, "the selection stays where it was").toHaveAttribute("aria-checked", "true");
    await expect(calls.scope.mock.calls).toEqual([["exact"], ["host"], ["exact"], ["host"]]);
  },
});

/** A switch is a real switch: its label names it, its line describes it, space flips it. */
export const RuleSwitches = meta.story({
  render: scene("4.1"),
  play: async ({ canvasElement }) => {
    calls.switched.mockClear();
    const panel = await openPanel(canvasElement);
    const view = viewOf(panel);
    const send = within(view).getByRole("switch", { name: "Let restricted chats send to it" });
    await expect(send).toHaveAccessibleDescription("Outward actions to it won't ask");
    await expect(send).toHaveAttribute("aria-checked", "false");
    send.focus();
    await userEvent.keyboard(" ");
    await expect(send).toHaveAttribute("aria-checked", "true");
    await expect(calls.switched.mock.calls).toEqual([["send", true]]);
    const list = within(view).getByRole("list", { name: "This will" });
    const lines = within(list).getAllByRole("listitem");
    const words = (line: HTMLElement) =>
      [...line.children]
        .filter((c) => c.getAttribute("aria-hidden") !== "true")
        .map((c) => c.textContent)
        .join("");
    await expect(lines.map(words), "each line reads without its glyph").toEqual([
      "Accept 4 inputs in this chat",
      "Trust it in every future chat",
      "Not lift this chat's restriction (30 others)",
    ]);
  },
});

/** "Always allow…" opens the rule screen at its top, with Back in sight, even from a scrolled detail; its Back returns to the host. */
export const DetailToRule = meta.story({
  render: scene("3.1 long"),
  play: async ({ canvasElement }) => {
    const panel = await openPanel(canvasElement);
    const always = within(viewOf(panel)).getByRole("button", { name: "Always allow…" });
    // The actions sit at the end of the detail: reach them the way a person
    // does, scrolled down.
    const box = scrollerOf(panel);
    box.scrollTop = box.scrollHeight;
    await expect(box.scrollTop, "the detail is scrolled").toBeGreaterThan(0);
    await userEvent.click(always);
    const back = await waitFor(() =>
      within(viewOf(panel)).getByRole("button", { name: `Back to ${HARBOR}` }),
    );
    await waitFor(() => expect(back).toHaveFocus());
    await expect(box.scrollTop, "the rule screen opens at its top").toBe(0);
    const shown = box.getBoundingClientRect();
    const at = back.getBoundingClientRect();
    await expect(
      at.top >= shown.top - 0.5 && at.bottom <= shown.bottom + 0.5,
      "its Back is in sight",
    ).toBe(true);
    await userEvent.click(back);
    await waitFor(() =>
      expect(within(viewOf(panel)).getByRole("button", { name: "Back to Inputs" })).toBeVisible(),
    );
  },
});
export const DetailToRuleNarrow = DetailToRule.extend(narrow);
