/**
 * Tool component contracts — the D3 seam.
 *
 * Importable from both halves of the app: the server builds tool definitions
 * and the system-prompt brief from these, the browser binds renderers and
 * parses payloads from the same objects. Nothing here imports React or a node
 * built-in.
 */

export type { ToolContract, ToolComponentContract, ToolInput, ToolPayload } from "./contract.js";
export {
  BRIDGE_MCP_PREFIX,
  defineToolContract,
  defineToolComponentContract,
  parseToolPayload,
  toolBriefLines,
  toolInputJsonSchema,
  visibleToolName,
} from "./contract.js";

export {
  ASK_USER_FORM_TOOL_NAME,
  ASK_USER_LIST_TOOL_NAME,
  ASK_USER_RANK_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  GET_CURRENT_LOCATION_TOOL_NAME,
  HOST_BRIDGE_TOOL_NAMES,
  QUERY_ACTIVITY_TOOL_NAME,
  REQUEST_IMAGE_MARKUP_TOOL_NAME,
  REQUEST_IMAGE_MASK_TOOL_NAME,
  SHOW_BLOCK_TOOL_NAME,
  TURN_TEMP_TOOL_NAME,
  bridgeToolNameFor,
  bridgeToolPrefixProblem,
} from "./bridge-names.js";

export {
  ASK_USER_CONTRACT,
  ASK_USER_DESCRIPTION,
  ASK_USER_INPUT_SCHEMA,
  ASK_USER_LIST_CONTRACT,
  ASK_USER_LIST_DESCRIPTION,
  ASK_USER_LIST_INPUT_SCHEMA,
  ASK_USER_LIST_PAYLOAD_SCHEMA,
  ASK_USER_PAYLOAD_SCHEMA,
  ASK_USER_RANK_CONTRACT,
  ASK_USER_RANK_DESCRIPTION,
  ASK_USER_RANK_INPUT_SCHEMA,
  ASK_USER_RANK_PAYLOAD_SCHEMA,
  BRIDGE_TOOL_CONTRACTS,
  COMPACT_ASK_USER_LIST_DESCRIPTION,
  COMPACT_ASK_USER_LIST_INPUT_SCHEMA,
  GET_CURRENT_LOCATION_CONTRACT,
  GET_CURRENT_LOCATION_DESCRIPTION,
  GET_CURRENT_LOCATION_INPUT_SCHEMA,
  IMAGE_MARKUP_PAYLOAD_SCHEMA,
  IMAGE_MASK_PAYLOAD_SCHEMA,
  LOCATION_PAYLOAD_SCHEMA,
  QUERY_ACTIVITY_CONTRACT,
  QUERY_ACTIVITY_DESCRIPTION,
  QUERY_ACTIVITY_INPUT_SCHEMA,
  REQUEST_IMAGE_MASK_CONTRACT,
  REQUEST_IMAGE_MASK_DESCRIPTION,
  REQUEST_IMAGE_MASK_INPUT_SCHEMA,
  REQUEST_IMAGE_MARKUP_CONTRACT,
  REQUEST_IMAGE_MARKUP_DESCRIPTION,
  REQUEST_IMAGE_MARKUP_INPUT_SCHEMA,
  REQUEST_IMAGE_MARKUP_INSTRUCTION_MAX,
  TURN_TEMP_CONTRACT,
  TURN_TEMP_DESCRIPTION,
  TURN_TEMP_INPUT_SCHEMA,
  TURN_TEMP_MAX_PATHS,
  bridgeContractForToolName,
} from "./bridge.js";
export type {
  AskUserInput,
  AskUserListInput,
  AskUserListPayload,
  AskUserPayload,
  AskUserRankInput,
  AskUserRankPayload,
  BridgeToolName,
  GetCurrentLocationInput,
  ImageMarkupCounts,
  ImageMarkupPayload,
  ImageMaskPayload,
  LocationPayload,
  QueryActivityInput,
  TurnTempInput,
  RequestImageMaskInput,
  RequestImageMarkupInput,
} from "./bridge.js";
export { BLOCK_SCHEMA, SHOW_BLOCK_PAYLOAD_SCHEMA } from "./block-schemas.js";
export type { Block, BlockKind, ShowBlockPayload } from "./block-schemas.js";
export {
  COMPACT_SHOW_BLOCK_DESCRIPTION,
  COMPACT_SHOW_BLOCK_INPUT_SCHEMA,
  SHOW_BLOCK_CONTRACT,
  SHOW_BLOCK_DESCRIPTION,
  SHOW_BLOCK_INPUT_SCHEMA,
} from "./blocks.js";
export type { ShowBlockInput } from "./blocks.js";

export {
  ASK_USER_FORM_CONTRACT,
  ASK_USER_FORM_DESCRIPTION,
  ASK_USER_FORM_INPUT_SCHEMA,
  ASK_USER_FORM_NODE_SCHEMA,
  ASK_USER_FORM_PAYLOAD_SCHEMA,
  COMPACT_ASK_USER_FORM_DESCRIPTION,
  COMPACT_ASK_USER_FORM_INPUT_SCHEMA,
} from "./form.js";
export type {
  AskUserFormAnswer,
  AskUserFormAnswers,
  AskUserFormInput,
  AskUserFormLimits,
  AskUserFormMultiAnswer,
  AskUserFormNode,
  AskUserFormPayload,
  AskUserFormRankAnswer,
  AskUserFormScaleAnswer,
  AskUserFormSingleAnswer,
  AskUserFormSpec,
} from "./form.js";

export * from "./ask-deferral.js";
export * from "./inbox.js";

export * from "./reference.js";
export * from "./compute.js";

export * from "./apify.js";

export * from "./attachment.js";
export * from "./web.js";

export * from "./policy.js";

export {
  GITHUB_READ_TOOL_NAMES,
  GITHUB_TOOL_NAME_LIST,
  GITHUB_TOOL_NAMES,
  isGithubToolName,
  type GithubReadToolName,
  type GithubToolName,
  type GithubWriteToolName,
} from "./github-names.js";
export * from "./github.js";

export * from "./google-wire.js";
export {
  isMixedCalendarFreeBusy,
  CALENDAR_EVENT_INPUT,
  CALENDAR_READ_INPUT,
  CALENDAR_RESPOND_INPUT,
  GMAIL_DRAFT_INPUT,
  GMAIL_MODIFY_INPUT,
  GMAIL_READ_INPUT,
  GMAIL_READ_TARGETS,
  GMAIL_SEARCH_INPUT,
  GMAIL_SEND_INPUT,
  GMAIL_TRASH_INPUT,
  GOOGLE_ERROR_CODES,
  GOOGLE_VIEWS,
  GOOGLE_CLASS_MODES,
  GOOGLE_POLICY_BOUNDS,
  isGmailLabelId,
  parseGoogleAllowListEntry,
  GMAIL_READ_TOOL_NAMES,
  GMAIL_WRITE_TOOL_NAMES,
  isGmailReadToolName,
  GMAIL_LABEL_SCHEMA,
  GMAIL_STRUCTURED_MESSAGE_SCHEMA,
  GMAIL_UNTRUSTED_MESSAGE_SCHEMA,
  GMAIL_CONTENT_MESSAGE_SCHEMA,
  GMAIL_STRUCTURED_SEARCH_HIT_SCHEMA,
  GMAIL_CONTENT_SEARCH_HIT_SCHEMA,
  GMAIL_SEARCH_PAYLOAD_SCHEMA,
  GMAIL_STRUCTURED_LABEL_ENTRY_SCHEMA,
  GMAIL_READ_PAYLOAD_SCHEMA,
  GOOGLE_ERROR_SCHEMA,
  GOOGLE_TOOL_NAMES,
  isGoogleToolName,
  CALENDAR_READ_PAYLOAD_SCHEMA,
  GMAIL_MODIFY_PARTIAL_SCHEMA,
  GOOGLE_WRITE_SUCCESS_SCHEMA,
  GOOGLE_RESULT_SCHEMAS,
  GMAIL_SEARCH_CONTRACT,
  GMAIL_READ_CONTRACT,
  GMAIL_MODIFY_CONTRACT,
  GMAIL_TRASH_CONTRACT,
  GMAIL_DRAFT_CONTRACT,
  GMAIL_SEND_CONTRACT,
  CALENDAR_READ_CONTRACT,
  CALENDAR_EVENT_CONTRACT,
  CALENDAR_RESPOND_CONTRACT,
  GOOGLE_TOOL_CONTRACTS,
  googleSessionContracts,
  GMAIL_DETAIL_LIMITS,
  GMAIL_MESSAGE_BODY_SCHEMA,
  GOOGLE_DETAIL_ERROR_RESPONSE_SCHEMA,
  GOOGLE_POLICY_EDIT_SCHEMA,
} from "./google.js";
export type {
  GoogleAddressRefusal,
  CalendarReadInput,
  CalendarEventInput,
  GmailDraftInput,
  GmailModifyInput,
  GmailReadInput,
  GmailReadTarget,
  GmailSearchInput,
  GmailSendInput,
  GmailTrashInput,
  GoogleErrorCode,
  GoogleView,
  GmailReadToolName,
  GmailWriteToolName,
  GmailLabel,
  GmailStructuredMessagePayload,
  GmailContentMessagePayload,
  GmailSearchPayload,
  GmailReadPayload,
  GoogleToolError,
  GoogleToolName,
  CalendarReadPayload,
  GmailModifyPartial,
  GoogleWriteSuccess,
  GoogleToolResult,
  GoogleToolCall,
  CalendarRoster,
  GmailMessageBody,
  GooglePolicyEdit,
} from "./google.js";

export {
  REQUEST_SECRET_CONTRACT,
  REQUEST_SECRET_DEFAULT_PLACEMENT,
  REQUEST_SECRET_DESCRIPTION,
  REQUEST_SECRET_INPUT_SCHEMA,
  REQUEST_SECRET_MAX_ORIGINS,
  REQUEST_SECRET_NAME_PATTERN,
  REQUEST_SECRET_PAYLOAD_SCHEMA,
  REQUEST_SECRET_PLACEMENTS,
  REQUEST_SECRET_PURPOSE_MAX,
  REQUEST_SECRET_TOOL_NAME,
  isExactHttpsOrigin,
} from "./secret.js";
export type {
  RequestSecretCall,
  RequestSecretInput,
  RequestSecretPayload,
  RequestSecretPlacement,
} from "./secret.js";

export {
  CANCEL_SCHEDULED_TASK_CONTRACT,
  CANCEL_SCHEDULED_TASK_INPUT_SCHEMA,
  CANCEL_SCHEDULED_TASK_PAYLOAD_SCHEMA,
  LIST_SCHEDULED_TASKS_CONTRACT,
  LIST_SCHEDULED_TASKS_INPUT_SCHEMA,
  LIST_SCHEDULED_TASKS_PAYLOAD_SCHEMA,
  SCHEDULE_DEFINITION_INPUT_SCHEMA,
  SCHEDULE_ERROR_CODES,
  SCHEDULE_ERROR_SCHEMA,
  SCHEDULE_ID_PATTERN,
  SCHEDULE_MAX_LIMITS,
  SCHEDULE_TASK_CONTRACT,
  SCHEDULE_TASK_INPUT_SCHEMA,
  SCHEDULE_TASK_PAYLOAD_SCHEMA,
  SCHEDULE_TASK_STATES,
  SCHEDULE_TOOL_CONTRACTS,
  SCHEDULE_TOOL_NAMES,
  SCHEDULED_TASK_SCHEMA,
} from "./schedule.js";
export type {
  CancelScheduledTaskInput,
  ListScheduledTasksInput,
  ScheduleDefinitionInput,
  ScheduledTask,
  ScheduleTaskInput,
  ScheduleToolCall,
  ScheduleToolError,
  ScheduleToolErrorCode,
  ScheduleToolName,
  ScheduleToolResult,
} from "./schedule.js";
