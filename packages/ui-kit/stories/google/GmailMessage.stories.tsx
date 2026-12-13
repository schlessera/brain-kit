import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, waitFor } from "storybook/test";

import {
  clampedMessage,
  cutDraft,
  DRAFT_ID,
  herdsLastSlice,
  herdsLaterSlice,
  herdsMessage,
  herdsRest,
  hiddenCharsMessage,
  L,
  linkMessage,
  longDraft,
  loomDraft,
  loomMessages,
  noBodyMessage,
  quotedDraft,
  spartaMessages,
  structuredDraft,
  structuredMessages,
  UNBROKEN_ADDRESS,
  UNBROKEN_FILENAME,
  unaddressedDraft,
  unbrokenMessage,
  unreadBudgetMessage,
} from "../../fixtures/gmail.js";
import {
  CONTENT_LINE_DRAFT,
  DRAFT_WITHOUT_MESSAGE,
  GmailMessage,
  STRUCTURED_LINE_DRAFT,
  type GmailBodyDetail,
  type GmailContentMessage,
  type GmailDetailFailure,
  type GmailDetailState,
} from "../../src/google/GmailMessage.js";
import { readMailbox, splitMailboxes } from "../../src/google/mail-text.js";
import { STRUCTURED_LINE_ONE } from "../../src/google/shared.js";
import { CONTROL_RING, ring, stage } from "../_stage.js";
import { cards, containment, desktop, holdsTogether, narrow, widthOf } from "./_gmail.js";

/**
 * One Gmail message (#4209; brief §3, §4, §6; rulings G2–G4). The body is
 * what the model saw, behind a provenance rule. When the payload cut it, one
 * line says how much Brain read, and the rest loads on demand through the
 * detail section GitHub uses, in its idle, loading, loaded, error,
 * rate-limited, unavailable and gone states, and the state of its own for a
 * read that waits on this chat's session grant for reading emails.
 *
 * A draft (#4653; brief of 2026-12-04 §1, ruling Q1) is the owner's own
 * unsent message: a "Draft" chip leads its labels, its head line names the
 * recipients and when it was saved, and nothing says unread. A draft Gmail
 * returned without its message says so, with its id. The rest of a cut body
 * also says when the message in Gmail no longer starts with what Brain read
 * (`changed`), and who answered a load that failed (`failure`, rulings Q3–Q5).
 */
const meta = preview.meta({
  title: "Gmail/GmailMessage",
  component: GmailMessage,
  decorators: [stage],
  args: { view: "content", message: spartaMessages[0]! },
});

const READ_LINE = "Brain read the first 32,768 of 49,152 characters.";

/** The needs-grant notice, spelled out: the grant list's and the read card's own words (#5542). */
const GRANT_NOTE =
  'The rest of this message shows once this chat holds a session grant for reading emails. Choose "Allow for this session" on a Google read card for an email in this chat, then try again.';

/** The body a removed control hands focus to: a labelled group that takes focus from script only. */
const bodyRegion = (canvasElement: HTMLElement) =>
  canvasElement.querySelector<HTMLElement>("[data-gmail-message-body]")!;

const cut = (
  state: GmailDetailState,
  extra: Partial<GmailBodyDetail> = {},
): GmailContentMessage => ({
  ...herdsMessage,
  detail: { state, onLoad: fn(), onRetry: fn(), ...extra },
});

/** A short message: sender, address, recipients, body. */
const short: GmailContentMessage = {
  ...spartaMessages[0]!,
  untrusted: {
    ...spartaMessages[0]!.untrusted,
    body: "Nestor sent me on with a chariot and his son. I will write from Sparta.",
  },
};

export const Short = meta.story({
  args: { view: "content", message: short },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByRole("article", { name: "Email from Telemachus" })).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "Leaving for Sparta" })).toBeVisible();
    await expect(canvasElement.querySelector("[data-gmail-recipients]")!.textContent).toBe(
      "to Odysseus · cc Penelope",
    );
    await expect(
      canvas.queryByRole("button", { name: /Show whole message/ }),
      "a short body is not clamped",
    ).toBeNull();
    await expect(
      canvasElement.querySelector("[data-brain-read]"),
      "an uncut body has no read line",
    ).toBeNull();
  },
});
export const ShortNarrow = Short.extend({ ...narrow });

/**
 * A long body: six lines on desktop, four on a phone, then "Show whole
 * message", which un-clamps in place. The button goes with the clamp, so
 * focus moves to the message body, where the text now continues.
 */
export const Clamped = meta.story({
  args: { view: "content", message: clampedMessage },
  ...desktop,
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    const field = canvasElement.querySelector<HTMLElement>("[data-gmail-body] .bk-ut")!;
    const line = parseFloat(getComputedStyle(field).lineHeight);
    await expect(Math.round(field.getBoundingClientRect().height / line)).toBe(
      widthOf(parameters) === "narrow" ? 4 : 6,
    );
    const expand = canvas.getByRole("button", { name: "Show whole message" });
    expand.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(field.classList.contains("bk-ut-clamp")).toBe(false));
    await expect(canvas.getByText(/asked for a cup instead/)).toBeVisible();
    await waitFor(() =>
      expect(document.activeElement, "focus moves to the message body").toBe(
        bodyRegion(canvasElement),
      ),
    );
    await expect(document.activeElement).toHaveAccessibleName("Message body");
    await expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const ClampedNarrow = Clamped.extend({ ...narrow });

/** A link in the body is a button that asks first; only the interstitial's Open is a link, and it names no author. */
export const LinkInBody = meta.story({
  args: { view: "content", message: linkMessage },
  ...desktop,
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvasElement.querySelectorAll("a"), "no anchor in the body").toHaveLength(0);
    const link = canvas.getByRole("button", {
      name: "the route from Pharos, outside link to pharos.example, asks first",
    });
    link.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await waitFor(() => {
      const open = document.querySelector<HTMLDialogElement>("dialog[data-untrusted-gate]");
      if (!open?.open) throw new Error("the interstitial is not open yet");
      return open;
    });
    await expect(dialog.textContent).toContain(
      "This link was written in this email. Brain hasn't checked where it goes.",
    );
    await expect(dialog.querySelector("[data-untrusted-gate-address]")!.textContent).toBe(
      "https://charts.pharos.example/route?from=pharos&to=ithaca",
    );
    await expect(document.activeElement?.textContent, "focus starts on Stay here").toBe(
      "Stay here",
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(link));
  },
});
export const LinkInBodyNarrow = LinkInBody.extend({ ...narrow });

/** An override, a run of zero-width spaces and tag characters, each a visible marker; the joiner inside an emoji stays. */
export const RtlOverrideInBody = meta.story({
  args: { view: "content", message: hiddenCharsMessage },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    // The phone clamps the body to four lines, so it has "Show whole message"; the desktop shows it all.
    await holdsTogether(canvasElement, widthOf(parameters), {
      controls: widthOf(parameters) === "narrow" ? 1 : 0,
    });
    const body = canvasElement.querySelector("[data-gmail-body]")!.textContent!;
    await expect(body).toContain("invoice-‹U+202E›fdp.exe");
    await expect(body).toContain("Pay‹U+200B ×5›ment");
    await expect(body).toContain("‹U+E0049›‹U+E0047›‹U+E004E›‹U+E004F›‹U+E0052›‹U+E0045›");
    await expect(body).toContain("\u{1F9D1}\u{200D}\u{1F33E}");
    await expect(canvasElement.textContent ?? "").not.toMatch(/[\u{202E}\u{200B}\u{E0049}]/u);
    // The marker and "fdp.exe" read left to right: the override no longer reverses anything.
    const text = canvasElement.querySelector<HTMLElement>("[data-gmail-body] .bk-ut-p")!;
    const range = document.createRange();
    const node = [...text.querySelectorAll("bdi")]
      .map((b) => b.firstChild)
      .find((n) => n?.nodeValue?.includes("fdp.exe"))!;
    const at = node.nodeValue!.indexOf("‹U+202E›");
    range.setStart(node, at);
    range.setEnd(node, at + 1);
    const marker = range.getBoundingClientRect();
    range.setStart(node, at + "‹U+202E›".length);
    range.setEnd(node, at + "‹U+202E›".length + 1);
    await expect(range.getBoundingClientRect().left, "f follows the marker").toBeGreaterThanOrEqual(
      marker.left,
    );
  },
});
export const RtlOverrideInBodyNarrow = RtlOverrideInBody.extend({ ...narrow });

/** No text body (an HTML-only message that converted to nothing), with an attachment. */
export const NoBody = meta.story({
  args: { view: "content", message: noBodyMessage },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByText("— This message has no text body.")).toBeVisible();
    await expect(canvas.getByRole("list", { name: "Attachment" }).textContent).toBe(
      "harbour.jpg · 2.4 MB · not loaded",
    );
  },
});
export const NoBodyNarrow = NoBody.extend({ ...narrow });

/** Quoted history folds in a single message too. */
export const QuotedHistory = meta.story({
  args: { view: "content", message: loomMessages[4]! },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(canvas.getByRole("button", { name: "Show quoted text" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  },
});
export const QuotedHistoryNarrow = QuotedHistory.extend({ ...narrow });

// ----------------------------------------------------- the rest, on demand

/** Idle: how much Brain read, and the rest offered with its size. Pressing it asks the host. */
export const TruncatedIdle = meta.story({
  args: { view: "content", message: cut("idle") },
  ...desktop,
  play: async ({ args, canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(canvas.getByText(READ_LINE)).toBeVisible();
    await expect(
      canvas.getByText("Loads from Gmail when you ask. Brain won't see it."),
    ).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Show what Brain read" })).toBeVisible();
    const load = canvas.getByRole("button", { name: "Show the rest · 16,384 characters" });
    load.focus();
    await userEvent.keyboard("{Enter}");
    await expect((args.message as GmailContentMessage).detail!.onLoad).toHaveBeenCalled();
  },
});
export const TruncatedIdleNarrow = TruncatedIdle.extend({ ...narrow });

/** Loading: ghost lines; the part Brain read stops clamping, because the reader asked to read on. */
export const TruncatedLoading = meta.story({
  args: { view: "content", message: cut("loading") },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvasElement.querySelector("[data-gmail-detail='loading']")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await expect(canvasElement.querySelector("[data-gmail-body] .bk-ut-clamp")).toBeNull();
    await expect(canvas.getByText(READ_LINE)).toBeVisible();
  },
});
export const TruncatedLoadingNarrow = TruncatedLoading.extend({ ...narrow });

/**
 * Loading under reduced motion: the ghost holds still. Storybook cannot set
 * the media feature, so `tests/visual/gmail.visual.tsx` renders this story
 * with `prefers-reduced-motion: reduce` emulated and asserts nothing animates.
 */
export const TruncatedLoadingReducedMotion = meta.story({
  args: { view: "content", message: cut("loading") },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvasElement.querySelector("[data-gmail-detail='loading']")).toHaveAttribute(
      "aria-busy",
      "true",
    );
  },
});

/** Loaded: the rest under its own rule, after the line Brain's reading stopped at, which never changes. */
export const TruncatedLoaded = meta.story({
  args: { view: "content", message: cut("loaded", { rest: herdsRest }) },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByText(READ_LINE)).toBeVisible();
    await expect(canvas.getByText("Loaded for you · Brain hasn't read this")).toBeVisible();
    const line = canvasElement.querySelector("[data-brain-read]")!.getBoundingClientRect();
    const rest = canvasElement.querySelector("[data-gmail-rest]")!.getBoundingClientRect();
    await expect(rest.top, "the rest follows the line").toBeGreaterThan(line.bottom);
  },
});
export const TruncatedLoadedNarrow = TruncatedLoaded.extend({ ...narrow });

/**
 * Idle to loaded, as the host drives it, from the keyboard: Load, then the
 * rest arrives. The button goes as soon as the load starts, so focus moves
 * to the message body and stays there when the rest arrives.
 */
export const TruncatedLoadsOnDemand = meta.story({
  ...desktop,
  render: function LoadBody() {
    const [state, setState] = useState<GmailDetailState>("idle");
    return (
      <GmailMessage
        view="content"
        message={{
          ...herdsMessage,
          detail: {
            state,
            rest: state === "loaded" ? herdsRest : null,
            onLoad: () => {
              setState("loading");
              setTimeout(() => setState("loaded"), 50);
            },
          },
        }}
      />
    );
  },
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    const load = canvas.getByRole("button", { name: "Show the rest · 16,384 characters" });
    load.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(canvasElement.querySelector("[data-gmail-detail='loaded']")).not.toBeNull(),
    );
    await expect(canvas.getByText(READ_LINE)).toBeVisible();
    await expect(document.activeElement, "focus moved to the message body, not the page").toBe(
      bodyRegion(canvasElement),
    );
    await expect(document.activeElement).toHaveAccessibleName("Message body");
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const TruncatedLoadsOnDemandNarrow = TruncatedLoadsOnDemand.extend({ ...narrow });

/** Error: what Gmail answered, and Try again. */
export const TruncatedError = meta.story({
  args: { view: "content", message: cut("error", { errorStatus: 502 }) },
  ...desktop,
  play: async ({ args, canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Couldn't load the rest of this message. Gmail answered 502.",
    );
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect((args.message as GmailContentMessage).detail!.onRetry).toHaveBeenCalled();
  },
});
export const TruncatedErrorNarrow = TruncatedError.extend({ ...narrow });

/** Error with no answer at all. */
export const TruncatedNoAnswer = meta.story({
  args: { view: "content", message: cut("error") },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(canvas.getByText(/Gmail didn't answer\./)).toBeVisible();
  },
});
export const TruncatedNoAnswerNarrow = TruncatedNoAnswer.extend({ ...narrow });

/** Rate limited: when the limit resets; Try again stays enabled. */
export const TruncatedRateLimited = meta.story({
  args: { view: "content", message: cut("rate-limited", { resetAt: "07:10", resetIn: "30 min" }) },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(canvas.getByRole("button", { name: "Try again after 07:10" })).toBeVisible();
  },
});
export const TruncatedRateLimitedNarrow = TruncatedRateLimited.extend({ ...narrow });

/** Unavailable: Gmail cannot be reached from this brain right now (not connected, refused, or off by policy). */
export const TruncatedUnavailable = meta.story({
  args: { view: "content", message: cut("unavailable") },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "The rest of this message can't load: Gmail isn't available to this brain right now.",
    );
    await expect(canvas.queryByRole("button", { name: /Try again|Show the rest/ })).toBeNull();
  },
});
export const TruncatedUnavailableNarrow = TruncatedUnavailable.extend({ ...narrow });

/** Gone: Gmail no longer shows this message to this brain (deleted, or hidden since). */
export const TruncatedGone = meta.story({
  args: { view: "content", message: cut("gone") },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Gmail no longer shows this message to this brain.",
    );
  },
});
export const TruncatedGoneNarrow = TruncatedGone.extend({ ...narrow });

/**
 * Needs the session grant (#5542): Google asked to approve the read, and
 * this chat holds no session grant for reading emails to answer with. Gmail
 * did answer, so the section never says it failed or didn't answer: it says
 * how to give the grant, and keeps Try again.
 */
export const TruncatedNeedsGrant = meta.story({
  // The first 600 characters of the herds: a state past idle shows all Brain read, unclamped, and this keeps it one screen.
  args: {
    view: "content",
    message: {
      ...cut("needs-grant"),
      untrusted: {
        ...herdsMessage.untrusted,
        body: herdsMessage.untrusted.body!.slice(0, 600),
        bodyLength: 49_152 - 32_768 + 600,
      },
    },
  },
  ...desktop,
  play: async ({ args, canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    const section = canvasElement.querySelector<HTMLElement>("[data-gmail-detail='needs-grant']");
    await expect(section, "GMAIL_NEEDS_GRANT_STORY_STATE").not.toBeNull();
    await expect(canvas.getByRole("status"), "GMAIL_NEEDS_GRANT_STORY_ANNOUNCED").toHaveTextContent(
      GRANT_NOTE,
    );
    await expect(
      canvas.getByText(GRANT_NOTE, { ignore: "[role='status']" }),
      "GMAIL_NEEDS_GRANT_STORY_NOTE",
    ).toBeVisible();
    await expect(section!.textContent ?? "", "GMAIL_NEEDS_GRANT_STORY_NOT_A_FAILURE").not.toMatch(
      /didn't answer|Couldn't load|answered/,
    );
    await expect(canvas.getByText("Brain read the first 600 of 16,984 characters.")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(
      (args.message as GmailContentMessage).detail!.onRetry,
      "GMAIL_NEEDS_GRANT_STORY_RETRY",
    ).toHaveBeenCalled();
  },
});
export const TruncatedNeedsGrantNarrow = TruncatedNeedsGrant.extend({ ...narrow });

/**
 * Needs the session grant, then granted, as the host drives it from the
 * keyboard: Try again asks again, and with the grant in place the rest
 * loads. Try again goes as soon as the load starts, so focus moves to the
 * message body and stays there when the rest arrives.
 */
export const TruncatedNeedsGrantThenLoads = meta.story({
  ...desktop,
  render: function GrantThenLoad() {
    const [state, setState] = useState<GmailDetailState>("needs-grant");
    return (
      <GmailMessage
        view="content"
        message={{
          ...herdsMessage,
          detail: {
            state,
            rest: state === "loaded" ? herdsRest : null,
            onRetry: () => {
              setState("loading");
              setTimeout(() => setState("loaded"), 50);
            },
          },
        }}
      />
    );
  },
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    await expect(canvas.getByRole("status")).toHaveTextContent(GRANT_NOTE);
    const retry = canvas.getByRole("button", { name: "Try again" });
    retry.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        canvasElement.querySelector("[data-gmail-detail='loaded']"),
        "GMAIL_NEEDS_GRANT_STORY_THEN_LOADS",
      ).not.toBeNull(),
    );
    await expect(canvas.getByText("Loaded for you · Brain hasn't read this")).toBeVisible();
    await expect(canvas.getByText(READ_LINE)).toBeVisible();
    await expect(document.activeElement, "focus moved to the message body, not the page").toBe(
      bodyRegion(canvasElement),
    );
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const TruncatedNeedsGrantThenLoadsNarrow = TruncatedNeedsGrantThenLoads.extend({
  ...narrow,
});

/** A later message in a thread whose reading budget was spent: Brain read none of it. */
export const TruncatedNoneRead = meta.story({
  args: {
    view: "content",
    message: { ...unreadBudgetMessage, detail: { state: "idle", onLoad: fn() } },
  },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(
      canvas.getByText("Brain read none of this message's 6,240 characters."),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Show the rest · 6,240 characters" }),
    ).toBeVisible();
  },
});
export const TruncatedNoneReadNarrow = TruncatedNoneRead.extend({ ...narrow });

/**
 * The payload cut the body but gave no length (or none longer than what
 * arrived): the cut still wins. The line names no total, and the rest is
 * offered with no count.
 */
export const TruncatedLengthUnknown = meta.story({
  args: {
    view: "content",
    message: {
      ...herdsMessage,
      untrusted: { ...herdsMessage.untrusted, bodyLength: null },
      detail: { state: "idle", onLoad: fn() },
    },
  },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await expect(
      canvas.getByText("Brain read the first 32,768 characters of this message."),
    ).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Show the rest" })).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Show what Brain read" }),
      "a cut body never claims to be whole",
    ).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /whole message|quoted text/ })).toBeNull();
  },
});
export const TruncatedLengthUnknownNarrow = TruncatedLengthUnknown.extend({ ...narrow });

/** Cut, nothing read and no length: Brain read none of it, and the rest is offered with no count. */
export const TruncatedNoneReadLengthUnknown = meta.story({
  args: {
    view: "content",
    message: {
      ...unreadBudgetMessage,
      untrusted: { ...unreadBudgetMessage.untrusted, bodyLength: null },
      detail: { state: "idle", onLoad: fn() },
    },
  },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(canvas.getByText("Brain read none of this message.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Show the rest" })).toBeVisible();
    await expect(canvas.queryByText(/no text body/)).toBeNull();
  },
});
export const TruncatedNoneReadLengthUnknownNarrow = TruncatedNoneReadLengthUnknown.extend({
  ...narrow,
});

// ------------------------------------------------------ body slices (#6040)

/**
 * A later slice of a long body, read on from where the first one said the
 * body continues, the body going on after it: the line names the
 * characters Brain read. The host offers no rest here (a card with no chat
 * to scope it to), so none is drawn.
 */
export const SliceLater = meta.story({
  args: { view: "content", message: herdsLaterSlice },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    const line = canvas.getByText("Brain read characters 22,001 to 46,000 of 49,152.");
    await expect(line, "GMAIL_BODY_SLICE_LINE").toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Show what Brain read" }),
      "a slice never claims to be the whole message",
    ).toBeVisible();
    await expect(canvasElement.querySelector("[data-gmail-detail]")).toBeNull();
    const body = canvasElement.querySelector("[data-gmail-body]")!.getBoundingClientRect();
    await expect(line.getBoundingClientRect().top, "the line follows the body").toBeGreaterThan(
      body.top,
    );
  },
});
export const SliceLaterNarrow = SliceLater.extend({ ...narrow });

/** The last slice: it reaches the body's end, and the line still says where it started. */
export const SliceLast = meta.story({
  args: { view: "content", message: herdsLastSlice },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(
      canvas.getByText("Brain read characters 44,001 to 49,152 of 49,152."),
      "GMAIL_BODY_LAST_SLICE_LINE",
    ).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Show what Brain read" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /whole message/ })).toBeNull();
    await expect(canvas.queryByText(/no text body/)).toBeNull();
  },
});
export const SliceLastNarrow = SliceLast.extend({ ...narrow });

// ------------------------------------------- the rest after a slice (#6057)

/** The rest of a later slice is counted from where the slice ends: 49,152 less 46,000. */
const SLICE_REST = "Show the rest · 3,152 characters";

/** The later slice, with the rest after it offered. Pressing it asks the host. */
export const SliceIdle = meta.story({
  args: {
    view: "content",
    message: { ...herdsLaterSlice, detail: { state: "idle", onLoad: fn(), onRetry: fn() } },
  },
  ...desktop,
  play: async ({ args, canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await expect(
      canvas.getByText("Brain read characters 22,001 to 46,000 of 49,152."),
      "GMAIL_SLICE_REST_LINE",
    ).toBeVisible();
    await expect(
      canvas.getByText("Loads from Gmail when you ask. Brain won't see it."),
    ).toBeVisible();
    const load = canvas.getByRole("button", { name: SLICE_REST });
    await expect(load, "GMAIL_SLICE_REST_OFFERED").toBeVisible();
    load.focus();
    await userEvent.keyboard("{Enter}");
    await expect((args.message as GmailContentMessage).detail!.onLoad).toHaveBeenCalled();
  },
});
export const SliceIdleNarrow = SliceIdle.extend({ ...narrow });

/** The later slice cut to 600 characters, 22,001 to 22,600, so a state past idle, which shows all of it, stays one screen. */
const SLICE_READ_LINE = "Brain read characters 22,001 to 22,600 of 49,152.";
const sliceCut = (
  state: GmailDetailState,
  extra: Partial<GmailBodyDetail> = {},
): GmailContentMessage => ({
  ...herdsLaterSlice,
  untrusted: {
    ...herdsLaterSlice.untrusted,
    body: herdsLaterSlice.untrusted.body!.slice(0, 600),
  },
  detail: { state, onLoad: fn(), onRetry: fn(), ...extra },
});

/** Loaded: what follows the slice, under its own rule, after the line naming the characters Brain read. */
export const SliceLoaded = meta.story({
  args: {
    view: "content",
    message: sliceCut("loaded", { rest: herdsLaterSlice.untrusted.body!.slice(600, 1_200) }),
  },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByText(SLICE_READ_LINE), "GMAIL_SLICE_REST_LINE_KEPT").toBeVisible();
    await expect(canvas.getByText("Loaded for you · Brain hasn't read this")).toBeVisible();
    const line = canvasElement.querySelector("[data-brain-read]")!.getBoundingClientRect();
    const rest = canvasElement.querySelector("[data-gmail-rest]")!;
    await expect(rest.getBoundingClientRect().top, "GMAIL_SLICE_REST_AFTER_LINE").toBeGreaterThan(
      line.bottom,
    );
    await expect(rest.textContent, "GMAIL_SLICE_REST_DRAWN").toContain(
      herdsLaterSlice.untrusted.body!.slice(600, 640),
    );
  },
});
export const SliceLoadedNarrow = SliceLoaded.extend({ ...narrow });

const SLICE_CHANGED =
  "The rest can't be shown: this message in Gmail no longer has what Brain read in the same place. What Brain read is still shown above.";

/**
 * Changed: the message in Gmail no longer has what Brain read where Brain read it. A slice never began at the
 * body's start, so the words never say it no longer starts with it. Nothing to press.
 */
export const SliceChanged = meta.story({
  args: { view: "content", message: sliceCut("changed") },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    const section = canvasElement.querySelector("[data-gmail-detail='changed']")!;
    await expect(section, "GMAIL_SLICE_CHANGED_STATE").not.toBeNull();
    await expect(
      section.querySelector("[role='status']"),
      "GMAIL_SLICE_CHANGED_ANNOUNCED",
    ).toHaveTextContent(SLICE_CHANGED);
    await expect(canvas.getByText(SLICE_CHANGED), "GMAIL_SLICE_CHANGED_WORDS").toBeVisible();
    await expect(section.textContent, "GMAIL_SLICE_CHANGED_NOT_START").not.toContain(
      "no longer starts with",
    );
    await expect(
      canvasElement.querySelector("[data-brain-read]"),
      "GMAIL_SLICE_CHANGED_LINE_KEPT",
    ).toHaveTextContent(SLICE_READ_LINE);
    await expect(canvas.queryByRole("button", { name: /Try again|Show the rest/ })).toBeNull();
  },
});
export const SliceChangedNarrow = SliceChanged.extend({ ...narrow });

/**
 * The longest unbroken strings the payload carries: a 2,250-character label
 * name, a From address filling the 2,000-character header and a
 * 255-character file name. Each wraps inside the card, at both widths.
 */
export const LongestUnbroken = meta.story({
  args: { view: "content", message: unbrokenMessage },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(
      canvasElement.querySelector(`[data-gmail-label='${L.longest.id}']`)!.textContent,
      "the whole label name is drawn",
    ).toBe(L.longest.name);
    const fields = [...canvasElement.querySelectorAll("[data-untrusted-field]")].map(
      (f) => f.textContent,
    );
    await expect(fields, "the whole address and the whole file name are drawn").toEqual(
      expect.arrayContaining([UNBROKEN_ADDRESS, UNBROKEN_FILENAME]),
    );
  },
});
export const LongestUnbrokenNarrow = LongestUnbroken.extend({ ...narrow });

/** Every on-demand state at 320px, for one capture. */
export const EveryDetailState = meta.story({
  ...narrow,
  play: async ({ canvasElement, parameters }) => {
    // Only the idle body's "Show what Brain read": these sections get no handlers, so their buttons are not controls.
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 1 });
    await expect(
      cards(canvasElement).map((c) =>
        c.querySelector("[data-gmail-detail]")?.getAttribute("data-gmail-detail"),
      ),
    ).toEqual([
      "idle",
      "loading",
      "loaded",
      "error",
      "rate-limited",
      "unavailable",
      "gone",
      "needs-grant",
    ]);
  },
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 18, width: "100%" }}>
      {(
        [
          "idle",
          "loading",
          "loaded",
          "error",
          "rate-limited",
          "unavailable",
          "gone",
          "needs-grant",
        ] as const
      ).map((state) => (
        <GmailMessage
          key={state}
          view="content"
          message={{
            ...herdsMessage,
            untrusted: {
              ...herdsMessage.untrusted,
              body: herdsMessage.untrusted.body!.slice(0, 600),
              bodyLength: 49_152 - 32_768 + 600,
            },
            detail: {
              state,
              rest: state === "loaded" ? herdsRest.slice(0, 600) : null,
              errorStatus: 502,
              resetAt: "07:10",
              resetIn: "30 min",
            },
          }}
        />
      ))}
    </div>
  ),
});

/** The structured view of one message: its date, labels, size and attachment count, under the one-message G1 line. */
export const Structured = meta.story({
  args: { view: "structured", message: structuredMessages[4]! },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByText(STRUCTURED_LINE_ONE)).toBeVisible();
    await expect(canvasElement.querySelector("[data-gmail-row]")!.textContent).toContain(
      "Sat 11 Jul 18:02",
    );
    await expect(canvasElement.querySelector("[data-gmail-flags]")!.textContent).toBe(
      "unread\u{a0}·\u{a0}starred\u{a0}·\u{a0}1 attachment\u{a0}·\u{a0}under 1 MB",
    );
    for (const word of ["Penelope", "loom", "@"])
      await expect(canvasElement.textContent ?? "").not.toContain(word);
  },
});
export const StructuredNarrow = Structured.extend({ ...narrow });

// ---------------------------------------------------------- drafts (#4653)

const draftOf = (message: GmailContentMessage) => ({
  view: "content" as const,
  draft: { draftId: DRAFT_ID },
  message,
});

/**
 * Every string under a content message's `untrusted`, as the card can show
 * it: each mailbox by name and address, each line of the body, each
 * attachment's file name and type. Walks the object's own keys, so a field
 * the payload gains is walked too.
 */
function untrustedNeedles(message: GmailContentMessage): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(message.untrusted)) {
    if (typeof value === "string") {
      if (["from", "to", "cc", "bcc"].includes(key)) {
        for (const mailbox of splitMailboxes(value)) {
          const reading = readMailbox(mailbox);
          for (const part of [reading.name, reading.address]) if (part) out.push(part);
        }
      } else {
        out.push(...value.split("\n").filter((line) => line.trim().length > 3));
      }
    } else if (Array.isArray(value)) {
      for (const item of value as readonly object[])
        for (const part of Object.values(item)) if (typeof part === "string") out.push(part);
    }
  }
  return out;
}

/** Play assertion 1 of the brief: no DRAFT label chip, one Draft chip, no Unread, the draft's view line, and every untrusted string guarded. */
async function isADraft(canvasElement: HTMLElement, message: GmailContentMessage) {
  await expect(
    canvasElement.querySelectorAll("[data-gmail-label='DRAFT']"),
    "GMAIL_DRAFT_STORY_NO_DRAFT_LABEL",
  ).toHaveLength(0);
  await expect(
    [...canvasElement.querySelectorAll(".bk-gm-label")].filter((n) => n.textContent === "Draft"),
    "GMAIL_DRAFT_STORY_ONE_DRAFT_CHIP",
  ).toHaveLength(1);
  await expect(canvasElement.textContent ?? "", "GMAIL_DRAFT_STORY_NO_UNREAD").not.toMatch(
    /Unread/,
  );
  await expect(canvasElement.querySelector("[data-gmail-view-line]")).toHaveTextContent(
    CONTENT_LINE_DRAFT,
  );
  const { unguarded } = containment(canvasElement, untrustedNeedles(message));
  await expect(unguarded, "GMAIL_DRAFT_STORY_UNTRUSTED_GUARDED").toEqual([]);
}

/** A draft: the Draft chip, the recipients and when it was saved; no sender, nothing unread. */
export const DraftContent = meta.story({
  args: draftOf(loomDraft),
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await isADraft(canvasElement, loomDraft);
    await expect(canvas.getByRole("article", { name: "Gmail draft to Telemachus" })).toBeVisible();
    await expect(canvasElement.querySelector("[data-gmail-draft-recipients]")).toHaveTextContent(
      "To Telemachus · cc Eumaeus",
    );
    await expect(canvasElement.querySelector("[data-gmail-saved]")).toHaveTextContent(
      "saved Sat 11 Jul 18:02",
    );
    const { guarded } = containment(canvasElement, [
      "Re: The loom, and what to tell the suitors",
      "Telemachus",
      "Eumaeus",
      "loom-notes.txt",
    ]);
    await expect(guarded, "GMAIL_DRAFT_STORY_FIELDS_SHOWN").toHaveLength(4);
    await expect(canvasElement.textContent ?? "").not.toContain("odysseus@example.com");
  },
});
export const DraftContentNarrow = DraftContent.extend({ ...narrow });

/** A draft addressed to nobody yet. */
export const DraftNoRecipients = meta.story({
  args: draftOf(unaddressedDraft),
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await isADraft(canvasElement, unaddressedDraft);
    await expect(canvas.getByRole("article", { name: "Gmail draft" })).toBeVisible();
    await expect(canvas.getByText("— no recipients yet")).toBeVisible();
  },
});
export const DraftNoRecipientsNarrow = DraftNoRecipients.extend({ ...narrow });

/** A draft whose body the payload cut: the read line, and the rest on demand, as a message's. */
export const DraftCutIdle = meta.story({
  args: draftOf({ ...cutDraft, detail: { state: "idle", onLoad: fn() } }),
  ...desktop,
  play: async ({ args, canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 2 });
    await isADraft(canvasElement, cutDraft);
    await expect(canvas.getByText(READ_LINE)).toBeVisible();
    const load = canvas.getByRole("button", { name: "Show the rest · 16,384 characters" });
    load.focus();
    await userEvent.keyboard("{Enter}");
    await expect((args.message as GmailContentMessage).detail!.onLoad).toHaveBeenCalled();
  },
});
export const DraftCutIdleNarrow = DraftCutIdle.extend({ ...narrow });

/** A draft reply: the message it answers folds behind Show quoted text. */
export const DraftQuoted = meta.story({
  args: draftOf(quotedDraft),
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await isADraft(canvasElement, quotedDraft);
    await expect(canvas.getByRole("button", { name: "Show quoted text" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  },
});
export const DraftQuotedNarrow = DraftQuoted.extend({ ...narrow });

/** A long subject and recipients: each wraps inside the card. */
export const DraftLong = meta.story({
  args: draftOf(longDraft),
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await isADraft(canvasElement, longDraft);
    await expect(canvasElement.querySelector("[data-gmail-draft-recipients]")).toHaveTextContent(
      "To Telemachus, Eumaeus, Eurycleia, Laertes, son of Arcesius, keeper of the orchard above the town · cc Penelope, Mentor, son of Alcimus, keeper of the house while its master is away",
    );
  },
});
export const DraftLongNarrow = DraftLong.extend({ ...narrow });

/** The structured view of a draft: "1 draft", the draft's own view line, the Draft chip; nothing unread, nothing a stranger wrote. */
export const DraftStructured = meta.story({
  args: { view: "structured", draft: { draftId: DRAFT_ID }, message: structuredDraft },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await expect(canvas.getByRole("region", { name: "Gmail draft" })).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "1 draft" })).toBeVisible();
    await expect(canvas.getByText(STRUCTURED_LINE_DRAFT)).toBeVisible();
    await expect(
      [...canvasElement.querySelectorAll(".bk-gm-label")].map((n) => n.textContent),
      "GMAIL_DRAFT_STORY_STRUCTURED_CHIPS",
    ).toEqual(["Draft", "Ithaca/House"]);
    await expect(canvasElement.querySelector("[data-unread]")).toBeNull();
    for (const word of ["Telemachus", "loom", "@", "Unread"])
      await expect(canvasElement.textContent ?? "").not.toContain(word);
  },
});
export const DraftStructuredNarrow = DraftStructured.extend({ ...narrow });

/** Play assertion 2 of the brief: the words, the draft id, and no buttons. */
async function hasNoMessage(canvasElement: HTMLElement) {
  await expect(
    canvasElement.querySelector("[data-gmail-draft-empty]"),
    "GMAIL_DRAFT_STORY_NULL_COPY",
  ).toHaveTextContent(DRAFT_WITHOUT_MESSAGE);
  await expect(
    canvasElement.querySelector("[data-gmail-draft-id]"),
    "GMAIL_DRAFT_STORY_NULL_ID",
  ).toHaveTextContent(DRAFT_ID);
  await expect(
    canvasElement.querySelectorAll("button, [role='button'], a[href]"),
    "GMAIL_DRAFT_STORY_NULL_NO_BUTTONS",
  ).toHaveLength(0);
  await expect(canvasElement.querySelector("[data-gmail-view-line]")).toBeNull();
}

/** A draft Gmail returned without its message, in the content view. */
export const DraftWithoutMessage = meta.story({
  args: { view: "content", draft: { draftId: DRAFT_ID }, message: null },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await hasNoMessage(canvasElement);
    await expect(canvas.getByRole("region", { name: "Gmail draft, no message" })).toBeVisible();
    await expect(canvas.getByText(DRAFT_WITHOUT_MESSAGE)).toBeVisible();
  },
});
export const DraftWithoutMessageNarrow = DraftWithoutMessage.extend({ ...narrow });

/** The same, in the structured view: drawn the same. */
export const DraftWithoutMessageStructured = meta.story({
  args: { view: "structured", draft: { draftId: DRAFT_ID }, message: null },
  ...desktop,
  play: async ({ canvas, canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await hasNoMessage(canvasElement);
    await expect(canvas.getByRole("region", { name: "Gmail draft, no message" })).toBeVisible();
  },
});
export const DraftWithoutMessageStructuredNarrow = DraftWithoutMessageStructured.extend({
  ...narrow,
});

// ------------------------------------- the rest, by what was answered (#4653)

/** What Brain read of the short cut body the outcome stories draw. */
const SHORT_READ_LINE = "Brain read the first 600 of 16,984 characters.";

/** The herds, cut to the first 600 characters: a state past idle shows all Brain read, unclamped, and this keeps it one screen. */
const shortCut = (
  state: GmailDetailState,
  extra: Partial<GmailBodyDetail> = {},
): GmailContentMessage => ({
  ...herdsMessage,
  untrusted: {
    ...herdsMessage.untrusted,
    body: herdsMessage.untrusted.body!.slice(0, 600),
    bodyLength: 49_152 - 32_768 + 600,
  },
  detail: { state, onLoad: fn(), onRetry: fn(), ...extra },
});

/** The section's own words, apart from its live region and its buttons. */
const noticeOf = (canvasElement: HTMLElement) =>
  [...canvasElement.querySelector("[data-gmail-detail]")!.children]
    .filter((c) => c.getAttribute("role") !== "status" && !c.hasAttribute("data-bk-button"))
    .map((c) => c.textContent)
    .join("");

/** One outcome: its notice, announced once, the read line unchanged, and Try again only where the table offers it. */
async function outcome(canvasElement: HTMLElement, notice: string, retry: boolean) {
  await expect(noticeOf(canvasElement), "GMAIL_DETAIL_STORY_NOTICE").toBe(notice);
  await expect(
    canvasElement.querySelector("[data-gmail-detail] [role='status']"),
    "GMAIL_DETAIL_STORY_ANNOUNCED",
  ).toHaveTextContent(notice);
  await expect(
    canvasElement.querySelector("[data-brain-read]"),
    "GMAIL_DETAIL_STORY_BRAIN_READ",
  ).toHaveTextContent(SHORT_READ_LINE);
  await expect(canvasElement.textContent ?? "", "GMAIL_DETAIL_STORY_NO_HOST_REASON").not.toContain(
    "Host reason",
  );
  await expect(
    [...canvasElement.querySelectorAll("[data-gmail-detail] [data-bk-button]")].map(
      (b) => b.textContent,
    ),
    "GMAIL_DETAIL_STORY_TRY_AGAIN",
  ).toEqual(retry ? ["Try again"] : []);
}

const CHANGED =
  "The rest can't be shown: this message in Gmail no longer starts with what Brain read. What Brain read is still shown above.";

/** Changed: the message in Gmail no longer starts with what Brain read. Nothing to press. */
export const TruncatedChanged = meta.story({
  args: { view: "content", message: shortCut("changed") },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await outcome(canvasElement, CHANGED, false);
    await expect(noticeOf(canvasElement), "GMAIL_DETAIL_STORY_CHANGED").toContain(
      "no longer starts with what Brain read",
    );
    await expect(noticeOf(canvasElement)).not.toContain("isn't available");
  },
});
export const TruncatedChangedNarrow = TruncatedChanged.extend({ ...narrow });

const failed = (failure: GmailDetailFailure) => shortCut("error", { failure });

/** Error, Gmail's own answer: its status, and Try again. */
export const TruncatedErrorGmail = meta.story({
  args: { view: "content", message: failed({ by: "gmail", status: 503 }) },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await outcome(
      canvasElement,
      "Couldn't load the rest of this message. Gmail answered 503.",
      true,
    );
  },
});
export const TruncatedErrorGmailNarrow = TruncatedErrorGmail.extend({ ...narrow });

/** Error, Gmail refused access: no Try again, which would get the same answer (Q4). */
export const TruncatedErrorGmailForbidden = meta.story({
  args: { view: "content", message: failed({ by: "gmail", status: "forbidden" }) },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await outcome(
      canvasElement,
      "Couldn't load the rest of this message. Gmail refused access to it.",
      false,
    );
  },
});
export const TruncatedErrorGmailForbiddenNarrow = TruncatedErrorGmailForbidden.extend({
  ...narrow,
});

/**
 * Error, Brain's server answered 502: never "Gmail answered". Try again asks
 * the host again, and has a visible focus ring from the keyboard.
 */
export const TruncatedErrorHost = meta.story({
  args: {
    view: "content",
    message: failed({ by: "host", status: 502, reason: "host_http_502" }),
  },
  ...desktop,
  play: async ({ args, canvas, canvasElement, userEvent, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await outcome(
      canvasElement,
      "Couldn't load the rest of this message. Brain's server answered 502.",
      true,
    );
    await expect(canvasElement.textContent ?? "", "GMAIL_DETAIL_STORY_NOT_GMAIL").not.toContain(
      "Gmail answered",
    );
    await expect(canvasElement.textContent ?? "").not.toContain("host_http_502");
    const retry = canvas.getByRole("button", { name: "Try again" });
    // From the keyboard, so the ring is the one a reader sees.
    await userEvent.tab();
    await expect(document.activeElement, "Try again is the first tab stop").toBe(retry);
    await expect(ring(retry), "GMAIL_DETAIL_STORY_TRY_AGAIN_RING").toEqual(CONTROL_RING);
    await userEvent.keyboard("{Enter}");
    await expect(
      (args.message as GmailContentMessage).detail!.onRetry,
      "GMAIL_DETAIL_STORY_HOST_RETRY",
    ).toHaveBeenCalled();
  },
});
export const TruncatedErrorHostNarrow = TruncatedErrorHost.extend({ ...narrow });

/** Error, Brain's server refused the request: no Try again (Q4). */
export const TruncatedErrorHostInvalid = meta.story({
  args: { view: "content", message: failed({ by: "host", status: "invalid_input" }) },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await outcome(
      canvasElement,
      "Couldn't load the rest of this message. Brain's server refused the request.",
      false,
    );
  },
});
export const TruncatedErrorHostInvalidNarrow = TruncatedErrorHostInvalid.extend({ ...narrow });

/** Error, Brain's server didn't allow it for this login: no Try again (Q4). */
export const TruncatedErrorHostForbidden = meta.story({
  args: { view: "content", message: failed({ by: "host", status: "forbidden" }) },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await outcome(
      canvasElement,
      "Couldn't load the rest of this message. Brain's server didn't allow it for this login.",
      false,
    );
  },
});
export const TruncatedErrorHostForbiddenNarrow = TruncatedErrorHostForbidden.extend({
  ...narrow,
});

/** Error, no answer at all: from Brain's server, never "Gmail didn't answer". */
export const TruncatedErrorNoAnswer = meta.story({
  args: { view: "content", message: failed({ by: "none", reason: "host_no_answer" }) },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters));
    await outcome(
      canvasElement,
      "Couldn't load the rest of this message. No answer from Brain's server.",
      true,
    );
    await expect(
      canvasElement.textContent ?? "",
      "GMAIL_DETAIL_STORY_NOT_GMAIL_SILENT",
    ).not.toContain("Gmail didn't answer");
  },
});
export const TruncatedErrorNoAnswerNarrow = TruncatedErrorNoAnswer.extend({ ...narrow });

/** Unavailable, no Google account is connected now: never "Gmail isn't available". */
export const TruncatedNotConnected = meta.story({
  args: {
    view: "content",
    message: shortCut("unavailable", { failure: { by: "host", reason: "not_connected" } }),
  },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await outcome(
      canvasElement,
      "The rest can't load: no Google account is connected to this brain now. What Brain read is still shown above.",
      false,
    );
    await expect(noticeOf(canvasElement), "GMAIL_DETAIL_STORY_NOT_CONNECTED").toContain(
      "no Google account is connected",
    );
    await expect(noticeOf(canvasElement)).not.toContain("isn't available");
  },
});
export const TruncatedNotConnectedNarrow = TruncatedNotConnected.extend({ ...narrow });

/** Unavailable, Google access was revoked (or restricted). */
export const TruncatedRevoked = meta.story({
  args: {
    view: "content",
    message: shortCut("unavailable", { failure: { by: "host", reason: "revoked" } }),
  },
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
    await outcome(
      canvasElement,
      "The rest can't load: Google access for this brain was revoked. What Brain read is still shown above.",
      false,
    );
  },
});
export const TruncatedRevokedNarrow = TruncatedRevoked.extend({ ...narrow });

/**
 * Idle to changed, as the host drives it, from the keyboard: Show the rest
 * goes as soon as it is pressed, the host answers that the body changed, and
 * focus is on the message body. The read line is what it was when idle.
 */
export const TruncatedChangesOnDemand = meta.story({
  ...desktop,
  render: function LoadChanged() {
    const [state, setState] = useState<GmailDetailState>("idle");
    return (
      <GmailMessage
        view="content"
        message={{
          ...shortCut(state),
          detail: {
            state,
            onLoad: () => {
              setState("loading");
              setTimeout(() => setState("changed"), 50);
            },
          },
        }}
      />
    );
  },
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    const idleLine = canvasElement.querySelector("[data-brain-read]")!.textContent;
    const load = canvas.getByRole("button", { name: "Show the rest · 16,384 characters" });
    // From the keyboard: Show the rest has a visible ring before it goes. "Show what Brain read" may come first.
    for (let i = 0; i < 3 && document.activeElement !== load; i++) await userEvent.tab();
    await expect(document.activeElement, "Show the rest takes focus from the keyboard").toBe(load);
    await expect(ring(load), "GMAIL_DETAIL_STORY_SHOW_REST_RING").toEqual(CONTROL_RING);
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(canvasElement.querySelector("[data-gmail-detail='changed']")).not.toBeNull(),
    );
    await expect(document.activeElement, "GMAIL_DETAIL_STORY_CHANGED_FOCUS_BODY").toBe(
      bodyRegion(canvasElement),
    );
    await expect(
      canvasElement.querySelector("[data-brain-read]")!.textContent,
      "GMAIL_DETAIL_STORY_READ_LINE_UNCHANGED",
    ).toBe(idleLine);
    await expect(canvas.getByRole("status")).toHaveTextContent(CHANGED);
    await expect(canvas.queryByRole("button", { name: "Try again" })).toBeNull();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const TruncatedChangesOnDemandNarrow = TruncatedChangesOnDemand.extend({ ...narrow });

/**
 * Idle, then Brain's server answered 502, then Try again loads the rest, as
 * the host drives it from the keyboard. Each control goes as soon as it is
 * pressed, and focus stays on the message body.
 */
export const TruncatedHostErrorThenLoads = meta.story({
  ...desktop,
  render: function ErrorThenLoad() {
    const [state, setState] = useState<GmailDetailState>("idle");
    const go = (next: GmailDetailState) => () => {
      setState("loading");
      setTimeout(() => setState(next), 50);
    };
    return (
      <GmailMessage
        view="content"
        message={{
          ...shortCut(state),
          detail: {
            state,
            rest: state === "loaded" ? herdsRest.slice(0, 600) : null,
            failure: { by: "host", status: 502 },
            onLoad: go("error"),
            onRetry: go("loaded"),
          },
        }}
      />
    );
  },
  play: async ({ canvas, canvasElement, userEvent, parameters }) => {
    const load = canvas.getByRole("button", { name: "Show the rest · 16,384 characters" });
    load.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(canvasElement.querySelector("[data-gmail-detail='error']")).not.toBeNull(),
    );
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Couldn't load the rest of this message. Brain's server answered 502.",
    );
    await expect(document.activeElement, "focus on the body after Show the rest").toBe(
      bodyRegion(canvasElement),
    );
    const retry = canvas.getByRole("button", { name: "Try again" });
    retry.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        canvasElement.querySelector("[data-gmail-detail='loaded']"),
        "GMAIL_DETAIL_STORY_HOST_ERROR_THEN_LOADS",
      ).not.toBeNull(),
    );
    await expect(canvas.getByText("Loaded for you · Brain hasn't read this")).toBeVisible();
    await expect(document.activeElement, "focus on the body after Try again").toBe(
      bodyRegion(canvasElement),
    );
    await expect(canvas.getByText(SHORT_READ_LINE)).toBeVisible();
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 0 });
  },
});
export const TruncatedHostErrorThenLoadsNarrow = TruncatedHostErrorThenLoads.extend({ ...narrow });

/** Each outcome this issue adds: a state, and who answered. */
const OUTCOMES: [GmailDetailState, GmailDetailFailure | null][] = [
  ["changed", null],
  ["error", { by: "gmail", status: 503 }],
  ["error", { by: "gmail", status: "forbidden" }],
  ["error", { by: "host", status: 502 }],
  ["error", { by: "host", status: "invalid_input" }],
  ["error", { by: "host", status: "forbidden" }],
  ["error", { by: "none" }],
  ["unavailable", { by: "host", reason: "not_connected" }],
  ["unavailable", { by: "host", reason: "revoked" }],
];

/** Every outcome this issue adds, for one capture at each width. */
export const EveryDetailOutcome = meta.story({
  ...desktop,
  play: async ({ canvasElement, parameters }) => {
    // Try again on each failure a retry can change: Gmail's 503, the server's 502 and no answer.
    await holdsTogether(canvasElement, widthOf(parameters), { controls: 3 });
    await expect(
      cards(canvasElement).map((c) =>
        c.querySelector("[data-gmail-detail]")?.getAttribute("data-gmail-detail"),
      ),
    ).toEqual(OUTCOMES.map(([state]) => state));
  },
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 18, width: "100%" }}>
      {OUTCOMES.map(([state, failure], i) => (
        <GmailMessage
          key={i}
          view="content"
          message={{
            ...shortCut(state),
            detail: { state, ...(failure ? { failure } : {}), onRetry: fn() },
          }}
        />
      ))}
    </div>
  ),
});
export const EveryDetailOutcomeNarrow = EveryDetailOutcome.extend({ ...narrow });
