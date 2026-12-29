/**
 * First-party implementation sharing for brain-kit packages. Not a supported
 * API: no compatibility guarantee, and consumers must use the same lockstep
 * version. See docs/decisions/public-export-boundary.md.
 */
export { mapViewBounds } from "./blocks/MapView.js";
export {
  watchCloseRequests,
  type CloseRequestOptions,
  type CloseRequestWatch,
} from "./internal/close-request.js";
export { LIGHT_TOKENS, PRINT_TOKENS, TOKENS, printThemeCss, type TokenName } from "./tokens.js";
export { canvas } from "./var-tokens.js";
export {
  TranscriptQualifiers,
  TranscriptSymbols,
  type TranscriptQualifiersProps,
} from "./conversation/TranscriptQualifiers.js";
export { AskDraftOwner, useAskDraft } from "./internal/ask-draft.js";
export { TranscriptReadingScope } from "./conversation/TranscriptReadingScope.js";
export { guardApprovalActivation } from "./internal/approval-activation.js";
export { Field as GoogleField } from "./google/shared.js";
export {
  GoogleMessage,
  googleReadCardName,
  googleReadSettledName,
} from "./google/GoogleReadApprovalCard.js";
export {
  googleTrainingCardName,
  googleTrainingSettledName,
} from "./google/GoogleTrainingWarningCard.js";
export { googleNoteCardName, googleNoteSettledName } from "./google/GoogleNoteBodyCard.js";
export { networkAllowKeyChoice } from "./decisions/NetworkApprovalCard.js";
export { failureNotice, lostNote } from "./photos/photo-set.js";
