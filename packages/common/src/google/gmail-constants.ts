export const GMAIL_TOOL_NAMES = /* @__PURE__ */ Object.freeze({
  search: "brain_google_gmail_search",
  read: "brain_google_gmail_read",
  modify: "brain_google_gmail_modify",
  trash: "brain_google_gmail_trash",
  draft: "brain_google_gmail_draft",
  send: "brain_google_gmail_send",
} as const);
export type GmailToolName = (typeof GMAIL_TOOL_NAMES)[keyof typeof GMAIL_TOOL_NAMES];

/**
 * The most characters one `brain_google_gmail_read` or
 * `brain_google_gmail_search` result holds, JSON-encoded with its envelope
 * (`{ ok, tool, result }`), as the model receives it (#6012). It is
 * `brain_read_base`'s page budget (`BRAIN_READ_BASE_PAGE_CHARS`,
 * `packages/ui-sdk/src/server/brain-read-base.ts`): under the Claude Agent
 * SDK's 50,000-character tool-result persistence threshold and inside its
 * uncounted MCP pass-through size, so a result is never spilled to a file.
 */
export const GMAIL_RESULT_CHARS = 40_000;

/**
 * How far a cut body's next slice reaches back into the slice before it, in
 * UTF-16 code units (#6012 review F3): a result's `next_body_offset` is this
 * many units before the end of its `body_text` (one more where that would part
 * a surrogate pair), so consecutive slices overlap, and a run of words copied
 * across the cut lies whole inside the next slice when its words before the
 * cut span at most this many characters. The note rule (`notePrintsOf`,
 * `packages/ui-server/src/google/note-rule.ts`) fingerprints each delivered
 * slice alone, so that run is still caught.
 *
 * Residual: a run whose words before the cut span more than this is not
 * matched across it. A slice shorter than twice this (a body of escapes, or
 * little room beside a message's other fields) overlaps the next by half its
 * own length instead, so every read advances by at least half a slice.
 */
export const GMAIL_BODY_OVERLAP_CHARS = 2_000;

/**
 * What a message read's result holds besides its text body, at most: the
 * envelope, ids, dates, flags and keys (under 1,000 characters), Gmail's web
 * link (`GMAIL_WEB_LINK_MAX`, 2,024), six header values at
 * `GMAIL_LIMITS.headerChars` (12,000) and the snippet (500), all JSON-escaped:
 * 15,524, rounded up. Labels and attachments are not in it: a message that
 * carries many takes their room from its body.
 */
const GMAIL_MESSAGE_FRAME_CHARS = 16_000;

/**
 * The bounds every Gmail input and result is held to. The text limits on what
 * a tool call writes (a query, a mailbox, a subject, a draft body) count
 * Unicode code points, the unit zod's string `.max` counts: an emoji such as
 * U+1F600 is one code point but two UTF-16 code units. The read budgets cut a
 * read result's text so that it is at most N characters once JSON-escaped
 * (`"` and `\` count two, a control or an unpaired surrogate six), never
 * inside a surrogate pair. A text within N escaped characters is also within
 * N code units and N code points, so a result schema that counts code points
 * accepts every cut.
 */
export const GMAIL_LIMITS = /* @__PURE__ */ Object.freeze({
  /** Message or thread ids per modify or trash call (plan §4); policy `items_per_call` may be lower. */
  idsPerCall: 25,
  /** Label ids added, and removed, per modify call. */
  labelChangesPerCall: 10,
  /** Search hits per page: default and maximum (plan §9). */
  searchDefault: 10,
  searchMax: 25,
  /** Search query, Unicode code points, one line. */
  queryChars: 500,
  /** Recipients per address field of a draft. */
  recipientsPerField: 50,
  /**
   * One mailbox as written, display name included, Unicode code points. The
   * address parser also refuses a mailbox over `GOOGLE_MAILBOX_MAX_CHARS`
   * UTF-16 code units, which a display name of astral characters reaches
   * first; the tool input refuses that mailbox for its length too.
   */
  mailboxChars: 320,
  /** A draft subject, Unicode code points, in the tool input and on the approval card. The tool input must also be one line. */
  subjectChars: 500,
  /** A draft's plain-text body, Unicode code points: in the tool input and on the approval card. */
  draftBodyChars: 32_768,
  /**
   * A read's text body per message, JSON-escaped (plan §9, #6012): what
   * {@link GMAIL_RESULT_CHARS} leaves beside a message with every header at its
   * cap. A thread page has no body cap of its own; the result budget bounds it.
   */
  messageBodyChars: GMAIL_RESULT_CHARS - GMAIL_MESSAGE_FRAME_CHARS,
  /** Content-view header values, snippets and attachment names, JSON-escaped. */
  headerChars: 2_000,
  snippetChars: 500,
  attachmentNameChars: 255,
  /** The sender and Date header each entry of a thread page's `messages_listed` carries in the content view, JSON-escaped. */
  listedHeaderChars: 80,
  /** Gmail's own cap on a label name, Unicode code points. */
  labelNameChars: 225,
});
