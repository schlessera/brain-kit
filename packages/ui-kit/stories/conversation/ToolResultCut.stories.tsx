import preview from "#.storybook/preview";
import { useState, type ReactNode } from "react";
import { expect, within } from "storybook/test";

import { Icon, type IconName } from "../../src/primitives/Icon.js";
import { ToolResultCut, type ToolResultCutProps } from "../../src/conversation/ToolResultCut.js";
import { color, font } from "../../src/tokens.js";
import { overflowing, stage } from "../_stage.js";
import { viewportAt } from "../_viewports.js";

/**
 * A tool result the chat's history could not bring back whole (#4652), as a
 * card in a reloaded transcript shows it. A GitHub or Gmail read arrives with
 * nothing of its result, so the card draws this note where the issue or the
 * message would be; a plain-text result keeps its start above the note.
 *
 * The frame around the note stands in for the host's tool row: its header
 * names the call and folds the result away, as the transcript's does.
 */

/** A phone: the 320px viewport, so width media queries answer as they would on one. */
const narrow = { globals: viewportAt(320), parameters: { stageWidth: "none" } };
/** The design's desktop card width. */
const desktop = { parameters: { stageWidth: 680 } };

/** Stands in for the host's tool row: a header that folds the result, and the result. */
function ToolRowFrame({
  icon,
  label,
  children,
}: {
  icon: IconName;
  label: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div
      data-story-tool-row=""
      style={{
        boxSizing: "border-box",
        width: "100%",
        minWidth: 0,
        border: `1px solid ${color.line}`,
        borderRadius: 10,
        background: color.surface,
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        style={{
          display: "flex",
          alignItems: "flex-start",
          gap: 8,
          width: "100%",
          padding: "8px 11px",
          border: "none",
          background: "transparent",
          color: color.ink,
          font: `500 12px/1.5 ${font.mono}`,
          textAlign: "left",
          overflowWrap: "anywhere",
          cursor: "pointer",
        }}
      >
        <span aria-hidden="true" style={{ display: "inline-flex", paddingTop: 2 }}>
          <Icon icon={icon} size={13} />
        </span>
        <span style={{ minWidth: 0 }}>{label}</span>
      </button>
      {open ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 11px 11px" }}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** The start of a long shell log, as the history keeps it: the head, then the elision marker. */
const SHELL_HEAD = [
  "[00001] axe 1 lined up; bow strung; shot cleared.",
  "[00002] axe 2 lined up; bow strung; shot cleared.",
  "[00003] axe 3 lined up; bow strung; shot cleared.",
  "…[88412 chars elided]",
].join("\n");

const meta = preview.meta({
  title: "Conversation/ToolResultCut",
  component: ToolResultCut,
  decorators: [stage],
  args: { source: "GitHub", kept: "none" } satisfies ToolResultCutProps,
});

const GITHUB_ROW = "Read issue · ithaca/hall#388";
const GMAIL_ROW = "Read message · Re: The raft";

/** The note's checks at any width: its name, its words, no tab stop, and nothing escaping the column. */
async function noteHolds(root: HTMLElement, name: string, words: string) {
  const note = within(root).getByRole("note", { name });
  await expect(note, "TOOL_RESULT_CUT_NAME").toBeVisible();
  await expect(note, "TOOL_RESULT_CUT_WORDS").toHaveTextContent(words);
  await expect(
    note.querySelectorAll("a[href], button, input, select, textarea, [tabindex]"),
    "TOOL_RESULT_CUT_NO_TAB_STOP",
  ).toHaveLength(0);
  await expect(overflowing(root), "TOOL_RESULT_CUT_FITS").toEqual([]);
  return note;
}

/** Focus walks the row's header and out, never into the note, and folding keeps it on the header. */
async function focusPassesTheNote(
  root: HTMLElement,
  userEvent: { tab: () => Promise<void>; keyboard: (keys: string) => Promise<void> },
  row: string,
  name: string,
) {
  const canvas = within(root);
  const header = canvas.getByRole("button", { name: row });
  await expect(document.activeElement, "nothing takes focus on load").not.toBe(header);
  await userEvent.tab();
  await expect(document.activeElement, "TOOL_RESULT_CUT_FOCUS_HEADER").toBe(header);
  await userEvent.tab();
  await expect(
    root.querySelector("[data-story-tool-row]")!.contains(document.activeElement),
    "TOOL_RESULT_CUT_FOCUS_PASSES",
  ).toBe(false);
  header.focus();
  await userEvent.keyboard("{Enter}");
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(root.querySelector("[role='note']"), "folded away with the row").toBeNull();
  await userEvent.keyboard("{Enter}");
  await expect(document.activeElement, "TOOL_RESULT_CUT_FOCUS_STAYS").toBe(header);
  await expect(canvas.getByRole("note", { name })).toBeVisible();
  // Leave the row at rest, so a capture after the play draws no focus ring.
  header.blur();
}

const GITHUB_WORDS =
  "This GitHub result is too large to show here: reloading the chat left it out. Brain received all of it when the tool ran.";
const GMAIL_WORDS =
  "This Gmail result is too large to show here: reloading the chat left it out. Brain received all of it when the tool ran.";
const START_WORDS =
  "This result is too large to show here in full: reloading the chat kept only its start, shown above. Brain received all of it when the tool ran.";

/** A GitHub issue read whose result the history withheld: the note where the issue card would be. */
export const GitHubRead = meta.story({
  ...desktop,
  render: (args) => (
    <ToolRowFrame icon="issue-open" label={GITHUB_ROW}>
      <ToolResultCut {...args} source="GitHub" kept="none" />
    </ToolRowFrame>
  ),
  play: async ({ canvasElement, userEvent }) => {
    const name = "GitHub result too large to show here";
    await noteHolds(canvasElement, name, GITHUB_WORDS);
    await focusPassesTheNote(canvasElement, userEvent, GITHUB_ROW, name);
  },
});
export const GitHubReadNarrow = GitHubRead.extend({ ...narrow });

/** A Gmail message read whose result the history withheld: no message card, no "Show the rest". */
export const GmailRead = meta.story({
  ...desktop,
  render: (args) => (
    <ToolRowFrame icon="mail" label={GMAIL_ROW}>
      <ToolResultCut {...args} source="Gmail" kept="none" />
    </ToolRowFrame>
  ),
  play: async ({ canvasElement, userEvent }) => {
    const name = "Gmail result too large to show here";
    await noteHolds(canvasElement, name, GMAIL_WORDS);
    await focusPassesTheNote(canvasElement, userEvent, GMAIL_ROW, name);
  },
});
export const GmailReadNarrow = GmailRead.extend({ ...narrow });

/** A plain-text result the history cut: its start above, then the note. */
export const PlainTextStart = meta.story({
  ...desktop,
  render: () => (
    <ToolRowFrame icon="run" label="Bash · tail -n 4000 axes.log">
      <pre
        style={{
          margin: 0,
          font: `400 11.5px/1.5 ${font.mono}`,
          color: color.inkDim,
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {SHELL_HEAD}
      </pre>
      <ToolResultCut kept="start" />
    </ToolRowFrame>
  ),
  play: async ({ canvasElement }) => {
    const note = await noteHolds(canvasElement, "Result too large to show here", START_WORDS);
    const head = canvasElement.querySelector("pre")!;
    await expect(
      head.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING,
      "TOOL_RESULT_CUT_START_ABOVE",
    ).toBeTruthy();
  },
});
export const PlainTextStartNarrow = PlainTextStart.extend({ ...narrow });

/** All three at 320px, for one capture. */
export const EveryState = meta.story({
  ...narrow,
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, width: "100%" }}>
      <ToolRowFrame icon="issue-open" label={GITHUB_ROW}>
        <ToolResultCut source="GitHub" />
      </ToolRowFrame>
      <ToolRowFrame icon="mail" label={GMAIL_ROW}>
        <ToolResultCut source="Gmail" />
      </ToolRowFrame>
      <ToolRowFrame icon="run" label="Bash · tail -n 4000 axes.log">
        <pre
          style={{
            margin: 0,
            font: `400 11.5px/1.5 ${font.mono}`,
            color: color.inkDim,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {SHELL_HEAD}
        </pre>
        <ToolResultCut kept="start" />
      </ToolRowFrame>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelectorAll("[role='note']")).toHaveLength(3);
    await expect(overflowing(canvasElement), "TOOL_RESULT_CUT_FITS").toEqual([]);
  },
});
