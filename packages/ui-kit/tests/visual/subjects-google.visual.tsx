/**
 * VISUAL REGRESSION — Google read approvals, answered read lines, read grants,
 * and Google settings. Split from `subjects.visual.tsx` to balance browser
 * shards while sharing `__screenshots__/subjects.visual.tsx/` baselines.
 */
/// <reference types="@vitest/browser/matchers" />

import * as inlineToast from "../../stories/conversation/InlineToast.stories.js";
import * as gReadApproval from "../../stories/google/GoogleReadApprovalCard.stories.js";
import * as gReadAnswered from "../../stories/google/GoogleReadAnsweredLine.stories.js";
import * as gReadGrants from "../../stories/google/GoogleReadGrantList.stories.js";
import * as gUnreadable from "../../stories/google/GoogleUnreadableApprovalCard.stories.js";
import * as gSettings from "../../stories/google/GoogleSettingsSection.stories.js";
import * as gPolicy from "../../stories/google/GooglePolicyControls.stories.js";
import * as gTrainingList from "../../stories/google/GoogleTrainingConfirmations.stories.js";
import * as gDisconnect from "../../stories/google/GoogleDisconnectFlow.stories.js";
import {
  installSubjectsViewport,
  registerTallSubjects,
  type SubjectMatrixRow,
} from "./subjects-harness.js";

installSubjectsViewport();

// Google's read approval (#5208, #5268, #5471, #5560, #5599, #5604).
const GOOGLE_READ: SubjectMatrixRow[] = [
  [gReadApproval.ThreadRead, "google-read-thread", 760, 640],
  [gReadApproval.ThreadReadNarrow, "google-read-thread-phone", 320, 760],
  [gReadApproval.Search, "google-read-search", 760, 600],
  [gReadApproval.LongQueryNarrow, "google-read-long-query-phone", 320, 860],
  [gReadApproval.TaintedNarrow, "google-read-tainted-phone", 320, 820],
  [gReadApproval.UnknownChoiceLabelledNarrow, "google-read-unknown-choice-phone", 320, 760],
  [gReadApproval.MessageHostile, "google-read-hostile-message", 760, 640],
  [gReadApproval.GoogleRequestOpenNarrow, "google-read-request-open-phone", 320, 1200],
  [gReadApproval.AnsweredOnce, "google-read-answered", 760, 120],
  [gReadApproval.AnsweredOpenNarrow, "google-read-answered-open-phone", 320, 1200],
  [gReadApproval.AnsweredWithheld, "google-read-answered-withheld-card", 760, 120],
  [gReadApproval.AnsweredWithheldNarrow, "google-read-answered-withheld-card-phone", 320, 120],
  [gReadApproval.AnsweredWithheldOpen, "google-read-answered-withheld-card-open", 760, 760],
  [
    gReadApproval.AnsweredWithheldOpenNarrow,
    "google-read-answered-withheld-card-open-phone",
    320,
    1240,
  ],
  [gReadApproval.AnsweredUnknownLabelNarrow, "google-read-answered-unknown-label-phone", 320, 160],
  [gReadApproval.AnsweredLongLabel, "google-read-answered-long-label", 760, 200],
  [gReadApproval.AnsweredLongLabelNarrow, "google-read-answered-long-label-phone", 320, 360],
  [inlineToast.GoogleAnswerWithheld, "google-read-withheld-toast", 760, 100],
  [inlineToast.GoogleAnswerWithheldNarrow, "google-read-withheld-toast-phone", 320, 120],
  [gReadApproval.ItemThread, "google-read-item-thread", 760, 700],
  [gReadApproval.ItemThreadNarrow, "google-read-item-thread-phone", 320, 880],
  [gReadApproval.ItemMessage, "google-read-item-message", 760, 700],
  [gReadApproval.ItemUnknownNarrow, "google-read-item-unknown-phone", 320, 820],
  [gReadApproval.ItemLongSubjectNarrow, "google-read-item-long-subject-phone", 320, 1040],
  [gReadApproval.ItemHostile, "google-read-item-hostile", 760, 720],
  [gReadApproval.ItemHostileNarrow, "google-read-item-hostile-phone", 320, 960],
  [gReadApproval.ItemMissingNarrow, "google-read-item-missing-phone", 320, 880],
  [gReadApproval.SearchIgnoresItemNarrow, "google-read-item-search-phone", 320, 760],
  [gReadApproval.ItemMessageNarrow, "google-read-item-message-phone", 320, 880],
  [gReadApproval.ItemUnknown, "google-read-item-unknown", 760, 680],
  [gReadApproval.ItemLongSubject, "google-read-item-long-subject", 760, 760],
  [gReadApproval.ItemMissing, "google-read-item-missing", 760, 700],
  [gReadApproval.SearchIgnoresItem, "google-read-item-search", 760, 600],
  [gReadApproval.ItemUnavailable, "google-read-item-unavailable", 760, 680],
  [gReadApproval.ItemUnavailableNarrow, "google-read-item-unavailable-phone", 320, 820],
  [gUnreadable.Pending, "google-unreadable", 760, 360],
  [gUnreadable.PendingNarrow, "google-unreadable-phone", 320, 480],
  [gUnreadable.DenyKeyPrinted, "google-unreadable-key", 760, 360],
  [gUnreadable.RestoredNarrow, "google-unreadable-restored-phone", 320, 480],
  [gUnreadable.Unsent, "google-unreadable-unsent", 760, 440],
  [gUnreadable.UnsentNarrow, "google-unreadable-unsent-phone", 320, 640],
  [gUnreadable.TallRawInput, "google-unreadable-tall", 760, 520],
  [gUnreadable.TallRawInputNarrow, "google-unreadable-tall-phone", 320, 600],
  [gUnreadable.SelfNamedRead, "google-unreadable-read", 760, 480],
  [gUnreadable.SelfNamedReadNarrow, "google-unreadable-read-phone", 320, 640],
];

// Google's reads answered without a card and the chat's read grants (#5215, #5576, #5584, #6038).
const GOOGLE_READ_ANSWERED: SubjectMatrixRow[] = [
  [gReadAnswered.SingleAnswered, "google-read-answered-line", 760, 120],
  [gReadAnswered.SingleAnsweredNarrow, "google-read-answered-line-phone", 320, 120],
  [gReadAnswered.SingleAnsweredOpen, "google-read-answered-line-open", 760, 380],
  [gReadAnswered.SingleAnsweredOpenNarrow, "google-read-answered-line-open-phone", 320, 440],
  [gReadAnswered.SearchGrouped, "google-read-answered-search-grouped", 760, 840],
  [gReadAnswered.SearchGroupedNarrow, "google-read-answered-search-grouped-phone", 320, 980],
  [gReadAnswered.ThreadPage, "google-read-answered-thread-page", 760, 840],
  [gReadAnswered.ThreadPageNarrow, "google-read-answered-thread-page-phone", 320, 980],
  [gReadAnswered.ChangeReads, "google-read-answered-change-reads", 760, 640],
  [gReadAnswered.ChangeReadsNarrow, "google-read-answered-change-reads-phone", 320, 760],
  [gReadAnswered.LongDialog, "google-read-answered-long", 760, 520],
  [gReadAnswered.LongDialogNarrow, "google-read-answered-long-phone", 320, 660],
  [gReadAnswered.HostileDialog, "google-read-answered-hostile", 760, 420],
  [gReadAnswered.HostileDialogNarrow, "google-read-answered-hostile-phone", 320, 500],
  [gReadAnswered.EndedGrant, "google-read-answered-ended", 760, 120],
  [gReadAnswered.EndedGrantNarrow, "google-read-answered-ended-phone", 320, 120],
  [gReadAnswered.Withheld, "google-read-answered-withheld", 760, 120],
  [gReadAnswered.WithheldNarrow, "google-read-answered-withheld-phone", 320, 120],
  [gReadAnswered.WithheldOpen, "google-read-answered-withheld-open", 760, 440],
  [gReadAnswered.WithheldOpenNarrow, "google-read-answered-withheld-open-phone", 320, 520],
  [gReadAnswered.ChangeReadsPartlyWithheld, "google-read-answered-change-reads-withheld", 760, 700],
  [
    gReadAnswered.ChangeReadsPartlyWithheldNarrow,
    "google-read-answered-change-reads-withheld-phone",
    320,
    840,
  ],
  [gReadAnswered.GrantReadsPartlyWithheld, "google-read-answered-grant-withheld", 760, 120],
  [
    gReadAnswered.GrantReadsPartlyWithheldNarrow,
    "google-read-answered-grant-withheld-phone",
    320,
    120,
  ],
  [gReadGrants.Live, "google-read-grants", 760, 320],
  [gReadGrants.LiveNarrow, "google-read-grants-phone", 320, 360],
  [gReadGrants.NearLimit, "google-read-grants-near-limit", 760, 240],
  [gReadGrants.NearLimitNarrow, "google-read-grants-near-limit-phone", 320, 240],
  [gReadGrants.Ended, "google-read-grants-ended", 760, 320],
  [gReadGrants.EndedNarrow, "google-read-grants-ended-phone", 320, 340],
  [gReadGrants.Unverified, "google-read-grants-unverified", 760, 360],
  [gReadGrants.UnverifiedNarrow, "google-read-grants-unverified-phone", 320, 400],
  [gReadGrants.Empty, "google-read-grants-empty", 760, 200],
  [gReadGrants.EmptyNarrow, "google-read-grants-empty-phone", 320, 200],
  [gReadGrants.Ending, "google-read-grants-ending", 760, 320],
  [gReadGrants.EndingNarrow, "google-read-grants-ending-phone", 320, 360],
];

// Settings › Google (#4218, #5599, #5604, #6014).
const GOOGLE_SETTINGS: SubjectMatrixRow[] = [
  [gSettings.Assembled, "google-settings", 760, 2200],
  [gSettings.AssembledNarrow, "google-settings-phone", 320, 3600],
  [gSettings.RestrictedNarrow, "google-settings-restricted-phone", 320, 1100],
  [gSettings.ReadOnlyGrant, "google-settings-read-only", 760, 760],
  [gPolicy.OperationsNarrow, "google-policy-operations-phone", 320, 2600],
  [gPolicy.RefusedInPlaceNarrow, "google-policy-refused-phone", 320, 1500],
  [gPolicy.Pending, "google-policy-pending", 760, 1200],
  [gTrainingList.ConfirmedNarrow, "google-training-phone", 320, 760],
  [gTrainingList.VoiceQuestionNarrow, "google-training-voice-question-phone", 320, 1100],
  [gDisconnect.Review, "google-disconnect-review", 760, 900],
  [gDisconnect.ReviewNarrow, "google-disconnect-review-phone", 320, 1200],
  [gDisconnect.ConfirmKeepingOneNarrow, "google-disconnect-confirm-phone", 320, 640],
  [gDisconnect.RevocationFailed, "google-disconnect-revocation-failed", 760, 560],
  [gDisconnect.PartialNarrow, "google-disconnect-partial-phone", 320, 900],
  [gTrainingList.OtherAccountNarrow, "google-training-other-account-phone", 320, 600],
  [gDisconnect.PurgeUnreadableNarrow, "google-disconnect-purge-unreadable-phone", 320, 700],
  [gDisconnect.UnfinishedNarrow, "google-disconnect-unfinished-phone", 320, 700],
  [gDisconnect.RecordFailedNarrow, "google-disconnect-record-failed-phone", 320, 900],
  [gSettings.EndpointMissingToolsNarrow, "google-settings-endpoint-missing-tools-phone", 320, 1100],
  [gSettings.EndpointChangedTools, "google-settings-endpoint-changed-tools", 760, 1000],
  [gSettings.EndpointChangedToolsNarrow, "google-settings-endpoint-changed-tools-phone", 320, 1140],
  [gSettings.DisconnectUnfinishedNarrow, "google-settings-disconnect-unfinished-phone", 320, 900],
  [
    gSettings.RestrictedTakesConsentBackNarrow,
    "google-settings-restricted-consent-phone",
    320,
    1700,
  ],
  [gDisconnect.UnrecordedWritesNarrow, "google-disconnect-unrecorded-writes-phone", 320, 700],
  [gSettings.NotSetUp, "google-settings-not-set-up", 760, 640],
  [gSettings.NotSetUpNarrow, "google-settings-not-set-up-phone", 320, 900],
  [gSettings.OffInPolicy, "google-settings-off", 760, 1500],
  [gSettings.OffInPolicyNarrow, "google-settings-off-phone", 320, 2400],
  [gSettings.JustEnabled, "google-settings-just-enabled", 760, 1700],
  [gSettings.JustEnabledNarrow, "google-settings-just-enabled-phone", 320, 2800],
];

registerTallSubjects([...GOOGLE_READ, ...GOOGLE_READ_ANSWERED, ...GOOGLE_SETTINGS]);
