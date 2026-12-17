/**
 * VISUAL REGRESSION — Gmail, Google standing permissions, training warnings,
 * and note cards. Split from `subjects.visual.tsx` to balance browser shards
 * while sharing `__screenshots__/subjects.visual.tsx/` baselines.
 */
/// <reference types="@vitest/browser/matchers" />
import { expect } from "vitest";

import * as gmLabels from "../../stories/google/GmailLabels.stories.js";
import * as gmLabelList from "../../stories/google/GmailLabelList.stories.js";
import * as gmResults from "../../stories/google/GmailResultList.stories.js";
import * as gmThread from "../../stories/google/GmailThread.stories.js";
import * as gmMessage from "../../stories/google/GmailMessage.stories.js";
import * as googleApprovals from "../../stories/google/GoogleApprovalList.stories.js";
import * as googleAllowances from "../../stories/google/GoogleAllowanceList.stories.js";
import * as gTraining from "../../stories/google/GoogleTrainingWarningCard.stories.js";
import * as gNote from "../../stories/google/GoogleNoteBodyCard.stories.js";
import {
  installSubjectsViewport,
  registerTallSubjects,
  type SubjectMatrixRow,
} from "./subjects-harness.js";

installSubjectsViewport();

// The Gmail family (#4209, rulings G1–G5).
const GMAIL: SubjectMatrixRow[] = [
  [gmResults.Structured5, "gmail-results-structured", 760, 520],
  [gmResults.Structured5Narrow, "gmail-results-structured-phone", 320, 760],
  [gmResults.Content4, "gmail-results-content", 760, 640],
  [gmResults.ContentRowOpenNarrow, "gmail-results-content-open-phone", 320, 1200],
  [gmResults.HiddenCharsInSubjectNarrow, "gmail-hidden-chars-phone", 320, 360],
  [gmThread.FiveMessagesFoldedAtRest, "gmail-thread-folded", 760, 760],
  [gmThread.QuotedHistoryOpenNarrow, "gmail-thread-quoted-open-phone", 320, 1300],
  [gmMessage.RtlOverrideInBody, "gmail-message-hidden-chars", 760, 520],
  [gmMessage.EveryDetailState, "gmail-detail-states-phone", 320, 3000],
  [gmLabels.OverflowExpandedNarrow, "gmail-labels-phone", 320, 160],
  // #5542: the rest waits on this chat's session grant for reading emails, at both widths.
  [gmMessage.TruncatedNeedsGrant, "gmail-detail-needs-grant", 760, 640],
  [gmMessage.TruncatedNeedsGrantNarrow, "gmail-detail-needs-grant-phone", 320, 900],
  // #6040: a page that holds part of its thread, a message of it too large to
  // read as its own line, and a body slice that starts past the body's start.
  [gmThread.PartialPage, "gmail-thread-partial", 760, 560],
  [gmThread.PartialPageNarrow, "gmail-thread-partial-phone", 320, 760],
  [gmThread.RefusedMessage, "gmail-thread-refused", 760, 520],
  [gmThread.RefusedMessageNarrow, "gmail-thread-refused-phone", 320, 760],
  [gmMessage.SliceLater, "gmail-message-slice", 760, 520],
  [gmMessage.SliceLaterNarrow, "gmail-message-slice-phone", 320, 760],
  // #6057: a slice that starts past the body's start offers the rest after it.
  [gmMessage.SliceIdle, "gmail-message-slice-rest", 760, 640],
  [gmMessage.SliceIdleNarrow, "gmail-message-slice-rest-phone", 320, 900],
  [gmMessage.SliceChanged, "gmail-detail-slice-changed", 1280, 560],
  [gmMessage.SliceChangedNarrow, "gmail-detail-slice-changed-phone", 320, 800],
];

// Gmail drafts, an account's labels and classified outcomes (#4653, rulings Q1–Q5).
const GMAIL_DRAFTS_AND_LABELS: SubjectMatrixRow[] = [
  [gmMessage.DraftContent, "gmail-draft", 1280, 420],
  [gmMessage.DraftContentNarrow, "gmail-draft-phone", 320, 480],
  [gmMessage.DraftNoRecipients, "gmail-draft-no-recipients", 1280, 400],
  [gmMessage.DraftNoRecipientsNarrow, "gmail-draft-no-recipients-phone", 320, 460],
  [gmMessage.DraftCutIdle, "gmail-draft-cut", 1280, 560],
  [gmMessage.DraftCutIdleNarrow, "gmail-draft-cut-phone", 320, 640],
  [gmMessage.DraftQuoted, "gmail-draft-quoted", 1280, 420],
  [gmMessage.DraftQuotedNarrow, "gmail-draft-quoted-phone", 320, 500],
  [gmMessage.DraftLong, "gmail-draft-long", 1280, 460],
  [gmMessage.DraftLongNarrow, "gmail-draft-long-phone", 320, 760],
  [gmMessage.DraftStructured, "gmail-draft-structured", 1280, 240],
  [gmMessage.DraftStructuredNarrow, "gmail-draft-structured-phone", 320, 300],
  [gmMessage.DraftWithoutMessage, "gmail-draft-without-message", 1280, 200],
  [gmMessage.DraftWithoutMessageNarrow, "gmail-draft-without-message-phone", 320, 240],
  [gmMessage.DraftWithoutMessageStructured, "gmail-draft-without-message-structured", 1280, 200],
  [
    gmMessage.DraftWithoutMessageStructuredNarrow,
    "gmail-draft-without-message-structured-phone",
    320,
    240,
  ],
  [gmLabelList.Typical, "gmail-label-list", 1280, 1060],
  [gmLabelList.TypicalNarrow, "gmail-label-list-phone", 320, 1440],
  [gmLabelList.UnreadAndStarred, "gmail-label-list-unread-starred", 1280, 260],
  [gmLabelList.UnreadAndStarredNarrow, "gmail-label-list-unread-starred-phone", 320, 320],
  [gmLabelList.ManyLabels, "gmail-label-list-many", 1280, 1260],
  [gmLabelList.ManyLabelsNarrow, "gmail-label-list-many-phone", 320, 1700],
  [gmLabelList.ManyLabelsExpanded, "gmail-label-list-many-expanded", 1280, 2800],
  [gmLabelList.ManyLabelsExpandedNarrow, "gmail-label-list-many-expanded-phone", 320, 3800],
  [gmLabelList.LongNames, "gmail-label-list-long", 1280, 1100],
  [gmLabelList.LongNamesNarrow, "gmail-label-list-long-phone", 320, 1300],
  [gmLabelList.WithheldName, "gmail-label-list-withheld", 1280, 300],
  [gmLabelList.WithheldNameNarrow, "gmail-label-list-withheld-phone", 320, 360],
  [gmLabelList.CountsNotGiven, "gmail-label-list-counts-not-given", 1280, 360],
  [gmLabelList.CountsNotGivenNarrow, "gmail-label-list-counts-not-given-phone", 320, 460],
  [gmLabelList.Empty, "gmail-label-list-empty", 1280, 180],
  [gmLabelList.EmptyNarrow, "gmail-label-list-empty-phone", 320, 220],
  [gmMessage.TruncatedChanged, "gmail-detail-changed", 1280, 560],
  [gmMessage.TruncatedChangedNarrow, "gmail-detail-changed-phone", 320, 800],
  [gmMessage.EveryDetailOutcome, "gmail-detail-outcomes", 1280, 4300],
  [gmMessage.EveryDetailOutcomeNarrow, "gmail-detail-outcomes-phone", 320, 6400],
];

// Brain's training warning (#5127).
const GOOGLE_TRAINING: SubjectMatrixRow[] = [
  [gTraining.Subscription, "google-training-subscription", 760, 520],
  [gTraining.SubscriptionNarrow, "google-training-subscription-phone", 320, 700],
  [gTraining.UnknownGatewayNarrow, "google-training-gateway-phone", 320, 760],
  [gTraining.Confirmed, "google-training-confirmed", 760, 120],
  [gTraining.NotSentNarrow, "google-training-not-sent-phone", 320, 120],
  [gTraining.ConfirmedOpenNarrow, "google-training-confirmed-open-phone", 320, 760],
];

// Brain's note card (#5126, #5612).
const GOOGLE_NOTE: SubjectMatrixRow[] = [
  [gNote.Pending, "google-note-pending", 760, 820],
  [gNote.PendingNarrow, "google-note-pending-phone", 320, 1040],
  [gNote.FieldsNarrow, "google-note-fields-phone", 320, 1040],
  [gNote.DeepPathNarrow, "google-note-deep-path-phone", 320, 1100],
  [gNote.Unverified, "google-note-unverified", 760, 760],
  [gNote.UnverifiedNarrow, "google-note-unverified-phone", 320, 980],
  [gNote.UnverifiedFullNarrow, "google-note-unverified-full-phone", 320, 980],
  [gNote.SourceLineNarrow, "google-note-source-line-phone", 320, 1100],
  [gNote.Written, "google-note-written", 760, 120],
  [gNote.NotWrittenNarrow, "google-note-not-written-phone", 320, 120],
  [gNote.WrittenOpenNarrow, "google-note-written-open-phone", 320, 1100],
];

registerTallSubjects([...GMAIL, ...GMAIL_DRAFTS_AND_LABELS, ...GOOGLE_TRAINING, ...GOOGLE_NOTE]);

// The Gmail standing-permission lists (#4212).
const GOOGLE: SubjectMatrixRow[] = [
  [googleApprovals.TwoAccounts, "google-approvals", 760, 420],
  [googleApprovals.OneAccountNarrow, "google-approvals-phone", 320, 520],
  [googleAllowances.NearlyUsedNarrow, "google-allowances-phone", 320, 480],
  [googleAllowances.UsedUpNarrow, "google-allowances-used-phone", 320, 480],
  [googleApprovals.FailedNarrow, "google-approvals-failed-phone", 320, 420],
  [googleApprovals.PartialRevokeErrorNarrow, "google-approvals-partial-phone", 320, 640],
  [googleAllowances.FailedNarrow, "google-allowances-failed-phone", 320, 420],
  [googleAllowances.PartialOnlyNarrow, "google-allowances-partial-phone", 320, 400],
];

registerTallSubjects(GOOGLE, (width, name) => {
  const list = document.querySelector("[data-google-approvals], [data-google-allowances]")!;
  expect(list.getBoundingClientRect().width, `${name}: the list drew at its column`).toBe(
    width === 320 ? 320 : 680,
  );
});
