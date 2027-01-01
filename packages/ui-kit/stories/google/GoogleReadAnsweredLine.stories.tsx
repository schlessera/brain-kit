import preview from "#.storybook/preview";
import { expect, fn, waitFor } from "storybook/test";

import {
  answeredHostile,
  answeredLong,
  answeredThread,
  answeredWithheld,
  changeReads,
  changeReadsPartlyWithheld,
  grantReadsPartlyWithheld,
  searchHits,
  threadPageReads,
} from "../../fixtures/google-read-answered.js";
import {
  GoogleReadAnsweredLine,
  type GoogleReadAnsweredBy,
} from "../../src/google/GoogleReadAnsweredLine.js";
import { accent } from "../../src/tokens.js";
import { drawnText } from "../../tests/_drawn-text.js";
import { stage } from "../_stage.js";
import { containment, desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * Google's read requests Brain answered without a card (#5215; the
 * session-grant amendment of ruling 8): the read card's quieter sibling.
 * One line per request, or one for a run of them from one call; it says what
 * answered, opens to Google's dialog, inert, and ends the grant that answered.
 * A search's or a thread read's own reads have no grant to end.
 */
/** A live session grant answered: the line offers its end. */
const LIVE = { kind: "grant", grant: "live" } as const;

const meta = preview.meta({
  title: "Gmail/GoogleReadAnsweredLine",
  component: GoogleReadAnsweredLine,
  decorators: [stage],
  args: { entries: [answeredThread], answeredBy: LIVE as GoogleReadAnsweredBy, onEndGrant: fn() },
});

const summary = (root: HTMLElement) =>
  root.querySelector<HTMLElement>("[data-google-answered-summary]")!;
const endControl = (root: HTMLElement) =>
  root.querySelector<HTMLElement>("[data-google-read-answered] [data-bk-button]");
/** How many lines the closed line's summary takes (#5604): an outcome that fits keeps the line to one row. */
const summaryLines = (root: HTMLElement) =>
  summary(root).getBoundingClientRect().height /
  parseFloat(getComputedStyle(summary(root)).lineHeight);

/** One thread read the session grant answered: one line, with the first line of Google's message, and the control that ends the grant. */
export const SingleAnswered = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(summary(canvasElement).textContent).toBe(
      "Google asked to read a thread: allowed for this session · Read the thread The loom, again · Penelope · 12 Jul",
    );
    // Half a line of slack: two lines measure a hair under twice the line height.
    await expect(
      summary(canvasElement).getBoundingClientRect().height,
      "ANSWERED_LINE_ONE_LINE",
    ).toBeLessThan(1.5 * parseFloat(getComputedStyle(summary(canvasElement)).lineHeight));
    await expect(
      canvas.getByRole("button", { name: "End this chat's grant for reading threads" }),
    ).toBeVisible();
    const where = containment(canvasElement, ["The loom, again", "Penelope"]);
    await expect(where.unguarded, "nothing Google wrote sits outside an untrusted field").toEqual(
      [],
    );
    await expect(where.guarded).toEqual(["The loom, again", "Penelope"]);
    await expect(
      canvasElement.textContent,
      "Google's question stays in the details until opened",
    ).not.toContain("Allow Brain to run get_thread?");
  },
});
export const SingleAnsweredNarrow = SingleAnswered.extend({ ...narrow });

/** Opened: Google's dialog as the payload carries it, the message, the question, every choice offered and the one Brain sent. */
export const SingleAnsweredOpen = meta.story({
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    const toggle = canvas.getByRole("button", { name: /^Google asked to read a thread/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const dialog = canvasElement.querySelector<HTMLElement>("[data-google-answered-dialog]")!;
    await expect(
      dialog.querySelector("[data-google-message] [data-untrusted-text]")!.textContent,
    ).toBe("Read the thread The loom, again · Penelope · 12 Jul");
    await expect(dialog.querySelector("[data-google-answered-question]")!.textContent).toBe(
      "Allow Brain to run get_thread?",
    );
    await expect(
      [...dialog.querySelectorAll("[data-google-answered-choices] li")].map((li) => li.textContent),
    ).toEqual([
      "ALLOW_ONCE · Allow · sent",
      "ALLOW_RESOURCE_ALWAYS · Always allow this thread",
      "ALLOW_TOOL_ALWAYS · Always allow",
      "DENY_ONCE · Don't allow",
    ]);
    await expect(dialog.querySelector("[data-google-answered-sent]")!.textContent).toBe(
      "Allow once",
    );
    await expect(canvasElement.querySelector("[data-google-answered-why]")!.textContent).toBe(
      "Brain answered Allow once for you: this chat holds a session grant for reading threads.",
    );
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
  },
});
export const SingleAnsweredOpenNarrow = SingleAnsweredOpen.extend({ ...narrow });

/** A search's own thread reads, grouped: one line for the run, one entry per read, and no grant to end. */
export const SearchGrouped = meta.story({
  args: { entries: searchHits, answeredBy: { kind: "search" } },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(summary(canvasElement).textContent).toBe(
      "Google asked to read 3 threads: allowed with the search",
    );
    // Half a line of slack: two lines measure a hair under twice the line height.
    await expect(summaryLines(canvasElement), "SEARCH_LINE_ONE_ROW").toBeLessThan(1.5);
    await expect(
      endControl(canvasElement),
      "SEARCH_NO_END_CONTROL: a search's reads have no grant to end",
    ).toBeNull();
    await expect(
      canvasElement.querySelectorAll("[data-google-read-answered]"),
      "one line for the run",
    ).toHaveLength(1);
    await userEvent.click(canvas.getByRole("button", { name: /^Google asked to read 3 threads/ }));
    const entries = [
      ...canvasElement.querySelectorAll<HTMLElement>("[data-google-answered-entry]"),
    ];
    await expect(
      entries.map((li) => li.dataset.googleAnsweredEntry),
      "GROUP_ONE_ENTRY_EACH",
    ).toEqual(["answered-hit-1", "answered-hit-2", "answered-hit-3"]);
    await expect(
      entries.map(
        (li) => li.querySelector("[data-google-message] [data-untrusted-text]")!.textContent,
      ),
    ).toEqual([
      "Read the thread The loom, again · Penelope · 12 Jul",
      "Read the thread Wool for the shroud · Eurycleia · 11 Jul",
      "Read the thread Suitors at supper, a count · Penelope · 9 Jul",
    ]);
    await expect(canvasElement.querySelector("[data-google-answered-why]")!.textContent).toBe(
      "Brain answered Allow once for you: these reads belong to a search you allowed.",
    );
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
  },
});
export const SearchGroupedNarrow = SearchGrouped.extend({ ...narrow });

/**
 * A thread page's own message reads (#6038), grouped: the thread read's listing was allowed, and it answered each read
 * of an email it listed. One line that names the thread read, one entry per read, and no grant to end.
 */
export const ThreadPage = meta.story({
  args: { entries: threadPageReads, answeredBy: { kind: "thread" } },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    const width = widthOf(parameters);
    await holdsTogether(canvasElement, width, { controls: 1 });
    await expect(summary(canvasElement).textContent, "THREAD_LINE_NAMES_THE_THREAD_READ").toBe(
      "Google asked to read 3 emails: allowed with the thread read",
    );
    await expect(
      canvasElement.querySelector("[data-google-read-answered]")!.getAttribute("data-answered-by"),
      "THREAD_LINE_KIND",
    ).toBe("thread");
    // Half a line of slack: two lines measure a hair under twice the line height.
    await expect(summaryLines(canvasElement), "THREAD_LINE_ONE_ROW").toBeLessThan(1.5);
    // At 320px "Google asked to …" gives way, and what answered still shows whole.
    await outcomeShown(canvasElement, width, "THREAD");
    await expect(
      endControl(canvasElement),
      "THREAD_NO_END_CONTROL: a thread read's own reads have no grant to end",
    ).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: /^Google asked to read 3 emails/ }));
    const entries = [
      ...canvasElement.querySelectorAll<HTMLElement>("[data-google-answered-entry]"),
    ];
    await expect(
      entries.map((li) => li.dataset.googleAnsweredEntry),
      "THREAD_ONE_ENTRY_EACH",
    ).toEqual(["answered-page-1", "answered-page-2", "answered-page-3"]);
    await expect(
      entries.map(
        (li) => li.querySelector("[data-google-message] [data-untrusted-text]")!.textContent,
      ),
    ).toEqual([
      "Read the message The loom, again · Penelope · 12 Jul",
      "Read the message Re: The loom, again · Eurycleia · 12 Jul",
      "Read the message Re: The loom, again · Telemachus · 12 Jul",
    ]);
    await expect(
      canvasElement.querySelector("[data-google-answered-why]")!.textContent,
      "THREAD_WHY",
    ).toBe("Brain answered Allow once for you: these reads belong to a thread read you allowed.");
    await holdsTogether(canvasElement, width, { controls: 1 });
  },
});
export const ThreadPageNarrow = ThreadPage.extend({ ...narrow });

/** A change's own reads (#5517), the ones its re-preparation repeated after its card: one line that names the change, and no grant to end. */
export const ChangeReads = meta.story({
  args: { entries: changeReads, answeredBy: { kind: "write" } },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(summary(canvasElement).textContent).toBe(
      "Google asked to read 2 emails: allowed with the change",
    );
    await expect(summaryLines(canvasElement), "WRITE_LINE_ONE_ROW").toBeLessThan(1.5);
    await expect(
      endControl(canvasElement),
      "WRITE_NO_END_CONTROL: a change's reads have no grant to end",
    ).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: /^Google asked to read 2 emails/ }));
    const entries = [
      ...canvasElement.querySelectorAll<HTMLElement>("[data-google-answered-entry]"),
    ];
    await expect(
      entries.map((li) => li.dataset.googleAnsweredEntry),
      "WRITE_ONE_ENTRY_EACH",
    ).toEqual(["answered-change-1", "answered-change-2"]);
    await expect(canvasElement.querySelector("[data-google-answered-why]")!.textContent).toBe(
      "Brain answered Allow once for you: these reads belong to a change you allowed.",
    );
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
  },
});
export const ChangeReadsNarrow = ChangeReads.extend({ ...narrow });

/** A long dialog message folds behind "Show all" inside the details, as on the card. */
export const LongDialog = meta.story({
  args: { entries: [answeredLong] },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Google asked to read a thread/ }));
    const body = canvasElement.querySelector<HTMLElement>(
      "[data-google-message] [data-untrusted-text]",
    )!;
    const lineHeight = parseFloat(getComputedStyle(body).lineHeight);
    await waitFor(() => expect(canvas.getByRole("button", { name: "Show all" })).toBeVisible());
    await expect(body.getBoundingClientRect().height, "three lines show").toBeLessThanOrEqual(
      3 * lineHeight + 1,
    );
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 3 });
    await userEvent.click(canvas.getByRole("button", { name: "Show all" }));
    await expect(body.getBoundingClientRect().height, "all five lines show").toBeGreaterThan(
      4 * lineHeight,
    );
  },
});
export const LongDialogNarrow = LongDialog.extend({ ...narrow });

/** The grant that answered has ended: the line stays, says so, and offers nothing to press but its details. */
export const EndedGrant = meta.story({
  args: { answeredBy: { kind: "grant", grant: "ended" } },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(endControl(canvasElement), "an ended grant has nothing to end").toBeNull();
    await expect(canvasElement.querySelector("[data-google-grant-ended]")!.textContent).toBe(
      "Grant ended",
    );
  },
});
export const EndedGrantNarrow = EndedGrant.extend({ ...narrow });

/** One press ends the grant once; while that end is on its way the control is inert. */
export const EndGrantOnce = meta.story({
  ...desktop,
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: "End this chat's grant for reading threads" }),
    );
    await expect(args.onEndGrant, "LINE_END_ONCE").toHaveBeenCalledTimes(1);
  },
});

export const Ending = meta.story({
  args: { answeredBy: { kind: "grant", grant: "ending" } },
  ...desktop,
  play: async ({ args, canvas, canvasElement, parameters }) => {
    const control = canvas.getByRole("button", {
      name: "End this chat's grant for reading threads",
    });
    await expect(control).toBeDisabled();
    await expect(control).not.toHaveAttribute("aria-disabled");
    control.click();
    await expect(args.onEndGrant, "an end on its way is not sent again").not.toHaveBeenCalled();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
  },
});

/** A link, an image, a tag and direction-changing characters in Google's message: all of it stays text, every hidden character drawn. */
export const HostileDialog = meta.story({
  args: { entries: [answeredHostile] },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    const line = summary(canvasElement);
    await expect(line.querySelectorAll("a, img").length, "the line's summary is text").toBe(0);
    // Each chip's name, which says nothing about what the chip draws.
    await expect(
      [...line.querySelectorAll("[data-hidden-char]")].map((el) =>
        el.getAttribute("data-hidden-char"),
      ),
      "HOSTILE_LINE_MARKED",
    ).toEqual(["‹U+202E›", "‹U+200F›"]);
    // What a sighted reader sees: Google's first line, without its bold marks, each marker drawn where its character was.
    await expect(
      drawnText(line.querySelector("[data-untrusted-field]")!),
      "HOSTILE_LINE_DRAWN: Google's words as drawn",
    ).toBe(
      'Read the thread Invoice for the shroud wool ‹U+202E›txt.exe · see‹U+200F› [the ledger](https://ithaca-steward.example/ledger) ![seal](https://ithaca-steward.example/seal.png) <img src="https://ithaca-steward.example/pixel.png">',
    );
    await userEvent.click(canvas.getByRole("button", { name: /^Google asked to read a thread/ }));
    const message = canvasElement.querySelector<HTMLElement>(
      "[data-google-answered-dialog] [data-google-message]",
    )!;
    await expect(
      message.querySelectorAll("a, img, button[data-link], [role='link']").length,
      "HOSTILE_NO_LINK_OR_IMAGE",
    ).toBe(0);
    await expect(message.textContent).toContain(
      "[the ledger](https://ithaca-steward.example/ledger)",
    );
    await expect(message.textContent).toContain("![seal](https://ithaca-steward.example/seal.png)");
    await expect(message.textContent).toContain("<img src=");
    // Each chip's name, which says nothing about what the chip draws.
    await expect(
      [...message.querySelectorAll("[data-hidden-char]")].map((el) =>
        el.getAttribute("data-hidden-char"),
      ),
      "HOSTILE_BIDI_VISIBLE",
    ).toEqual(["‹U+202E›", "‹U+200F›"]);
    // What a sighted reader sees: the message with each marker drawn where its character was, in the bold part and outside it.
    await expect(
      drawnText(message.querySelector("[data-untrusted-text]")!),
      "HOSTILE_BIDI_DRAWN: the message as drawn",
    ).toBe(
      'Read the thread Invoice for the shroud wool ‹U+202E›txt.exe · see‹U+200F› [the ledger](https://ithaca-steward.example/ledger) ![seal](https://ithaca-steward.example/seal.png) <img src="https://ithaca-steward.example/pixel.png">',
    );
    await expect(canvasElement.textContent).not.toContain("\u202E");
    await expect(canvasElement.textContent).not.toContain("\u200F");
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
  },
});
export const HostileDialogNarrow = HostileDialog.extend({ ...narrow });

const outcome = (root: HTMLElement) =>
  root.querySelector<HTMLElement>("[data-google-answered-outcome]")!;

/**
 * Whether the outcome shows whole beside the summary (#5604 item 12): inside
 * the line's visible box and the card, and not cut itself. At 320px "Google
 * asked to …" no longer fits beside it, so there the ask gives way: cut by the
 * ellipsis, or, where too little of it would show, clipped from view while the
 * toggle's accessible name keeps it. An outcome wider than the whole line
 * wraps instead of being cut, and a run's count stays with its word.
 */
async function outcomeShown(root: HTMLElement, width: "narrow" | "desktop", label: string) {
  const line = summary(root).getBoundingClientRect(),
    card = root.querySelector<HTMLElement>("[data-google-read-answered]")!.getBoundingClientRect(),
    word = outcome(root),
    box = word.getBoundingClientRect();
  await expect(
    {
      inside: box.left >= line.left - 0.5 && box.right <= line.right + 0.5,
      inCard:
        box.left >= card.left - 0.5 &&
        box.right <= card.right + 0.5 &&
        box.top >= card.top - 0.5 &&
        box.bottom <= card.bottom + 0.5,
      // One pixel of rounding slack, as the kit's other label checks allow.
      whole: word.scrollWidth <= word.clientWidth + 1,
    },
    `${label}_OUTCOME_SHOWN`,
  ).toEqual({ inside: true, inCard: true, whole: true });
  const held = word.querySelector<HTMLElement>("[data-google-answered-held]");
  if (held) await expect(held.getClientRects().length, `${label}_COUNT_KEEPS_ITS_WORD`).toBe(1);
  if (width === "narrow") {
    const ask = root.querySelector<HTMLElement>("[data-google-answered-ask]")!;
    const clipped = ask.getBoundingClientRect().width <= 1;
    await expect(ask.scrollWidth > ask.clientWidth || clipped, `${label}_ASK_GIVES_WAY`).toBe(true);
    await expect(
      document.documentElement.scrollWidth,
      `${label}_NO_PAGE_OVERFLOW`,
    ).toBeLessThanOrEqual(document.documentElement.clientWidth);
  }
}

/**
 * The session grant chose Allow once, and the request carrying it was stopped
 * before it reached Google (#5576): the line says "withheld" in red where it
 * would say what answered, and its grant can still be ended.
 */
export const Withheld = meta.story({
  args: { entries: [answeredWithheld] },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(summary(canvasElement).textContent, "WITHHELD_LINE_SAYS_SO").toBe(
      "Google asked to read a thread: withheld · Read the thread The loom, again · Penelope · 12 Jul",
    );
    await expect(
      canvasElement.querySelector("[data-google-read-answered]")!.getAttribute("data-withheld"),
      "WITHHELD_LINE_MARKED",
    ).toBe("1");
    // Drawn apart from an answered line, not by its words alone: the outcome takes the red ink an answered one never does.
    await expect(outcome(canvasElement).style.color, "WITHHELD_OUTCOME_INK").toBe(accent.red.ink);
    await expect(
      getComputedStyle(outcome(canvasElement)).color,
      "WITHHELD_OUTCOME_DRAWN_APART",
    ).not.toBe(getComputedStyle(summary(canvasElement)).color);
    await expect(
      summary(canvasElement).getBoundingClientRect().height,
      "WITHHELD_LINE_ONE_LINE",
    ).toBeLessThan(1.5 * parseFloat(getComputedStyle(summary(canvasElement)).lineHeight));
    // #5604 item 12: at 320px beside the grant's End, "withheld" still shows whole; "Google asked to …" is cut instead.
    await outcomeShown(canvasElement, widthOf(parameters), "WITHHELD");
    await expect(
      canvas.getByRole("button", { name: "End this chat's grant for reading threads" }),
      "a withheld answer leaves its grant to end",
    ).toBeVisible();
  },
});
export const WithheldNarrow = Withheld.extend({ ...narrow });

/** Opened: Brain chose Allow once, Google never received it, and the host's cause. */
export const WithheldOpen = meta.story({
  args: { entries: [answeredWithheld] },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: /^Google asked to read a thread: withheld/ }),
    );
    await expect(
      canvasElement.querySelector("[data-google-answered-why]")!.textContent,
      "WITHHELD_WHY_CHOSE",
    ).toBe("Brain chose Allow once for you: this chat holds a session grant for reading threads.");
    await expect(
      canvasElement.querySelector("[data-google-answered-withheld-note]")!.textContent,
      "WITHHELD_NOTE",
    ).toBe("Google never received this answer: it was stopped before it left.");
    const dialog = canvasElement.querySelector<HTMLElement>("[data-google-answered-dialog]")!;
    await expect(
      [...dialog.querySelectorAll("[data-google-answered-choices] li")].map((li) => li.textContent),
      "WITHHELD_CHOICE_MARKED",
    ).toEqual([
      "ALLOW_ONCE · Allow · withheld",
      "ALLOW_RESOURCE_ALWAYS · Always allow this thread",
      "ALLOW_TOOL_ALWAYS · Always allow",
      "DENY_ONCE · Don't allow",
    ]);
    await expect(
      dialog.querySelector("[data-google-answered-sent]")!.previousElementSibling!.textContent,
      "WITHHELD_NOT_SENT",
    ).toBe("Withheld");
    await expect(
      dialog.querySelector("[data-google-answered-withheld]")!.textContent,
      "WITHHELD_CAUSE",
    ).toBe("recipient_restricted");
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
  },
});
export const WithheldOpenNarrow = WithheldOpen.extend({ ...narrow });

/** A change's two reads, one withheld: the line counts it, and only that entry says so. */
export const ChangeReadsPartlyWithheld = meta.story({
  args: { entries: changeReadsPartlyWithheld, answeredBy: { kind: "write" } },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters, userEvent }) => {
    await expect(summary(canvasElement).textContent, "PARTLY_WITHHELD_LINE").toBe(
      "Google asked to read 2 emails: allowed with the change, 1 withheld",
    );
    await outcomeShown(canvasElement, widthOf(parameters), "PARTLY_WITHHELD");
    // With no control beside it, this outcome fits a 320px line: only one that cannot fit takes a second line.
    await expect(summaryLines(canvasElement), "PARTLY_WITHHELD_ONE_ROW").toBeLessThan(1.5);
    await userEvent.click(canvas.getByRole("button", { name: /^Google asked to read 2 emails/ }));
    await expect(canvasElement.querySelector("[data-google-answered-why]")!.textContent).toBe(
      "Brain answered Allow once for you: these reads belong to a change you allowed.",
    );
    await expect(
      canvasElement.querySelector("[data-google-answered-withheld-note]")!.textContent,
      "PARTLY_WITHHELD_NOTE",
    ).toBe("Google never received one of these answers: it was stopped before it left.");
    const causes = [
      ...canvasElement.querySelectorAll<HTMLElement>("[data-google-answered-entry]"),
    ].map((li) => li.querySelector("[data-google-answered-withheld]")?.textContent ?? null);
    await expect(causes, "PARTLY_WITHHELD_ONLY_ITS_ENTRY").toEqual([null, "policy_changed"]);
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
  },
});
export const ChangeReadsPartlyWithheldNarrow = ChangeReadsPartlyWithheld.extend({ ...narrow });

/**
 * Two reads from one call that the session grant answered, one withheld
 * (#5604): the longest outcome beside End grant. At 320px it is wider than
 * the room the control leaves, so it wraps onto a second line, breaking before
 * "1 withheld", rather than being cut; at desktop width it stays on one row.
 */
export const GrantReadsPartlyWithheld = meta.story({
  args: { entries: grantReadsPartlyWithheld },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    const width = widthOf(parameters);
    await holdsTogether(canvasElement, width, { controls: 2 });
    await expect(summary(canvasElement).textContent, "GRANT_PARTLY_WITHHELD_LINE").toBe(
      "Google asked to read 2 threads: allowed for this session, 1 withheld",
    );
    await expect(
      canvas.getByRole("button", { name: "End this chat's grant for reading threads" }),
      "GRANT_PARTLY_WITHHELD_END_OFFERED",
    ).toBeVisible();
    await outcomeShown(canvasElement, width, "GRANT_PARTLY_WITHHELD");
    // Only where it cannot fit does the outcome take a second line; at desktop width the line stays one row.
    if (width === "desktop")
      await expect(summaryLines(canvasElement), "GRANT_PARTLY_WITHHELD_ONE_ROW").toBeLessThan(1.5);
    else
      await expect(
        summaryLines(canvasElement),
        "GRANT_PARTLY_WITHHELD_TWO_LINES_AT_MOST",
      ).toBeLessThan(2.5);
  },
});
export const GrantReadsPartlyWithheldNarrow = GrantReadsPartlyWithheld.extend({ ...narrow });
