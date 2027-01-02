/**
 * Omitted data renders empty (#2537): the kit draws only what its caller
 * passed. Every component that once filled a gap with the design's demo data
 * is held to three laws.
 *
 * 1. With no props it says nothing beyond the control words listed for it.
 * 2. Leaving one data prop out never adds a word that the full render lacks.
 * 3. An explicit `""` or `[]` renders exactly what leaving the prop out does.
 *    (`AskUserCard` tells the two apart: an empty `answer` is a given answer
 *    that says nothing, and keeps its meta line.)
 *
 * The "words" are the text nodes and the attributes a screen reader or a
 * tooltip speaks. Each `full` example uses names no component source contains.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AgentRunCard } from "../src/agents/AgentRunCard.js";
import { GraphView } from "../src/agents/GraphView.js";
import { LaneChart } from "../src/agents/LaneChart.js";
import { ContactCard } from "../src/blocks/ContactCard.js";
import { Disclosure } from "../src/blocks/Disclosure.js";
import { FeedbackRow } from "../src/blocks/FeedbackRow.js";
import { LinkPreviewCard } from "../src/blocks/LinkPreviewCard.js";
import { MapView, type MapPin } from "../src/blocks/MapView.js";
import { QuoteCard } from "../src/blocks/QuoteCard.js";
import { ScheduleList } from "../src/blocks/ScheduleList.js";
import { StatTiles } from "../src/blocks/StatTiles.js";
import { StepList } from "../src/blocks/StepList.js";
import { TimelineList } from "../src/blocks/TimelineList.js";
import { TrendChart } from "../src/blocks/TrendChart.js";
import { PolicyBand } from "../src/chrome/ChatPolicyOverview.js";
import { MessageBubble } from "../src/chrome/MessageBubble.js";
import { PolicyDisc, chatPolicyTitle } from "../src/chrome/PolicyDisc.js";
import { ScreenHeader } from "../src/chrome/ScreenHeader.js";
import { TabBar } from "../src/chrome/TabBar.js";
import { ComparisonTable } from "../src/conversation/ComparisonTable.js";
import { DigestCard } from "../src/conversation/DigestCard.js";
import { EmptyState } from "../src/conversation/EmptyState.js";
import { InlineToast } from "../src/conversation/InlineToast.js";
import { RelatedFiles } from "../src/conversation/RelatedFiles.js";
import { SuggestionChips } from "../src/conversation/SuggestionChips.js";
import { ActionCard } from "../src/decisions/ActionCard.js";
import { ApprovalCard } from "../src/decisions/ApprovalCard.js";
import { AskUserCard } from "../src/decisions/AskUserCard.js";
import { AskUserGroupCard } from "../src/decisions/AskUserGroupCard.js";
import { HygieneCard } from "../src/decisions/HygieneCard.js";
import { NotificationCard } from "../src/decisions/NotificationCard.js";
import { CommandPalette } from "../src/desktop/CommandPalette.js";
import { SideRail } from "../src/desktop/SideRail.js";
import { BarList } from "../src/evidence/BarList.js";
import { DataTable } from "../src/evidence/DataTable.js";
import { Receipt } from "../src/evidence/Receipt.js";
import { SearchResultCard } from "../src/evidence/SearchResultCard.js";
import { TraceSteps } from "../src/evidence/TraceSteps.js";
import { DecorativeButtonVisual } from "../src/internal/button-visual.js";
import { Button } from "../src/primitives/Button.js";
import { Chip } from "../src/primitives/Chip.js";
import { DiffBlock } from "../src/primitives/DiffBlock.js";
import { Label } from "../src/primitives/Label.js";
import { Meter } from "../src/primitives/Meter.js";
import { PathRef } from "../src/primitives/PathRef.js";
import { ChoiceOption } from "../src/rows/ChoiceOption.js";
import { FileRow } from "../src/rows/FileRow.js";
import { FilterRow } from "../src/rows/FilterRow.js";
import { ListRow } from "../src/rows/ListRow.js";
import { QueueItemRow } from "../src/rows/QueueItemRow.js";

const SPOKEN = ["aria-label", "aria-valuetext", "aria-description", "title", "placeholder", "alt"];

function words(element: ReactElement): string[] {
  const window = new Window();
  const host = window.document.createElement("div");
  host.innerHTML = renderToStaticMarkup(element);
  const out: string[] = [];
  const visit = (node: (typeof host.childNodes)[number]) => {
    if (node.nodeType === 3 && node.textContent!.trim()) out.push(node.textContent!.trim());
    if (node.nodeType === 1)
      for (const name of SPOKEN) {
        const value = (node as unknown as HTMLElement).getAttribute(name);
        if (value) out.push(value);
      }
    node.childNodes.forEach(visit);
  };
  visit(host);
  return out;
}

interface Case {
  name: string;
  /** What the component says with no props: its own control words. */
  bare: string[];
  /** Renders with these props. */
  draw: (props: Record<string, unknown>) => ReactElement;
  /** Every data prop filled in. */
  full: Record<string, unknown>;
  /** The props that carry data; each is left out in turn. */
  data: string[];
  /** Words a missing prop may bring back: the component's own state words. */
  own?: string[];
}

function row<P extends object>(
  name: string,
  Component: (props: P) => ReactElement | null,
  bare: string[],
  full: Partial<P>,
  data: (keyof P & string)[],
  own?: string[],
): Case {
  const C = Component as (props: Record<string, unknown>) => ReactElement | null;
  return {
    name,
    bare,
    draw: (props) => <C {...props} />,
    full: full as Record<string, unknown>,
    data,
    own,
  };
}

const CASES: Case[] = [
  row(
    "AgentRunCard",
    AgentRunCard,
    [],
    {
      agent: "helmsman",
      state: "done",
      meta: "3m · day 9",
      task: "Steer by the Pleiades",
      tools: [{ label: "oar" }],
    },
    ["agent", "state", "meta", "task", "tools"],
  ),
  row(
    "GraphView",
    GraphView,
    [],
    {
      label: "Around Ogygia",
      meta: "2 of 5",
      nodes: [{ label: "calypso.md", x: 40, y: 40 }],
      edges: [],
      legend: [{ label: "island", tone: "teal" }],
    },
    ["label", "meta", "nodes", "edges", "legend"],
  ),
  row(
    "LaneChart",
    LaneChart,
    [],
    {
      lanes: [{ name: "oarsmen", segments: [] }],
      ticks: ["dawn", "dusk"],
      legend: [{ label: "rowing", tone: "teal" }],
    },
    ["lanes", "ticks", "legend"],
  ),
  row(
    "ContactCard",
    ContactCard,
    [],
    { label: "Nausicaa", role: "Princess of the Phaeacians", facts: [{ k: "home", v: "Scheria" }] },
    ["label", "role", "facts"],
  ),
  row("Disclosure", Disclosure, [], { label: "Why this course" }, ["label"]),
  row("FeedbackRow", FeedbackRow, [], { question: "Was the course right?" }, ["question"]),
  row(
    "LinkPreviewCard",
    LinkPreviewCard,
    [],
    {
      url: "https://example.com/scheria",
      title: "Scheria harbour",
      description: "Safe water.",
      meta: "filed today",
    },
    ["title", "description", "meta"],
    [
      // Who wrote the words that are left.
      "Summary by the brain · page not opened or checked",
      "Title by the brain · page not opened or checked",
    ],
  ),
  row(
    "MapView",
    MapView,
    [],
    {
      pins: [{ lat: 38.4, lon: 20.7, label: "Harbour of Phorcys" }],
      title: "Landing",
      subtitle: "north shore",
      meta: "38.4, 20.7",
      note: "By starlight",
      attribution: "Chart by the crew",
    },
    ["pins", "title", "subtitle", "meta", "note", "attribution"],
  ),
  row(
    "QuoteCard",
    QuoteCard,
    [],
    { quote: "Tell me, Muse.", source: "book-one.md", locator: "line 1", note: "The opening" },
    ["quote", "source", "locator", "note"],
  ),
  row(
    "ScheduleList",
    ScheduleList,
    [],
    { groups: [{ day: "Day 9", items: [{ time: "dawn", title: "Launch" }] }] },
    ["groups"],
  ),
  row("StatTiles", StatTiles, [], { tiles: [{ label: "oars", value: "20" }] }, ["tiles"]),
  row("StepList", StepList, [], { steps: [{ title: "Raise the mast" }] }, ["steps"]),
  row("TimelineList", TimelineList, [], { items: [{ time: "dusk", title: "Sighted land" }] }, [
    "items",
  ]),
  row(
    "TrendChart",
    TrendChart,
    [],
    { label: "Wind", value: "12 kn", values: [4, 9, 12], ticks: ["dawn", "dusk"] },
    ["label", "value", "values", "ticks"],
  ),
  row("MessageBubble", MessageBubble, [], { role: "user", text: "Which way is home?" }, ["text"]),
  row("ScreenHeader", ScreenHeader, [], { title: "Voyages", meta: "2 open" }, ["title", "meta"]),
  row("TabBar", TabBar, [], { items: [{ icon: "brain", label: "Voyages" }] }, ["items"]),
  row(
    "ComparisonTable",
    ComparisonTable,
    [],
    {
      columns: [{ label: "Raft" }, { label: "Ship" }],
      rows: [{ label: "speed", cells: ["slow", "fast"] }],
      footnote: "Measured at sea",
    },
    ["columns", "rows", "footnote"],
  ),
  row(
    "DigestCard",
    DigestCard,
    [],
    {
      title: "Since dusk",
      subtitle: "one night",
      spend: "2 oars",
      groups: [{ label: "Seen", icon: "files", items: [{ text: "A gull" }] }],
      footnote: "Kept by the watch",
    },
    ["title", "subtitle", "spend", "groups", "footnote"],
  ),
  row(
    "EmptyState",
    EmptyState,
    [],
    { title: "No sails in sight", body: "The horizon is clear.", meta: "watch 3" },
    ["title", "body", "meta"],
  ),
  row(
    "InlineToast",
    InlineToast,
    ["Undo"],
    { text: "Stowed", target: "the wineskin", effect: "enqueue" },
    ["text", "target", "effect"],
  ),
  row(
    "RelatedFiles",
    RelatedFiles,
    [],
    {
      label: "Charts read",
      meta: "1 of 2",
      items: [{ path: "charts/scheria.md", reason: "names the harbour" }],
    },
    ["label", "meta", "items"],
  ),
  row("SuggestionChips", SuggestionChips, [], { label: "Then", items: [{ label: "Ask Arete" }] }, [
    "items",
  ]),
  row(
    "ActionCard",
    ActionCard,
    ["Approval"],
    { kind: "approval", title: "Cut the mooring", body: "Before dawn." },
    ["title", "body"],
  ),
  row(
    "ApprovalCard",
    ApprovalCard,
    ["Approval needed", "Allow", "Deny"],
    {
      tool: "Cast",
      target: "off/the-stern.md",
      diff: "+ loosed",
      risk: "It cannot be tied again.",
    },
    ["tool", "target", "diff", "risk"],
  ),
  row(
    "AskUserCard",
    AskUserCard,
    ["Brain needs your input", "Dismiss", "Submit"],
    {
      state: "answered",
      question: "Which harbour?",
      tag: "harbour",
      options: [{ title: "Phorcys" }],
      answer: "Phorcys",
      answerMeta: "at dusk",
    },
    ["question", "tag", "options", "answer"],
  ),
  row(
    "NotificationCard",
    NotificationCard,
    [],
    { app: "Watch", lead: "Land ahead.", body: "Bearing east." },
    ["app", "lead", "body"],
  ),
  row(
    "CommandPalette",
    CommandPalette,
    [
      "Command palette",
      "Search places, questions and commands",
      "Where to, what to ask, what to run…",
      "esc",
      "↑↓ move · ⏎ run · home/end ends · esc closes",
    ],
    {
      groups: [{ label: "Sail", items: [{ icon: "file", label: "To Scheria" }] }],
      footMeta: "9 charts",
    },
    ["groups", "footMeta"],
  ),
  row(
    "SideRail",
    SideRail,
    ["Brain", "⌘K", "Command palette"],
    {
      expanded: true,
      items: [{ icon: "brain", label: "Voyages" }],
      status: "at anchor",
      spendPct: 12,
      spendText: "2 of 9 oars",
    },
    ["items", "status", "spendPct", "spendText"],
  ),
  row("BarList", BarList, [], { rows: [{ label: "oars", pct: 40, value: "8" }] }, ["rows"]),
  row(
    "DataTable",
    DataTable,
    [],
    {
      columns: [{ label: "Crew" }, { label: "Post" }],
      rows: [{ cells: [{ v: "Elpenor" }, { v: "roof" }] }],
    },
    ["columns", "rows"],
  ),
  row(
    "Receipt",
    Receipt,
    [],
    { title: "Stowed aboard", rows: [{ k: "wine", v: "12 jars" }], footnote: "counted twice" },
    ["title", "rows", "footnote"],
  ),
  row(
    "SearchResultCard",
    SearchResultCard,
    [],
    {
      path: "charts/scheria.md",
      title: "Scheria",
      score: "0.51",
      before: "the river ",
      highlight: "mouth",
      after: " is calm",
    },
    ["path", "title", "score", "before", "highlight", "after"],
    [
      // The two sides of the match, now one text node.
      "the river  is calm",
    ],
  ),
  row("TraceSteps", TraceSteps, [], { steps: [{ tool: "take_sounding", text: "nine fathoms" }] }, [
    "steps",
  ]),
  row(
    "Button",
    // A Button needs an action, and a missing label must not give it a name.
    (p: { label?: string }) => <Button {...p} onClick={() => {}} />,
    [],
    { label: "Weigh anchor" },
    ["label"],
  ),
  row("DecorativeButtonVisual", DecorativeButtonVisual, [], { label: "Weigh anchor" }, ["label"]),
  row("Chip", Chip, [], { label: "ashore" }, ["label"]),
  row("DiffBlock", DiffBlock, [], { text: "+ a new oar" }, ["text"]),
  row("Label", Label, [], { text: "Stores", meta: "3 jars" }, ["text", "meta"]),
  row("Meter", Meter, [], { label: "Water", value: 40, valueText: "4 jars" }, [
    "label",
    "value",
    "valueText",
  ]),
  row("PathRef", PathRef, [], { text: "charts/scheria.md" }, ["text"]),
  row("ChoiceOption", ChoiceOption, [], { title: "Phorcys", subtitle: "sheltered" }, [
    "title",
    "subtitle",
  ]),
  row("FileRow", FileRow, [], { label: "charts", meta: "9" }, ["label", "meta"]),
  row("FilterRow", FilterRow, [], { items: [{ label: "Ashore" }] }, ["items"]),
  row("ListRow", ListRow, [], { title: "Moonrise", value: "late" }, ["title", "value"]),
  row(
    "QueueItemRow",
    QueueItemRow,
    [],
    {
      state: "ready",
      subject: "mend · sail",
      meta: "9m",
      link: "needs twine",
      note: "by Eurylochus",
    },
    ["state", "subject", "meta", "link", "note"],
  ),
];

describe.each(CASES)("$name", ({ bare, draw, full, data, own = [] }) => {
  test("no props: only its own control words", () => {
    expect(words(draw({})).toSorted()).toEqual(bare.toSorted());
  });

  test("the full example reaches the page", () => {
    expect(words(draw(full)).length).toBeGreaterThan(bare.length);
  });

  for (const prop of data) {
    const { [prop]: value, ...rest } = full;
    const omitted = words(draw(rest));

    test(`without ${prop}: no word the full render lacks`, () => {
      const known = new Set([...words(draw(full)), ...own]);
      expect(omitted.filter((word) => !known.has(word))).toEqual([]);
    });

    if ((typeof value === "string" || Array.isArray(value)) && prop !== "answer")
      test(`empty ${prop}: the same as leaving it out`, () => {
        expect(words(draw({ ...rest, [prop]: Array.isArray(value) ? [] : "" }))).toEqual(omitted);
      });
  }
});

/** State carried by colour or motion rather than by words. */
describe("an omitted state is not claimed", () => {
  const html = (element: ReactElement) => renderToStaticMarkup(element);

  test("AgentRunCard: no running dot and no progress", () => {
    expect(html(<AgentRunCard agent="helmsman" state="running" />)).toContain("breathe");
    const unstated = html(<AgentRunCard agent="helmsman" />);
    expect(unstated).not.toContain("breathe");
    expect(unstated).not.toContain("progressbar");
  });

  test("QueueItemRow: no claimed dot", () => {
    expect(html(<QueueItemRow state="claimed" subject="mend" />)).toContain("breathe");
    expect(html(<QueueItemRow subject="mend" />)).not.toContain("breathe");
  });

  test("SideRail: no spend meter without a spend", () => {
    expect(html(<SideRail expanded spendPct={12} />)).toContain(">today<");
    expect(html(<SideRail expanded />)).not.toContain(">today<");
    expect(html(<SideRail expanded spendPct={null} />)).not.toContain(">today<");
  });

  test("MapView: no pin without a position", () => {
    expect(html(<MapView pins={[{ lat: 38.4, lon: 20.7, label: "Landing" }]} />)).toContain("<svg");
    expect(html(<MapView />)).not.toContain("<circle");
  });

  test("MapView: pins merged onto an unnamed one say how many, not where", () => {
    // One spot, so every pin lands on the first; the labels are what is drawn.
    const labels = (pins: MapPin[]) => {
      const window = new Window();
      const host = window.document.createElement("div");
      host.innerHTML = html(<MapView pins={pins} />);
      return [...host.querySelectorAll("[data-map-label]")].map((label) => label.textContent);
    };
    const spot = { lat: 38.4, lon: 20.7 };
    expect(labels([spot, spot]), "MERGED_PINS_INVENT_NO_PLACE").toEqual(["+1"]);
    expect(labels([{ ...spot, label: "" }, spot, spot])).toEqual(["+2"]);
    expect(labels([spot])).toEqual([]);
    expect(labels([{ ...spot, label: "Landing" }, spot])).toEqual(["Landing +1"]);
    expect(labels([{ ...spot, label: "Landing", n: 3 }, spot])).toEqual(["3 Landing +1"]);
    expect(
      labels([
        { ...spot, marker: "start" },
        { ...spot, marker: "end" },
      ]),
    ).toEqual(["S/E"]);
  });
});

/**
 * A state the caller chose keeps its title, and nothing else: why it happened,
 * what followed and how many are the caller's to say.
 */
describe("a chosen state states no reason and no count of its own", () => {
  const noop = () => {};
  const hygiene = {
    title: "A dead link",
    severity: "MUST FIX",
    category: "link",
    path: "charts/scheria.md",
    provenance: "watch",
    priority: "soon",
  };
  const questions = [{ header: "Harbour", question: "Which harbour?", options: [] }];

  /** One stated detail: the state's own words, and the words a value adds. */
  const DETAILS: {
    label: string;
    draw: (value?: string) => ReactElement;
    own: string[];
    value: string;
  }[] = [
    {
      label: "ASK_DISMISSAL_REASON",
      draw: (v) => <AskUserCard state="dismissed" lapsedNote={v} />,
      own: ["Unanswered — the turn ended"],
      value: "the tide turned first",
    },
    {
      label: "ASK_DISMISSAL_REASON_WITH_ASK_AGAIN",
      draw: (v) => <AskUserCard state="dismissed" lapsedNote={v} onAskAgain={noop} />,
      own: ["Unanswered — the turn ended", "Ask again"],
      value: "the tide turned first",
    },
    {
      label: "GROUP_DISMISSAL_REASON",
      draw: (v) => (
        <AskUserGroupCard id="g" questions={questions} state="dismissed" lapsedNote={v} />
      ),
      own: ["Unanswered — the turn ended", "Harbour", "Which harbour?"],
      value: "the tide turned first",
    },
    {
      label: "GROUP_DISMISSAL_REASON_WITH_ASK_AGAIN",
      draw: (v) => (
        <AskUserGroupCard
          id="g"
          questions={questions}
          state="dismissed"
          lapsedNote={v}
          onAskAgain={noop}
        />
      ),
      own: ["Unanswered — the turn ended", "Harbour", "Which harbour?", "Ask again"],
      value: "the tide turned first",
    },
    {
      label: "ACTION_ERROR_CAUSE",
      draw: (v) => <ActionCard state="error" stateDetail={v} />,
      own: ["Actions unavailable", "Retry"],
      value: "the mast is down",
    },
    {
      label: "FILE_ERROR_CAUSE",
      draw: (v) => <FileRow view="error" stateDetail={v} />,
      own: ["Folder unreadable", "Retry"],
      value: "the mast is down",
    },
    {
      label: "QUEUE_ERROR_CAUSE",
      draw: (v) => <QueueItemRow view="error" stateDetail={v} />,
      own: ["Queue unreachable", "Retry"],
      value: "the mast is down",
    },
    {
      label: "SEARCH_ERROR_CAUSE",
      draw: (v) => <SearchResultCard view="error" stateDetail={v} />,
      own: ["Search index offline", "Re-index"],
      value: "the mast is down",
    },
  ];

  test.each(DETAILS)("$label", ({ label, draw, own, value }) => {
    expect(words(draw()).toSorted(), `${label}_OMITTED`).toEqual(own.toSorted());
    expect(renderToStaticMarkup(draw("")), `${label}_BLANK`).toBe(renderToStaticMarkup(draw()));
    expect(words(draw(value)).toSorted(), `${label}_EXPLICIT`).toEqual([...own, value].toSorted());
  });

  test("HygieneCard: a refusal and a failed check name no cause", () => {
    const refused = (reason?: string) =>
      words(<HygieneCard {...hygiene} state="refused" reason={reason} />);
    const failed = (code?: string) =>
      words(<HygieneCard {...hygiene} state="check_failed" code={code} />);
    expect(refused(), "REFUSAL_CAUSE_OMITTED").toContain(
      "Couldn't write charts/scheria.md. Nothing was changed.",
    );
    expect(refused("")).toEqual(refused());
    expect(refused("the file is locked")).toContain(
      "Couldn't write charts/scheria.md: the file is locked. Nothing was changed.",
    );
    expect(failed(), "CHECK_CAUSE_OMITTED").toContain(
      "The change was written, but the check still fails.",
    );
    expect(failed("")).toEqual(failed());
    expect(failed("link-unresolved")).toContain(
      "The change was written, but the check still fails: link-unresolved.",
    );
  });

  test("AskUserCard: a multi-select counts only answers it was given", () => {
    const head = (props: { answer?: string; answers?: string[] }) =>
      words(<AskUserCard state="answered" multi {...props} />);
    expect(head({}), "ANSWER_COUNT_OMITTED").toEqual(["Answered"]);
    expect(head({ answers: [] }), "ANSWER_COUNT_EMPTY").toEqual(["Answered"]);
    expect(head({ answers: ["Phorcys"] })).toEqual([
      "Answered · 1 chosen",
      "Phorcys",
      "you chose 1",
    ]);
    expect(head({ answers: ["Phorcys", "Scheria"] })).toEqual([
      "Answered · 2 chosen",
      "Phorcys",
      "you chose 2",
      "Scheria",
    ]);
    expect(head({ answer: "Phorcys" })).toEqual(["Answered · 1 chosen", "Phorcys", "you chose 1"]);
  });

  test("chat policy: a review with no count gives none, and a given zero stays", () => {
    const band = (count?: number) => words(<PolicyBand state="review" count={count} />);
    const disc = (count?: number) =>
      words(<PolicyDisc state="review" expanded={false} count={count} onClick={noop} />);
    expect(band(), "BAND_COUNT_OMITTED").toEqual(["Inputs to review"]);
    expect(band(0)).toEqual(["0 inputs to review"]);
    expect(band(1)).toEqual(["1 input to review"]);
    expect(disc(), "DISC_COUNT_OMITTED").toContain("Chat policy: inputs to review");
    expect(disc(0)).toContain("Chat policy: 0 inputs to review");
    expect(disc(2)).toContain("Chat policy: 2 inputs to review");
    expect(chatPolicyTitle("review"), "TITLE_COUNT_OMITTED").toBe("Inputs to review");
    expect(chatPolicyTitle("review", { count: 2 })).toBe("2 inputs to review");
  });
});
