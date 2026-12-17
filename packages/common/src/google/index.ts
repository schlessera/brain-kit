/**
 * The Google operations (#4203, plan [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)
 * §3 to §6): the catalog, the strict input schemas, limits and error codes,
 * the effect classifier, the strict mailbox parser and allow-list matcher,
 * and the structured and content projections; and
 * (#4204, §5 and §6) the `google` policy block's schema and the pure
 * decision function every front door decides a call with.
 *
 * Internal to brain-kit: reached through
 * `@schlessera/brain-common/internal/google-operations`, with no
 * compatibility promise for the module itself. The names and schemas become
 * contract when the host tools expose them (#4207).
 *
 * One definition serves every front door: the hosted host tools, both chat
 * backends' bridge tools and the standalone `brain google` CLI validate the
 * same schemas and classify through the same function. Pure: it imports no
 * Node built-in, spawns nothing and reaches no network (WHATWG globals only),
 * so the browser can read the same definitions.
 */
export {
  GMAIL_TOOL_NAMES,
  GMAIL_RESULT_CHARS,
  GMAIL_BODY_OVERLAP_CHARS,
  GMAIL_LIMITS,
  type GmailToolName,
} from "./gmail-constants.js";
export {
  CALENDAR_LIMITS,
  CALENDAR_TOOL_NAMES,
  calendarAddress,
  calendarAttendees,
  type CalendarToolName,
} from "./calendar-constants.js";
export * from "./catalog.js";
export * from "./calendar.js";
export * from "./ids.js";
export * from "./classify.js";
export * from "./address.js";
export * from "./projection.js";
export * from "./policy.js";
export * from "./decision.js";

export { GooglePreparationError } from "./write-preparation.js";
export { MCP_NOT_DISPATCHED } from "./pre-request.js";
export { calendarDay, calendarRange, sameCalendarTime } from "./calendar-time.js";
