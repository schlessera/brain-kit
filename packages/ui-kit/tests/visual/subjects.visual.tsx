/**
 * VISUAL REGRESSION — D10, wave 7.
 *
 * Core screens, painted components, dense cards, conditional forms, chrome,
 * primitives, GitHub family, and cut tool-result subjects. Gmail and Google
 * subject families run in `subjects-gmail.visual.tsx` and
 * `subjects-google.visual.tsx` inside the same `subjects` project, sharing
 * `__screenshots__/subjects.visual.tsx/` baselines via `resolveScreenshotPath`.
 *
 * See `subjects-harness.ts` for viewport reuse and pixelmatch tolerance details.
 */
/// <reference types="@vitest/browser/matchers" />
import { test } from "vitest";

import * as agentOrbit from "../../stories/agents/AgentOrbit.stories.js";
import * as agentRunCard from "../../stories/agents/AgentRunCard.stories.js";
import * as turnErrorCard from "../../stories/conversation/TurnErrorCard.stories.js";
import * as toolResultCut from "../../stories/conversation/ToolResultCut.stories.js";
import * as graphView from "../../stories/agents/GraphView.stories.js";
import * as laneChart from "../../stories/agents/LaneChart.stories.js";
import * as inPrint from "../../stories/blocks/InPrint.stories.js";
import * as mapView from "../../stories/blocks/MapView.stories.js";
import * as placeMap from "../../stories/blocks/PlaceMap.stories.js";
import * as statTiles from "../../stories/blocks/StatTiles.stories.js";
import * as trendChart from "../../stories/blocks/TrendChart.stories.js";
import * as approvalCard from "../../stories/decisions/ApprovalCard.stories.js";
import * as conditionalForm from "../../stories/decisions/AskUserFormCard.stories.js";
import * as rankedQuestion from "../../stories/decisions/AskUserRankCard.stories.js";
import * as networkTurn from "../../stories/decisions/NetworkTurnSummary.stories.js";
import * as questionAndMask from "../../stories/decisions/QuestionAndMask.stories.js";
import * as barList from "../../stories/evidence/BarList.stories.js";
import * as traceSteps from "../../stories/evidence/TraceSteps.stories.js";
import * as untrustedText from "../../stories/evidence/UntrustedText.stories.js";
import * as ghState from "../../stories/github/GitHubStateChip.stories.js";
import * as ghIdentity from "../../stories/github/GitHubIdentity.stories.js";
import * as ghPullRequest from "../../stories/github/GitHubPullRequest.stories.js";
import * as ghIssue from "../../stories/github/GitHubIssue.stories.js";
import * as ghThread from "../../stories/github/GitHubThread.stories.js";
import * as ghCommit from "../../stories/github/GitHubCommitRow.stories.js";
import * as ghResults from "../../stories/github/GitHubResultList.stories.js";
import * as ghDetail from "../../stories/github/GitHubDetailSection.stories.js";
import * as ghWrite from "../../stories/github/GitHubWrite.stories.js";
import * as commandPalette from "../../stories/desktop/CommandPalette.stories.js";
import * as sideRail from "../../stories/desktop/SideRail.stories.js";
import * as iconButton from "../../stories/primitives/IconButton.stories.js";
import * as textButton from "../../stories/primitives/TextButton.stories.js";
import * as meter from "../../stories/primitives/Meter.stories.js";
import * as actionsTriage from "../../stories/screens/ActionsTriage.stories.js";
import * as chatAnswer from "../../stories/screens/ChatAnswer.stories.js";
import * as fileViewer from "../../stories/screens/FileViewer.stories.js";
import * as firstRun from "../../stories/screens/FirstRun.stories.js";
import * as morningDigest from "../../stories/screens/MorningDigest.stories.js";
import * as runDetail from "../../stories/screens/RunDetail.stories.js";
import * as weeklyReview from "../../stories/screens/WeeklyReview.stories.js";
import * as discButton from "../../stories/chrome/DiscButton.stories.js";
import * as chatPolicy from "../../stories/chrome/ChatPolicy.stories.js";
import * as suggestionChips from "../../stories/conversation/SuggestionChips.stories.js";
import {
  assertFullScale,
  ensureDefaultViewport,
  formBaseline,
  inViewport,
  installSubjectsViewport,
  looksRight as harnessLooksRight,
  looksRightInPrint,
  looksRightOnPaper as harnessLooksRightOnPaper,
  registerTallSubjects,
  type SubjectMatrixRow,
} from "./subjects-harness.js";

installSubjectsViewport();

/** A scaled frame is refused before it can become a baseline (cited by docs/decisions/deterministic-baseline-raster.md). */
export function expectFullScale(): void {
  assertFullScale();
}

/** Cited by docs/decisions/feature-captures.md. */
async function looksRight(story: unknown, name: string, globals?: Record<string, unknown>) {
  return harnessLooksRight(story, name, globals);
}

/** Cited by docs/decisions/feature-captures.md. */
async function looksRightOnPaper(story: unknown, name: string) {
  return harnessLooksRightOnPaper(story, name);
}

/* ── Print ─────────────────────────────────────────────────────────────────── */
test("print: figures (comparison, stats, trend, table)", async () => {
  await ensureDefaultViewport();
  await looksRightInPrint(inPrint.Figures, "print-figures");
});

test("print: records (bars, receipt, steps)", async () => {
  await ensureDefaultViewport();
  await looksRightInPrint(inPrint.Records, "print-records");
});

test("print: events (timeline, schedule)", async () => {
  await ensureDefaultViewport();
  await looksRightInPrint(inPrint.Events, "print-events");
});

test("print: people (quote, contact)", async () => {
  await ensureDefaultViewport();
  await looksRightInPrint(inPrint.People, "print-people");
});

/* ── The four assembled screens + three after acceptance ──────────────────── */
test("screen: morning digest", async () => {
  await ensureDefaultViewport();
  await looksRight(morningDigest.MorningDigest, "screen-morning-digest");
});

test("screen: chat answer", async () => {
  await ensureDefaultViewport();
  await looksRight(chatAnswer.ChatAnswer, "screen-chat-answer");
});

test("screen: weekly review", async () => {
  await ensureDefaultViewport();
  await looksRight(weeklyReview.WeeklyReview, "screen-weekly-review");
});

test("screen: run detail", async () => {
  await ensureDefaultViewport();
  await looksRight(runDetail.RunDetail, "screen-run-detail");
});

test("screen: actions triage", async () => {
  await ensureDefaultViewport();
  await looksRight(actionsTriage.ActionsTriage, "screen-actions-triage");
});

test("screen: file viewer", async () => {
  await ensureDefaultViewport();
  await looksRight(fileViewer.FileViewer, "screen-file-viewer");
});

test("screen: first run", async () => {
  await ensureDefaultViewport();
  await looksRight(firstRun.FirstRun, "screen-first-run");
});

/* ── The same screens, on paper ───────────────────────────────────────────── */
test("screen: morning digest, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(morningDigest.MorningDigest, "screen-morning-digest");
});

test("screen: chat answer, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(chatAnswer.ChatAnswer, "screen-chat-answer");
});

test("screen: weekly review, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(weeklyReview.WeeklyReview, "screen-weekly-review");
});

test("screen: run detail, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(runDetail.RunDetail, "screen-run-detail");
});

test("screen: actions triage, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(actionsTriage.ActionsTriage, "screen-actions-triage");
});

test("screen: file viewer, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(fileViewer.FileViewer, "screen-file-viewer");
});

test("screen: first run, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(firstRun.FirstRun, "screen-first-run");
});

/* ── The components that paint ────────────────────────────────────────────── */
test("paints: graph view", async () => {
  await ensureDefaultViewport();
  await looksRight(graphView.Default, "paints-graph-view");
});

test("paints: graph view in a shrink-to-fit container", async () => {
  await ensureDefaultViewport();
  await looksRight(
    graphView.ItCannotCollapseInAShrinkToFitContainer,
    "paints-graph-view-shrink-to-fit",
  );
});

test("paints: lane chart", async () => {
  await ensureDefaultViewport();
  await looksRight(laneChart.Default, "paints-lane-chart");
});

test("paints: map view", async () => {
  await ensureDefaultViewport();
  await looksRight(mapView.Default, "paints-map-view");
});

test("paints: place map, eight places in one town, phone", async () => {
  await ensureDefaultViewport();
  await looksRight(placeMap.EightInOneTown, "paints-place-map-town");
});

test("paints: place map, eight places in one town, phone, light", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(placeMap.EightInOneTown, "paints-place-map-town");
});

test("paints: place map, two places a continent apart, phone", async () => {
  await ensureDefaultViewport();
  await looksRight(placeMap.TwoContinents, "paints-place-map-pair");
});

test("paints: place map, no geometry from the route", async () => {
  await ensureDefaultViewport();
  await looksRight(placeMap.NoGeometry, "paints-place-map-no-geometry");
});

test("paints: agent orbit", async () => {
  await ensureDefaultViewport();
  await looksRight(agentOrbit.Default, "paints-agent-orbit");
});

test("paints: trend chart", async () => {
  await ensureDefaultViewport();
  await looksRight(trendChart.Default, "paints-trend-chart");
});

test("paints: bar list", async () => {
  await ensureDefaultViewport();
  await looksRight(barList.Default, "paints-bar-list");
});

test("paints: bar list, long labels wrap", async () => {
  await ensureDefaultViewport();
  await looksRight(barList.LongTaxonomyWraps, "paints-bar-list-long-labels");
});

test("paints: bar list, long labels wrap, on paper", async () => {
  await ensureDefaultViewport();
  await looksRightOnPaper(barList.LongTaxonomyWraps, "paints-bar-list-long-labels");
});

test("paints: meter, every tone", async () => {
  await ensureDefaultViewport();
  await looksRight(meter.Tones, "paints-meter-tones");
});

test("paints: stat tiles", async () => {
  await ensureDefaultViewport();
  await looksRight(statTiles.Default, "paints-stat-tiles");
});

test("paints: trace steps", async () => {
  await ensureDefaultViewport();
  await looksRight(traceSteps.List, "paints-trace-steps");
});

/* ── Two dense cards ──────────────────────────────────────────────────────── */
test("dense: agent run card", async () => {
  await ensureDefaultViewport();
  await looksRight(agentRunCard.Default, "dense-agent-run-card");
});

test("dense: approval card", async () => {
  await ensureDefaultViewport();
  await looksRight(approvalCard.Default, "dense-approval-card");
});

/* ── Grouped viewport subjects (minimizes outer/frame resize round-trips) ─── */
for (const [story, name] of [
  [commandPalette.Fallback, "dense-command-palette-default"],
  [commandPalette.LongReasonDropsUnderLabel, "dense-command-palette-long-reason"],
] as const) {
  for (const light of [false, true]) {
    test(`dense: ${name.slice("dense-".length)}${light ? ", on paper" : ""}`, async () => {
      await inViewport(900, 700, () =>
        light ? looksRightOnPaper(story, name) : looksRight(story, name),
      );
    });
  }
}

for (const light of [false, true]) {
  test(`dense: side rail acts, expanded${light ? ", on paper" : ""}`, async () => {
    await inViewport(900, 600, () =>
      light
        ? looksRightOnPaper(sideRail.ActsAtRest, "dense-side-rail-acts")
        : looksRight(sideRail.ActsAtRest, "dense-side-rail-acts"),
    );
  });
}
for (const light of [false, true]) {
  test(`dense: side rail acts, collapsed${light ? ", on paper" : ""}`, async () => {
    await inViewport(480, 600, () =>
      light
        ? looksRightOnPaper(sideRail.CollapsedActsAtRest, "dense-side-rail-acts-collapsed")
        : looksRight(sideRail.CollapsedActsAtRest, "dense-side-rail-acts-collapsed"),
    );
  });
}

for (const light of [false, true]) {
  test(`dense: failed turn, phone${light ? ", on paper" : ""}`, async () => {
    await inViewport(320, 900, () =>
      light
        ? looksRightOnPaper(turnErrorCard.Default, "dense-failed-turn-phone")
        : looksRight(turnErrorCard.Default, "dense-failed-turn-phone"),
    );
  });
}
for (const light of [false, true]) {
  test(`dense: failed turn, desktop${light ? ", on paper" : ""}`, async () => {
    await inViewport(900, 900, () =>
      light
        ? looksRightOnPaper(turnErrorCard.UnknownWide, "dense-failed-turn-wide")
        : looksRight(turnErrorCard.UnknownWide, "dense-failed-turn-wide"),
    );
  });
}

test("dense: ask list, thirty by three at 320px", async () => {
  await inViewport(320, 3000, () =>
    looksRight(questionAndMask.ListThirtyByThree, "dense-ask-list-thirty"),
  );
});

test("dense: ask list, thirty by three at 320px, on paper", async () => {
  await inViewport(320, 3000, () =>
    looksRightOnPaper(questionAndMask.ListThirtyByThree, "dense-ask-list-thirty"),
  );
});

test("dense: ask list, desktop", async () => {
  await inViewport(1024, 1500, () => looksRight(questionAndMask.ListWide, "dense-ask-list-wide"));
});

async function rankLooksRight(story: unknown, name: string, light: boolean) {
  await (light ? looksRightOnPaper(story, name) : looksRight(story, name));
}

for (const light of [false, true]) {
  test(`dense: rank fifteen, phone${light ? ", on paper" : ""}`, async () => {
    await inViewport(320, 2000, () =>
      rankLooksRight(rankedQuestion.RankFifteenCutoff, "dense-rank-fifteen", light),
    );
  });
}
for (const light of [false, true]) {
  test(`dense: rank five, desktop${light ? ", on paper" : ""}`, async () => {
    await inViewport(1024, 1000, () =>
      rankLooksRight(rankedQuestion.RankWide, "dense-rank-wide", light),
    );
  });
}

/* ── Forms (grouped by width: all 320x2400 first, then 960x2400) ──────────── */
test("form: FormThreeLevels", async () => {
  await formBaseline(conditionalForm.FormThreeLevels, "formthreelevels", "dark");
  await formBaseline(conditionalForm.FormThreeLevels, "formthreelevels", "light");
});

test("form: FormFourLevels", async () => {
  await formBaseline(conditionalForm.FormFourLevels, "formfourlevels", "dark");
  await formBaseline(conditionalForm.FormFourLevels, "formfourlevels", "light");
});

test("form: FormSwitchSetAside", async () => {
  await formBaseline(conditionalForm.FormSwitchSetAside, "formswitchsetaside", "dark");
  await formBaseline(conditionalForm.FormSwitchSetAside, "formswitchsetaside", "light");
});

test("form: FormAnsweredGames", async () => {
  await formBaseline(conditionalForm.FormAnsweredGames, "formansweredgames", "dark");
  await formBaseline(conditionalForm.FormAnsweredGames, "formansweredgames", "light");
});

test("form: six-option scale at depth three", async () => {
  await formBaseline(conditionalForm.FormSixOptionScale, "formsixoptionscale", "dark");
  await formBaseline(conditionalForm.FormSixOptionScale, "formsixoptionscale", "light");
});

test("form: twelve nodes", async () => {
  await formBaseline(conditionalForm.FormNodeLimit, "formnodelimit", "dark");
  await formBaseline(conditionalForm.FormNodeLimit, "formnodelimit", "light");
});

test("form: desktop three levels", async () => {
  await formBaseline(conditionalForm.FormThreeLevelsWide, "formthreelevels-wide", "dark", true);
  await formBaseline(conditionalForm.FormThreeLevelsWide, "formthreelevels-wide", "light", true);
});

/* ── Chrome & primitives (grouped by viewport) ────────────────────────────── */
for (const light of [false, true]) {
  const paper = light ? ", on paper" : "";
  test(`chrome: discs over scrolled text, phone${paper}`, async () => {
    await inViewport(320, 260, () =>
      light
        ? looksRightOnPaper(discButton.OverScrolledText, "chrome-discs-scrolled")
        : looksRight(discButton.OverScrolledText, "chrome-discs-scrolled"),
    );
  });
}
for (const light of [false, true]) {
  const paper = light ? ", on paper" : "";
  test(`chrome: New chat expanded beside Search, phone${paper}`, async () => {
    await inViewport(320, 120, () =>
      light
        ? looksRightOnPaper(discButton.PairNewChatExpanded, "chrome-discs-expanded")
        : looksRight(discButton.PairNewChatExpanded, "chrome-discs-expanded"),
    );
  });
}
for (const light of [false, true]) {
  const paper = light ? ", on paper" : "";
  test(`conversation: chips with cost and a disabled reason, phone${paper}`, async () => {
    await inViewport(320, 160, () =>
      light
        ? looksRightOnPaper(suggestionChips.Disabled, "conversation-chips-disabled")
        : looksRight(suggestionChips.Disabled, "conversation-chips-disabled"),
    );
  });
}

for (const [story, name, width, height] of [
  [chatPolicy.States, "chrome-policy-states", 320, 340],
  [chatPolicy.TopBand, "chrome-policy-top-band", 320, 140],
  [chatPolicy.PanelOpenSheet, "chrome-policy-panel-sheet", 390, 700],
  [chatPolicy.PanelOpen, "chrome-policy-panel-popover", 900, 620],
] as const) {
  for (const light of [false, true]) {
    const paper = light ? ", on paper" : "";
    test(`chrome: ${name}${paper}`, async () => {
      await inViewport(width, height, () =>
        light ? looksRightOnPaper(story, name) : looksRight(story, name),
      );
    });
  }
}

for (const [story, name] of [
  [iconButton.TonesBySize, "primitives-icon-button"],
  [textButton.TonesBySize, "primitives-text-button"],
] as const) {
  for (const light of [false, true]) {
    test(`${name}${light ? ", light" : ""}`, async () => {
      await inViewport(320, 320, () =>
        light ? looksRightOnPaper(story, name) : looksRight(story, name),
      );
    });
  }
}

/* ── GitHub & ToolResultCut families (#3800, #4652) ───────────────────────── */
const GITHUB: SubjectMatrixRow[] = [
  [untrustedText.Subset, "github-untrusted-subset", 760, 300],
  [untrustedText.LinksNarrow, "github-untrusted-links-phone", 320, 220],
  [untrustedText.InterstitialOpen, "github-interstitial-dialog", 1280, 720],
  [untrustedText.InterstitialOpenNarrow, "github-interstitial-sheet", 320, 720],
  [ghState.EveryState, "github-states", 760, 640],
  [ghIdentity.StatesNarrow, "github-identity-phone", 320, 320],
  [ghIdentity.Participants, "github-participants", 760, 120],
  [ghPullRequest.ChangesRequested, "github-pr-changes-requested", 760, 1100],
  [ghPullRequest.MergedNarrow, "github-pr-merged-phone", 320, 1500],
  [ghPullRequest.CommitsTabNarrow, "github-pr-commits-phone", 320, 1500],
  [ghIssue.OpenNarrow, "github-issue-phone", 320, 1500],
  [ghThread.WithLinks, "github-thread", 760, 560],
  [ghCommit.MergeBanner, "github-merge", 760, 140],
  [ghCommit.LongSubjectUnknownAuthorNarrow, "github-commit-long-phone", 320, 140],
  [ghResults.Mixed, "github-results", 760, 700],
  [ghResults.RowExpandedNarrow, "github-results-expanded-phone", 320, 1000],
  [ghDetail.EveryState, "github-detail-states-phone", 320, 1100],
  [ghWrite.W1IssueApprovalNarrow, "github-write-issue-phone", 320, 640],
  [ghWrite.W3NotPosted, "github-write-not-posted", 760, 240],
  [ghWrite.W4CommentApproval, "github-write-comment", 760, 360],
];

const TOOL_RESULT_CUT: SubjectMatrixRow[] = [
  [toolResultCut.GitHubRead, "tool-result-cut-github", 760, 160],
  [toolResultCut.GmailReadNarrow, "tool-result-cut-gmail-phone", 320, 260],
  [toolResultCut.PlainTextStart, "tool-result-cut-start", 760, 260],
  [toolResultCut.EveryState, "tool-result-cut-states-phone", 320, 760],
];

/* One turn's network use (#6570): every closed wording, and the open list with everything in it. */
const NETWORK_TURN: SubjectMatrixRow[] = [
  [networkTurn.Wordings, "network-turn-wordings", 760, 780],
  [networkTurn.WordingsNarrow, "network-turn-wordings-phone", 320, 780],
  [networkTurn.OneDeniedOpen, "network-turn-open", 760, 300],
  [networkTurn.SeveralOutcomesOpenNarrow, "network-turn-open-phone", 320, 580],
];

registerTallSubjects([...GITHUB, ...TOOL_RESULT_CUT, ...NETWORK_TURN]);
