import preview from "#.storybook/preview";
import { expect, waitFor } from "storybook/test";

import {
  accountLabels,
  L,
  longAccountLabels,
  manyUserAccountLabels,
  systemAccountLabels,
  uncountedAccountLabels,
  unreadStarredLabels,
  withheldAccountLabels,
} from "../../fixtures/gmail.js";
import { GmailLabelList, LABELS_LINE, LABELS_META } from "../../src/google/GmailLabelList.js";
import { CONTROL_RING, ROW_RING, ring, stage } from "../_stage.js";
import { desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * An account's Gmail labels (#4653; brief of 2026-12-04 §2, ruling Q2): the
 * inventory `list_labels` answered, not a thread's chip row. System labels
 * as words in Gmail's order, the owner's labels alphabetically, counts with
 * threads first, a missing count as "—" and never 0, and the first twelve of
 * the owner's labels before "Show all N labels", which expands in place and
 * moves focus to the first row it revealed.
 */
const meta = preview.meta({
  title: "Gmail/GmailLabelList",
  component: GmailLabelList,
  decorators: [stage],
  args: { labels: accountLabels },
});

/** The visible names of one group's rows, in order. */
const names = (root: HTMLElement, group: "system" | "user") =>
  [...root.querySelectorAll(`[data-gmail-label-group='${group}'] .bk-gm-lname`)].map(
    (n) => n.textContent,
  );
const row = (root: HTMLElement, id: string) =>
  root.querySelector<HTMLElement>(`[data-gmail-account-label='${id}']`)!;

/** System labels and eight of the owner's: words in Gmail's order, then the owner's alphabetically. */
export const Typical = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByRole("heading", { name: "Labels · 19" })).toBeVisible();
    await expect(canvas.getByText(LABELS_LINE)).toBeVisible();
    await expect(canvas.getByText(LABELS_META)).toBeVisible();
    await expect(names(canvasElement, "system"), "GMAIL_LABEL_LIST_STORY_SYSTEM_ORDER").toEqual([
      "Inbox",
      "Starred",
      "Important",
      "Sent",
      "Draft",
      "Spam",
      "Trash",
      "Unread",
      "Primary",
      "Updates",
      "Yellow star",
    ]);
    await expect(names(canvasElement, "user"), "GMAIL_LABEL_LIST_STORY_ALPHABETICAL").toEqual([
      "Calypso",
      "Estate · herds and orchards",
      "Family",
      "Ithaca",
      "Ithaca/House",
      "Raft",
      "Suitors — deal with after the festival of Apollo, not before",
      "Voyage",
    ]);
    await expect(canvas.getByRole("list", { name: "System labels" })).toBeVisible();
    await expect(canvas.getByRole("list", { name: "Your labels" })).toBeVisible();
    await expect(row(canvasElement, "INBOX")).toHaveAccessibleName(
      "Inbox: 12 of 340 threads unread, 18 of 512 messages unread",
    );
    await expect(row(canvasElement, "STARRED")).toHaveAccessibleName(
      "Starred: 0 of 27 threads unread, 0 of 31 messages unread",
    );
    await expect(
      row(canvasElement, "STARRED").querySelector("[data-gmail-label-counts]"),
    ).toHaveTextContent("27 threads · 31 messages");
  },
});
export const TypicalNarrow = Typical.extend({ ...narrow });

/** Play assertion 3 of the brief: UNREAD and STARRED, which the chip row says as flags, are two labels here. */
export const UnreadAndStarred = meta.story({
  args: { labels: unreadStarredLabels },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    const items = canvas.getAllByRole("listitem");
    await expect(items, "GMAIL_LABEL_LIST_STORY_TWO_ITEMS").toHaveLength(2);
    await expect(items[0]!, "GMAIL_LABEL_LIST_STORY_STARRED").toHaveAccessibleName(/^Starred/);
    await expect(items[1]!, "GMAIL_LABEL_LIST_STORY_UNREAD").toHaveAccessibleName(/^Unread/);
  },
});
export const UnreadAndStarredNarrow = UnreadAndStarred.extend({ ...narrow });

/** Forty-eight of the owner's labels: every system label, the first twelve of the owner's, then Show all. */
export const ManyLabels = meta.story({
  args: { labels: [...systemAccountLabels, ...manyUserAccountLabels] },
  ...desktop,
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(names(canvasElement, "system")).toHaveLength(11);
    await expect(names(canvasElement, "user"), "GMAIL_LABEL_LIST_STORY_FIRST_TWELVE").toHaveLength(
      12,
    );
    const more = canvas.getByRole("button", { name: "Show all 48 labels" });
    // From the keyboard: Show all is the list's only tab stop, with a visible ring.
    await userEvent.tab();
    await expect(document.activeElement, "Show all is the first tab stop").toBe(more);
    await expect(ring(more), "GMAIL_LABEL_LIST_STORY_SHOW_ALL_RING").toEqual(CONTROL_RING);
  },
});
export const ManyLabelsNarrow = ManyLabels.extend({ ...narrow });

/**
 * Play assertion 5 of the brief: "Show all 48 labels" from the keyboard. The
 * list expands in place, the button goes, and focus is on the 13th of the
 * owner's labels, with the row's inset ring.
 */
export const ManyLabelsExpanded = meta.story({
  args: ManyLabels.input.args,
  ...desktop,
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    const more = canvas.getByRole("button", { name: "Show all 48 labels" });
    more.focus();
    await userEvent.keyboard("{Enter}");
    const rows = () => [
      ...canvasElement.querySelectorAll<HTMLElement>("[data-gmail-label-group='user'] li"),
    ];
    await waitFor(() => expect(rows(), "GMAIL_LABEL_LIST_STORY_EXPANDED").toHaveLength(48));
    await expect(document.activeElement, "GMAIL_LABEL_LIST_STORY_FOCUS_13TH").toBe(rows()[12]);
    await expect(document.activeElement).toHaveAccessibleName(/^Voyage\/Elpenor: /);
    await expect(ring(rows()[12]!), "GMAIL_LABEL_LIST_STORY_ROW_RING").toEqual(ROW_RING);
    await expect(
      canvas.queryByRole("button", { name: /Show all/ }),
      "GMAIL_LABEL_LIST_STORY_BUTTON_GONE",
    ).toBeNull();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const ManyLabelsExpandedNarrow = ManyLabelsExpanded.extend({ ...narrow });

/** Long and nested names: a deep path, a sentence, the longest name the payload carries and an escaped one, each whole and wrapping inside the card. */
export const LongNames = meta.story({
  args: { labels: longAccountLabels },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(
      row(canvasElement, L.longest.id).querySelector(".bk-gm-lname")!.textContent,
      "GMAIL_LABEL_LIST_STORY_LONGEST_WHOLE",
    ).toBe(L.longest.name);
    await expect(row(canvasElement, L.escaped.id).querySelector(".bk-gm-lname")!.textContent).toBe(
      L.escaped.name,
    );
    await expect(names(canvasElement, "user")[0]).toBe(
      "Ithaca/House/Storerooms/Wine, grain and the oil Eurycleia keeps back",
    );
  },
});
export const LongNamesNarrow = LongNames.extend({ ...narrow });

/** A name the host withheld: the label's id, in mono, after the named ones. */
export const WithheldName = meta.story({
  args: { labels: withheldAccountLabels },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(names(canvasElement, "user")).toEqual(["Family", "Voyage", "Label_8812"]);
    await expect(
      getComputedStyle(row(canvasElement, "Label_8812").querySelector(".bk-gm-lname")!).fontFamily,
      "GMAIL_LABEL_LIST_STORY_WITHHELD_MONO",
    ).toContain("JetBrains Mono");
  },
});
export const WithheldNameNarrow = WithheldName.extend({ ...narrow });

/** Play assertion 4 of the brief: counts the payload did not give are "—", heard as "count not given", never a 0. */
export const CountsNotGiven = meta.story({
  args: { labels: uncountedAccountLabels },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    for (const item of canvas.getAllByRole("listitem")) {
      await expect(
        item.querySelector("[data-gmail-label-counts]")!.textContent,
        "GMAIL_LABEL_LIST_STORY_NULL_DASH",
      ).toContain("—");
      await expect(item, "GMAIL_LABEL_LIST_STORY_NULL_SPOKEN").toHaveAccessibleName(
        /count not given/,
      );
      await expect(item.textContent ?? "", "GMAIL_LABEL_LIST_STORY_NULL_NEVER_ZERO").not.toMatch(
        /\d/,
      );
    }
  },
});
export const CountsNotGivenNarrow = CountsNotGiven.extend({ ...narrow });

/** Gmail returned no labels. */
export const Empty = meta.story({
  args: { labels: [] },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByText("Gmail returned no labels for this account.")).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "Labels · 0" })).toBeVisible();
    await expect(canvas.queryAllByRole("listitem")).toHaveLength(0);
  },
});
export const EmptyNarrow = Empty.extend({ ...narrow });
